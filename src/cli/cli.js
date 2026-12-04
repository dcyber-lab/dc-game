// 仿真 CLI（设计文档 5.4）。
//
// CLI 没有自己的状态：查询直接读取内核快照，变更被翻译成与界面相同的命令对象，
// 交给同一个 dispatch 入口。所以这里看到的每个数字都来自当前模型，
// 在 CLI 里做的修改也会立刻反映在界面上。
//
// 命令集是统一的游戏命令，不模仿任何厂商的操作系统。
//
// runCli 的返回值是一组输出块：
//   { kind: 'text', text, tone }             tone: info / good / warn / bad / dim
//   { kind: 'table', head: string[], rows: string[][] }
// 界面把表格渲染成真正的表格（中英文混排时也能对齐），renderText 则给出纯文本版本。

import {
  fmtT, fmtDuration, fmtRate, fmtRateLong, fmtData, fmtPower, parseT,
} from '../sim/format.js';
import { describePath } from '../sim/network.js';
import { resourceLabel } from '../sim/solve.js';
import { describeCommand } from '../sim/commands.js';
import { DEVICE_STATE_NAME, LINK_STATE_NAME, JOB_STATE_NAME } from '../sim/log.js';
import { comparePortId, isNetDev } from '../sim/model.js';

/** 已支持的命令，界面的帮助面板和 help 命令都从这里生成。 */
export const CLI_COMMANDS = [
  { group: '查询', usage: 'show status', desc: '时间、预算与各项目标' },
  { group: '查询', usage: 'show devices', desc: '设备清单与状态' },
  { group: '查询', usage: 'show interfaces [设备]', desc: '端口状态、对端与收发速率' },
  { group: '查询', usage: 'show links', desc: '链路状态与两个方向的负载' },
  { group: '查询', usage: 'show route [设备]', desc: '路由表：前缀、类型、下一跳' },
  { group: '查询', usage: 'show flows [业务]', desc: '业务的流在各条路径上的分布' },
  { group: '查询', usage: 'show path <流|源 目的 [服务]>', desc: '一条流或一对端点的转发路径' },
  { group: '查询', usage: 'show workloads', desc: '业务需求、实际吞吐与瓶颈' },
  { group: '查询', usage: 'show racks', desc: '机位、电力与端口余量' },
  { group: '查询', usage: 'show subnets', desc: '网段、网关与路由宣告' },
  { group: '查询', usage: 'show policy', desc: '访问规则（按匹配顺序）' },
  { group: '查询', usage: 'show access', desc: '关卡要求的访问关系当前是否成立' },
  { group: '查询', usage: 'show jobs', desc: '作业队列与定时命令' },
  { group: '查询', usage: 'show backup', desc: '备份限速、实际速率与预计完成时间' },
  { group: '查询', usage: 'show impact', desc: '在线业务累计受影响时间' },
  { group: '查询', usage: 'show log [条数]', desc: '最近的事件记录' },
  { group: '查询', usage: 'show failure <设备...>', desc: '假设设备失效时受影响的业务' },
  { group: '查询', usage: 'test access <源> <目的> <服务>', desc: '检查一条连接能否建立及原因' },
  { group: '变更', usage: 'backup rate <G> [at <T>]', desc: '备份限速，0～40G；可定时' },
  { group: '变更', usage: 'backup pause|resume [at <T>]', desc: '暂停或恢复备份' },
  { group: '变更', usage: 'maintenance start <设备> [at <T>]', desc: '按已批准的计划安排维护' },
  { group: '变更', usage: 'interface <设备> <端口> shutdown|up [at <T>]', desc: '关闭或打开端口' },
  { group: '变更', usage: 'place <服务器...|all> <机柜>', desc: '领用服务器并安排安装' },
  { group: '变更', usage: 'link add <Leaf> <Spine>', desc: '领用上联组件，新增一条上联' },
  { group: '变更', usage: 'net apply <分区> subnet <Leaf> <网段> [no-advertise] … allow|deny <源> <目的> <服务> …', desc: '提交新客户网络配置' },
  { group: '变更', usage: 'validate', desc: '新客户交付验证' },
  { group: '变更', usage: 'cancel <作业或定时命令>', desc: '取消尚未开始的作业或定时命令' },
  { group: '预演', usage: 'preview [变更命令]', desc: '在副本上推演到本关结束，不改动正式世界' },
];

const text = (t, tone = 'info') => ({ kind: 'text', text: t, tone });
const table = (head, rows) => ({ kind: 'table', head, rows });

const KIND_NAME = { spine: 'Spine', leaf: 'Leaf', server: '服务器', storage: '存储', passive: '无源' };
const STATUS_NAME = { pending: '未完成', ontrack: '进行中', met: '已达成', failed: '未达成' };

// —— 名称解析 ——

function findDevice(snap, token) {
  if (!token) return null;
  const key = token.toLowerCase();
  if (snap.devices[key]) return snap.devices[key];
  const byName = Object.values(snap.devices).find((d) => d.name.toLowerCase() === key);
  if (byName) return byName;
  // 新服务器可以简写为 n1..n4
  return snap.devices[`srv-${key}`] ?? null;
}

function findRack(snap, token) {
  if (!token) return null;
  const key = token.toLowerCase();
  return (
    snap.racks[key] ??
    snap.racks[`rack-${key}`] ??
    Object.values(snap.racks).find((r) => r.label.toLowerCase() === key) ??
    null
  );
}

function findWorkload(snap, token) {
  if (!token) return null;
  const key = token.toLowerCase();
  const alias = { online: 'wl-online', backup: 'wl-backup', new: 'wl-new' };
  return snap.workloads[key] ?? snap.workloads[alias[key]] ?? snap.workloads[`wl-${key}`] ?? null;
}

const devName = (snap, id) => snap.devices[id]?.name ?? id;

/** 从记号列表末尾取出 "at <T>"。返回 { rest, atMs } 或 { error }。 */
function takeAt(tokens) {
  const i = tokens.findIndex((t) => t.toLowerCase() === 'at');
  if (i < 0) return { rest: tokens, atMs: undefined };
  const value = tokens[i + 1];
  const atMs = parseT(value ?? '');
  if (atMs === null || tokens.length > i + 2) {
    return { error: '时间写法应为 at T20:00（或 at 20:00、at 20）' };
  }
  return { rest: tokens.slice(0, i), atMs };
}

// —— 查询 ——

function showStatus(snap) {
  const o = snap.objectives;
  const out = [
    text(
      `${fmtT(snap.timeMs)} · 预算 已用 ${snap.budget.spent} + 预留 ${snap.budget.reserved} / ${snap.budget.total} 点` +
        (snap.settled ? ` · 已结算：${snap.settled.passed ? '通过' : '未通过'}` : ''),
    ),
  ];
  const impact = Object.entries(o.impact.workloads)
    .map(([id, r]) => `${snap.workloads[id].name} ${fmtDuration(r.ms)}`)
    .join('，');
  out.push(
    table(
      ['目标', '状态', '说明'],
      [
        ['新客户交付', STATUS_NAME[o.delivery.status], o.delivery.atMs === null ? `期限 ${fmtT(o.delivery.deadlineMs)}` : `${fmtT(o.delivery.atMs)} 交付（期限 ${fmtT(o.delivery.deadlineMs)}）`],
        ['访问关系', STATUS_NAME[o.access.status], o.access.note ?? (o.access.status === 'pending' ? '交付后持续检查' : '')],
        [`${devName(snap, o.maintenance.deviceId)} 维护`, STATUS_NAME[o.maintenance.status], o.maintenance.note || `窗口 ${fmtT(o.maintenance.windowStartMs)}～${fmtT(o.maintenance.windowEndMs)}`],
        ['在线业务影响', STATUS_NAME[o.impact.status], `${impact}（上限 ${fmtDuration(o.impact.limitMs)}）`],
        ['备份', STATUS_NAME[o.backup.status], o.backup.doneAtMs === null ? `期限 ${fmtT(o.backup.deadlineMs)}，剩余 ${fmtData(snap.jobs['backup-01'].remainingBits)}` : `${fmtT(o.backup.doneAtMs)} 完成`],
        ['预算', STATUS_NAME[o.budget.status], `已用与预留 ${snap.budget.spent + snap.budget.reserved} / ${snap.budget.total} 点`],
      ],
    ),
  );
  return out;
}

function showDevices(snap) {
  const rows = Object.values(snap.devices)
    .filter((d) => d.kind !== 'passive')
    .map((d) => [
      d.id,
      d.name,
      KIND_NAME[d.kind],
      d.rackId ? `${snap.racks[d.rackId].label} U${d.uPos}${d.uSize > 1 ? `-${d.uPos + d.uSize - 1}` : ''}` : '库存',
      DEVICE_STATE_NAME[d.state],
      d.ip ?? '—',
    ]);
  return [table(['ID', '名称', '类型', '位置', '状态', '地址'], rows)];
}

function portRows(snap, dev) {
  const rows = [];
  const ports = [...dev.ports].sort((a, b) => comparePortId(a.id, b.id));
  let i = 0;
  while (i < ports.length) {
    const port = ports[i];
    // 接到同一台设备的连续接入口合并成一行
    let j = i;
    if (port.role === 'access') {
      while (
        j + 1 < ports.length && ports[j + 1].role === 'access' && ports[j + 1].admin === port.admin &&
        JSON.stringify(ports[j + 1].use) === JSON.stringify(port.use)
      ) j++;
    }
    const name = j > i ? `${port.id}-${ports[j].id.replace(/\D+/g, '')}` : port.id;
    let peer = '空闲';
    let state = port.admin === 'up' ? '—' : '已关闭';
    let tx = '—';
    let rx = '—';
    if (port.use?.kind === 'link') {
      const link = snap.links[port.use.id];
      const other = link.a.dev === dev.id ? link.b : link.a;
      const out = link.a.dev === dev.id ? 'ab' : 'ba';
      const view = snap.net.links[link.id];
      peer = `${devName(snap, other.dev)} ${other.port}（${link.id}）`;
      state = port.admin === 'down' ? '已关闭' : view.forwarding ? '可转发' : LINK_STATE_NAME[link.state];
      tx = fmtRate(view[out].loadKbps);
      rx = fmtRate(view[out === 'ab' ? 'ba' : 'ab'].loadKbps);
    } else if (port.use?.kind === 'device') {
      const peerDev = snap.devices[port.use.id];
      peer = peerDev.name;
      state = port.admin === 'down' ? '已关闭' : DEVICE_STATE_NAME[peerDev.state];
      const nic = snap.net.res[`nic:${peerDev.id}`];
      rx = nic ? fmtRate(nic.loadKbps) : '0G';
    }
    rows.push([dev.name, name, fmtRate(port.speedKbps * (j - i + 1)), state, peer, tx, rx]);
    i = j + 1;
  }
  return rows;
}

function showInterfaces(snap, token) {
  let devs;
  if (token) {
    const dev = findDevice(snap, token);
    if (!dev || !isNetDev(dev)) return [text(`${token} 不是网络设备`, 'bad')];
    devs = [dev];
  } else {
    devs = Object.values(snap.devices).filter(isNetDev);
  }
  const rows = devs.flatMap((d) => portRows(snap, d));
  return [table(['设备', '端口', '速率', '状态', '对端', '发', '收'], rows)];
}

function showLinks(snap) {
  const pct = (slot) => `${Math.round((slot.loadKbps * 1000) / slot.capKbps) / 10}%`;
  const rows = Object.values(snap.links).map((link) => {
    const view = snap.net.links[link.id];
    return [
      link.id,
      `${devName(snap, link.a.dev)} ${link.a.port} ↔ ${devName(snap, link.b.dev)} ${link.b.port}`,
      fmtRate(link.capKbps),
      view.forwarding ? '可转发' : link.state === 'forwarding' ? '端口关闭' : LINK_STATE_NAME[link.state],
      `${fmtRate(view.ab.loadKbps)} (${pct(view.ab)})`,
      `${fmtRate(view.ba.loadKbps)} (${pct(view.ba)})`,
    ];
  });
  return [table(['链路', '两端', '容量', '状态', 'Leaf→Spine', 'Spine→Leaf'], rows)];
}

function showRoute(snap, token) {
  let devs;
  if (token) {
    const dev = findDevice(snap, token);
    if (!dev || !isNetDev(dev)) return [text(`${token} 不是网络设备`, 'bad')];
    devs = [dev];
  } else {
    devs = Object.values(snap.devices).filter(isNetDev);
  }
  const rows = [];
  for (const dev of devs) {
    const rib = snap.net.ribs[dev.id] ?? [];
    if (rib.length === 0) rows.push([dev.name, '—', '—', dev.state === 'running' ? '没有路由' : `${DEVICE_STATE_NAME[dev.state]}，不参与转发`]);
    for (const entry of rib) {
      rows.push([
        dev.name,
        entry.cidr,
        entry.kind === 'connected' ? '直连' : 'Fabric',
        entry.kind === 'connected'
          ? '本地网关'
          : entry.nextHops.map((n) => `${n.port}→${devName(snap, n.peer)}`).join('，'),
      ]);
    }
  }
  return [table(['设备', '前缀', '类型', '下一跳'], rows)];
}

function showFlows(snap, token) {
  const wls = token ? [findWorkload(snap, token)] : Object.values(snap.workloads);
  if (wls.some((w) => !w)) return [text(`没有名为 ${token} 的业务（可用：wl-online、wl-backup、wl-new）`, 'bad')];
  const rows = [];
  for (const wl of wls) {
    const groups = new Map();
    for (const flow of Object.values(snap.net.flows)) {
      if (flow.wl !== wl.id) continue;
      const key = !flow.active ? '尚未激活' : flow.reachable ? describePath(snap, flow.hops) : `不可达：${flow.why.text}`;
      const g = groups.get(key) ?? { count: 0, demand: 0, rate: 0 };
      g.count++;
      g.demand += flow.demandKbps;
      g.rate += flow.rateKbps;
      groups.set(key, g);
    }
    for (const [path, g] of groups) {
      rows.push([wl.name, path, String(g.count), fmtRate(g.demand), fmtRate(g.rate)]);
    }
  }
  return [table(['业务', '路径', '流数', '需求', '实际'], rows)];
}

function showPath(game, snap, args) {
  if (args.length === 0) return [text('用法：show path <流ID>，或 show path <源> <目的> [服务]', 'warn')];
  if (args.length === 1) {
    const flow = snap.net.flows[args[0].toLowerCase()];
    if (!flow) return [text(`没有名为 ${args[0]} 的流（流 ID 形如 ol-01、bk-07、nc-2-3）`, 'bad')];
    if (!flow.active) return [text(`${flow.id} 所属业务尚未激活`, 'warn')];
    if (!flow.reachable) return [text(`${flow.id} 不可达：${flow.why.text}`, 'bad')];
    return [
      text(`${flow.id}  ${describePath(snap, flow.hops)}`),
      text(
        `需求 ${fmtRateLong(flow.demandKbps)}，实际 ${fmtRateLong(flow.rateKbps)}` +
          (flow.limitedBy ? `，受限于 ${resourceLabel(snap, flow.limitedBy)}` : ''),
        flow.limitedBy ? 'warn' : 'dim',
      ),
    ];
  }
  const src = findDevice(snap, args[0]);
  const dst = findDevice(snap, args[1]);
  if (!src || !dst) return [text(`没有名为 ${!src ? args[0] : args[1]} 的设备`, 'bad')];
  const service = args[2]?.toLowerCase() ?? dst.services[0];
  return probeOutput(game, snap, src, dst, service);
}

function probeOutput(game, snap, src, dst, service) {
  if (!service || !snap.net.services[service]) {
    return [text(`没有名为 ${service} 的服务（可用：${Object.keys(snap.net.services).join('、')}）`, 'bad')];
  }
  const result = game.probe(src.id, dst.id, service);
  const head = `${src.name} → ${dst.name}（${snap.net.services[service].name}）`;
  if (!result.ok) return [text(`${head}：不通。${result.text}`, 'bad')];
  return [
    text(`${head}：${result.text}`, 'good'),
    text(`去程 ${describePath(snap, result.fwd.hops)}`, 'dim'),
    text(`回程 ${describePath(snap, result.ret.hops)}`, 'dim'),
  ];
}

function showWorkloads(snap) {
  const rows = Object.values(snap.workloads).map((wl) => {
    const agg = snap.net.workloads[wl.id];
    let state;
    if (!agg.active) state = '尚未激活';
    else if (agg.done) state = '已完成';
    else if (wl.kind === 'backup') state = agg.demandKbps === 0 ? '已暂停' : '传输中';
    else state = agg.ok ? '达标' : `受影响（${agg.ratioPct}%）`;
    const where = agg.bottlenecks.map((r) => resourceLabel(snap, r)).join('；') ||
      agg.unreachable.map((u) => u.text).join('；') || '—';
    return [wl.id, wl.name, fmtRate(agg.demandKbps), fmtRate(agg.rateKbps), state, where];
  });
  return [table(['ID', '业务', '需求', '实际', '状态', '瓶颈'], rows)];
}

function showRacks(snap) {
  const rows = Object.values(snap.racks).map((rack) => {
    const r = snap.perf.racks[rack.id];
    return [
      rack.id,
      rack.name,
      `${r.uFree}U`,
      fmtPower(r.powerFreeW),
      rack.leafId ? String(r.accessFree) : '—',
      rack.leafId ? String(r.uplinkFree) : '—',
    ];
  });
  return [table(['ID', '机柜', '空闲机位', '电力余量', '空闲 25G 接入口', '空闲 100G 上联口'], rows)];
}

function showSubnets(snap) {
  const rows = Object.values(snap.net.subnets).map((sn) => [
    sn.cidr,
    snap.net.zones[sn.zoneId].name,
    devName(snap, sn.leafId),
    sn.gateway,
    sn.advertise ? '是' : '否',
    sn.locked ? '历史配置' : '本关提交',
  ]);
  return [table(['网段', '分区', '网关所在', '网关', '向 Fabric 宣告', '来源'], rows)];
}

function showPolicy(snap) {
  const zone = (z) => (z === 'any' ? '任意' : snap.net.zones[z]?.name ?? z);
  const rows = snap.net.policies.map((p, i) => [
    String(i + 1),
    p.id,
    zone(p.src),
    zone(p.dst),
    p.service === 'any' ? '任意' : p.service,
    p.action === 'allow' ? '允许' : '拒绝',
    p.locked ? '历史规则' : '本关提交',
  ]);
  return [
    table(['顺序', '规则', '源分区', '目的分区', '服务', '动作', '来源'], rows),
    text('自上而下取第一条匹配的规则；同一分区内默认放行，跨分区未匹配时默认拒绝。', 'dim'),
  ];
}

function showAccess(snap) {
  const rows = snap.net.access.map((rel) => [
    rel.kind === 'allow' ? '允许' : '禁止',
    rel.label,
    rel.ok ? '成立' : '不成立',
    rel.summary,
  ]);
  return [table(['要求', '访问关系', '当前', '证据'], rows)];
}

function jobTiming(snap, job) {
  if (job.state === 'running') {
    const phase = job.phases[job.phase];
    const end = job.startedAtMs + job.phases.reduce((n, p) => n + p.ms, 0);
    return `${fmtT(job.startedAtMs)}～${fmtT(end)}${job.phases.length > 1 ? `，当前“${phase.name}”` : ''}`;
  }
  if (job.state === 'waiting') {
    if (job.startAtMs !== null) return `定于 ${fmtT(job.startAtMs)} 开始`;
    if (job.dependsOn.length) return `等待 ${job.dependsOn.join('、')}`;
    return job.needsCrew ? '等待施工队' : '即将开始';
  }
  if (job.startedAtMs === null) return job.note || '—';
  return `${fmtT(job.startedAtMs)}～${fmtT(job.finishedAtMs)}${job.note ? `，${job.note}` : ''}`;
}

function showJobs(snap) {
  const jobs = Object.values(snap.jobs).filter((j) => j.kind !== 'backup').sort((a, b) => a.seq - b.seq);
  const out = [];
  if (jobs.length === 0) {
    out.push(text('没有作业。', 'dim'));
  } else {
    out.push(table(
      ['作业', '内容', '状态', '时间'],
      jobs.map((j) => [j.id, j.title, JOB_STATE_NAME[j.state], jobTiming(snap, j)]),
    ));
  }
  if (snap.timed.length) {
    out.push(table(
      ['定时命令', '执行时间', '内容'],
      snap.timed.map((t) => [t.id, fmtT(t.atMs), describeCommand(snap, t.cmd)]),
    ));
  }
  return out;
}

function showBackup(snap) {
  const job = snap.jobs['backup-01'];
  const agg = snap.net.workloads[job.workloadId];
  if (job.state === 'done') return [text(`备份已于 ${fmtT(job.finishedAtMs)} 完成，共 ${fmtData(job.totalBits)}。`, 'good')];
  const lines = [
    text(
      `限速 ${fmtRateLong(job.limitKbps)}，实际 ${fmtRateLong(agg.rateKbps)}；` +
        `已传 ${fmtData(job.totalBits - job.remainingBits)} / ${fmtData(job.totalBits)}，剩余 ${fmtData(job.remainingBits)}`,
    ),
  ];
  if (agg.rateKbps > 0) {
    const eta = snap.timeMs + Math.ceil(job.remainingBits / agg.rateKbps);
    const late = eta > snap.objectives.backup.deadlineMs;
    lines.push(text(
      `按当前速率，预计 ${fmtT(eta)} 完成（期限 ${fmtT(snap.objectives.backup.deadlineMs)}）。之后的限速或路径变化会改变这个时间。`,
      late ? 'warn' : 'dim',
    ));
  } else {
    lines.push(text('当前没有在传输；恢复限速后继续。', 'warn'));
  }
  return lines;
}

function showImpact(snap) {
  const impact = snap.objectives.impact;
  const out = [];
  const rows = Object.entries(impact.workloads).map(([id, rec]) => [
    snap.workloads[id].name,
    fmtDuration(rec.ms),
    fmtDuration(impact.limitMs),
    rec.ms > impact.limitMs ? '超限' : rec.impacted ? '正在受影响' : '达标',
  ]);
  out.push(table(['业务', '累计受影响', '上限', '当前'], rows));
  for (const [id, rec] of Object.entries(impact.workloads)) {
    for (const it of rec.intervals) {
      out.push(text(`${snap.workloads[id].name} ${fmtT(it.t0)}～${fmtT(it.t1)}（${it.ratioPct}%）：${it.cause}`, 'dim'));
    }
  }
  return out;
}

function showLog(snap, token) {
  const n = token === undefined ? 12 : Number(token);
  if (!Number.isInteger(n) || n < 1) return [text('用法：show log [条数]', 'warn')];
  const items = snap.log.slice(-n);
  if (items.length === 0) return [text('还没有事件。', 'dim')];
  return items.map((e) => text(`${fmtT(e.t)}  ${e.msg}`, e.tone === 'info' ? 'dim' : e.tone));
}

function showFailure(game, snap, tokens) {
  if (tokens.length === 0) return [text('用法：show failure <设备...>，例如 show failure leaf-b', 'warn')];
  const ids = [];
  for (const token of tokens) {
    const rack = findRack(snap, token);
    if (rack && token.toLowerCase().startsWith('rack')) {
      for (const d of Object.values(snap.devices)) if (d.rackId === rack.id && d.kind !== 'passive') ids.push(d.id);
      continue;
    }
    const dev = findDevice(snap, token);
    if (!dev) return [text(`没有名为 ${token} 的设备或机柜`, 'bad')];
    ids.push(dev.id);
  }
  const affected = game.whatIfFailed(ids);
  const names = ids.map((id) => devName(snap, id)).join('、');
  if (affected.length === 0) return [text(`假设 ${names} 失效：没有业务受影响。`, 'good')];
  return [
    text(`假设 ${names} 失效（尚未交付的业务按已上线计算）：`),
    table(
      ['业务', '失效前', '失效后', '原因'],
      affected.map((a) => [
        snap.workloads[a.id].name, fmtRate(a.beforeKbps), a.down ? '中断' : fmtRate(a.afterKbps), a.cause || '容量不足',
      ]),
    ),
  ];
}

// —— 变更：把文本翻译成命令对象 ——

/** @returns {{cmd: object} | {error: string}} */
function parseAction(snap, tokens) {
  const head = tokens[0]?.toLowerCase();

  if (head === 'backup') {
    const at = takeAt(tokens.slice(1));
    if (at.error) return { error: at.error };
    const [verb, value] = at.rest.map((t) => t.toLowerCase());
    let gbps;
    if (verb === 'pause' && at.rest.length === 1) gbps = 0;
    else if (verb === 'resume' && at.rest.length === 1) gbps = snap.jobs['backup-01'].maxKbps / 1e6;
    else if (verb === 'rate' && at.rest.length === 2 && /^\d+(\.\d+)?g?$/.test(value)) gbps = Number(value.replace(/g$/, ''));
    else return { error: '用法：backup rate <G> [at <T>]，或 backup pause|resume [at <T>]' };
    const cmd = { type: 'SetBackupRate', jobId: 'backup-01', gbps };
    if (at.atMs !== undefined) cmd.executeAtMs = at.atMs;
    return { cmd };
  }

  if (head === 'maintenance') {
    const at = takeAt(tokens.slice(1));
    if (at.error) return { error: at.error };
    if (at.rest.length !== 2 || at.rest[0].toLowerCase() !== 'start') {
      return { error: '用法：maintenance start <设备> [at <T>]' };
    }
    const dev = findDevice(snap, at.rest[1]);
    if (!dev) return { error: `没有名为 ${at.rest[1]} 的设备` };
    const cmd = { type: 'ScheduleMaintenance', deviceId: dev.id };
    if (at.atMs !== undefined) cmd.startAtMs = at.atMs;
    return { cmd };
  }

  if (head === 'interface') {
    const at = takeAt(tokens.slice(1));
    if (at.error) return { error: at.error };
    const [devToken, portId, ...verb] = at.rest;
    const action = verb.join(' ').toLowerCase();
    const admin = action === 'shutdown' || action === 'down' ? 'down' : action === 'up' || action === 'no shutdown' ? 'up' : null;
    const dev = findDevice(snap, devToken);
    if (!dev || !portId || !admin) return { error: '用法：interface <设备> <端口> shutdown|up [at <T>]' };
    const cmd = { type: 'SetInterface', deviceId: dev.id, portId: portId.toLowerCase(), admin };
    if (at.atMs !== undefined) cmd.executeAtMs = at.atMs;
    return { cmd };
  }

  if (head === 'place') {
    const rackToken = tokens[tokens.length - 1];
    const rack = tokens.length >= 3 ? findRack(snap, rackToken) : null;
    if (!rack) return { error: '用法：place <服务器...|all> <机柜>，例如 place all rack-c' };
    const names = tokens.slice(1, -1);
    let servers;
    if (names.length === 1 && names[0].toLowerCase() === 'all') {
      servers = Object.values(snap.devices).filter((d) => d.state === 'stock').map((d) => d.id);
      if (servers.length === 0) return { error: '库存中已经没有待领用的服务器' };
    } else {
      servers = [];
      for (const name of names) {
        const dev = findDevice(snap, name);
        if (!dev) return { error: `没有名为 ${name} 的服务器` };
        servers.push(dev.id);
      }
    }
    return { cmd: { type: 'PlaceServers', placements: servers.map((serverId) => ({ serverId, rackId: rack.id })) } };
  }

  if (head === 'link') {
    if (tokens.length !== 4 || tokens[1].toLowerCase() !== 'add') return { error: '用法：link add <Leaf> <Spine>' };
    const a = findDevice(snap, tokens[2]);
    const b = findDevice(snap, tokens[3]);
    if (!a || !b) return { error: `没有名为 ${!a ? tokens[2] : tokens[3]} 的设备` };
    return { cmd: { type: 'AddLink', a: a.id, b: b.id } };
  }

  if (head === 'net') {
    const usage = '用法：net apply <分区> subnet <Leaf> <网段> [no-advertise] … allow|deny <源分区> <目的分区> <服务> …';
    if (tokens[1]?.toLowerCase() !== 'apply' || !tokens[2]) return { error: usage };
    const cmd = { type: 'ApplyNetworkConfig', zoneId: tokens[2].toLowerCase(), subnets: [], policies: [] };
    let i = 3;
    while (i < tokens.length) {
      const word = tokens[i].toLowerCase();
      if (word === 'subnet') {
        const leaf = findDevice(snap, tokens[i + 1]);
        const cidr = tokens[i + 2];
        if (!leaf || !cidr) return { error: usage };
        const item = { leafId: leaf.id, cidr, advertise: true };
        i += 3;
        if (tokens[i]?.toLowerCase() === 'no-advertise') {
          item.advertise = false;
          i++;
        }
        cmd.subnets.push(item);
      } else if (word === 'allow' || word === 'deny') {
        const [src, dst, service] = tokens.slice(i + 1, i + 4).map((t) => t?.toLowerCase());
        if (!src || !dst || !service) return { error: usage };
        cmd.policies.push({ src, dst, service, action: word });
        i += 4;
      } else {
        return { error: `看不懂“${tokens[i]}”。${usage}` };
      }
    }
    return { cmd };
  }

  if (head === 'validate') {
    return { cmd: { type: 'RunValidation', workloadId: 'wl-new' } };
  }

  if (head === 'cancel') {
    const id = tokens[1]?.toLowerCase();
    if (!id || tokens.length !== 2) return { error: '用法：cancel <作业ID 或 定时命令ID>，ID 见 show jobs' };
    return { cmd: id.startsWith('tc-') ? { type: 'CancelTimed', id } : { type: 'CancelJob', jobId: id } };
  }

  return { error: null };
}

const ACTION_HEADS = ['backup', 'maintenance', 'interface', 'place', 'link', 'net', 'validate', 'cancel'];

function resultLine(result) {
  return text(result.ok ? result.message : `已拒绝：${result.message}`, result.ok ? 'good' : 'bad');
}

// —— 预演 ——

function previewOutput(game, snap, commands) {
  const p = game.preview({ commands });
  const out = [text(`预演基于 ${fmtT(p.base.timeMs)} 的快照，推演到本关结束；正式世界没有改动。`, 'dim')];
  for (const item of p.commands) {
    out.push(text(
      `计划：${describeCommand(snap, item.cmd)} → ${item.result.ok ? item.result.message : `会被拒绝：${item.result.message}`}`,
      item.result.ok ? 'info' : 'bad',
    ));
  }
  const f = p.final;
  const o = f.objectives;
  const impact = Object.entries(o.impact.workloads)
    .map(([id, r]) => `${f.workloads[id].name} ${fmtDuration(r.ms)}`)
    .join('，');
  out.push(table(
    ['目标', '预计', '说明'],
    [
      ['新客户交付', STATUS_NAME[o.delivery.status], o.delivery.atMs === null ? '不会交付' : `${fmtT(o.delivery.atMs)} 交付`],
      ['访问关系', STATUS_NAME[o.access.status], o.access.note ?? ''],
      ['维护', STATUS_NAME[o.maintenance.status], o.maintenance.startedAtMs === null ? o.maintenance.note : `${fmtT(o.maintenance.startedAtMs)}～${fmtT(o.maintenance.endedAtMs)}`],
      ['在线业务影响', STATUS_NAME[o.impact.status], impact],
      ['备份', STATUS_NAME[o.backup.status], o.backup.doneAtMs === null ? `到期时还剩 ${fmtData(f.jobs['backup-01'].remainingBits)}` : `${fmtT(o.backup.doneAtMs)} 完成`],
      ['预算', STATUS_NAME[o.budget.status], `支出 ${f.budget.spent} / ${f.budget.total} 点`],
    ],
  ));
  const peak = f.perf.peakOffered;
  if (peak.linkId) {
    out.push(text(
      `最紧的时刻：${fmtT(peak.atMs)} 起 ${resourceLabel(f, `link:${peak.linkId}:${peak.dir}`)} 需求达到容量的 ${peak.pct}%`,
      peak.pct > 100 ? 'warn' : 'dim',
    ));
  }
  out.push(text(f.settled.passed ? '预演结论：按此执行可以通过。' : '预演结论：按此执行无法通过。', f.settled.passed ? 'good' : 'bad'));
  return out;
}

// —— 入口 ——

function helpOutput() {
  const out = [];
  for (const group of ['查询', '变更', '预演']) {
    out.push(text(`${group}命令`, 'info'));
    out.push(table(['命令', '说明'], CLI_COMMANDS.filter((c) => c.group === group).map((c) => [c.usage, c.desc])));
  }
  out.push(text('设备、机柜可用 ID 或名称（leaf-b、Spine-1、rack-c）；新服务器可简写为 n1～n4；时间写作 T20:00、20:00 或 20。', 'dim'));
  return out;
}

function runShow(game, snap, tokens) {
  const what = tokens[1]?.toLowerCase();
  const rest = tokens.slice(2);
  switch (what) {
    case 'status': case 'time': case 'objectives': return showStatus(snap);
    case 'devices': case 'device': return showDevices(snap);
    case 'interfaces': case 'interface': case 'int': return showInterfaces(snap, rest[0]);
    case 'links': case 'link': return showLinks(snap);
    case 'route': case 'routes': return showRoute(snap, rest[0]);
    case 'flows': case 'flow': return showFlows(snap, rest[0]);
    case 'path': return showPath(game, snap, rest);
    case 'workloads': case 'workload': return showWorkloads(snap);
    case 'racks': case 'rack': return showRacks(snap);
    case 'subnets': case 'subnet': return showSubnets(snap);
    case 'policy': case 'policies': return showPolicy(snap);
    case 'access': return showAccess(snap);
    case 'jobs': case 'job': case 'queue': case 'timed': return showJobs(snap);
    case 'backup': return showBackup(snap);
    case 'impact': return showImpact(snap);
    case 'log': return showLog(snap, rest[0]);
    case 'failure': return showFailure(game, snap, rest);
    default:
      return [text(`show 后面可以接：${[...new Set(CLI_COMMANDS.filter((c) => c.usage.startsWith('show ')).map((c) => c.usage.split(' ')[1]))].join('、')}`, 'warn')];
  }
}

/**
 * 执行一行 CLI 文本。
 * @param {import('../sim/game.js').Game} game
 * @param {string} line
 * @param {{dispatch?: (cmd: object) => object}} [opts] dispatch：变更命令的提交入口，默认直接交给内核。
 *   界面传入自己的入口，让 CLI 与按钮走同一条路径（自动存档、刷新等都一致）。
 * @returns {{output: object[], command: object|null, result: object|null}}
 */
export function runCli(game, line, opts = {}) {
  const dispatch = opts.dispatch ?? ((cmd) => game.dispatch(cmd));
  const tokens = String(line ?? '').trim().split(/\s+/).filter(Boolean);
  const done = (output, command = null, result = null) => ({ output, command, result });
  if (tokens.length === 0) return done([]);

  const snap = game.getSnapshot();
  const head = tokens[0].toLowerCase();

  if (head === 'help' || head === '?') return done(helpOutput());
  if (head === 'show') return done(runShow(game, snap, tokens));

  if (head === 'test') {
    if (tokens[1]?.toLowerCase() !== 'access' || tokens.length !== 5) {
      return done([text('用法：test access <源> <目的> <服务>，例如 test access n1 stor-b stor-data', 'warn')]);
    }
    const src = findDevice(snap, tokens[2]);
    const dst = findDevice(snap, tokens[3]);
    if (!src || !dst) return done([text(`没有名为 ${!src ? tokens[2] : tokens[3]} 的设备`, 'bad')]);
    return done(probeOutput(game, snap, src, dst, tokens[4].toLowerCase()));
  }

  if (head === 'preview') {
    const rest = tokens.slice(1);
    if (rest.length === 0) return done(previewOutput(game, snap, []));
    const parsed = parseAction(snap, rest);
    if (!parsed.cmd) {
      return done([text(parsed.error ?? 'preview 后面接一条变更命令，例如 preview backup rate 10 at 20:00', 'warn')]);
    }
    return done(previewOutput(game, snap, [parsed.cmd]));
  }

  if (ACTION_HEADS.includes(head)) {
    const parsed = parseAction(snap, tokens);
    if (!parsed.cmd) return done([text(parsed.error, 'warn')]);
    const result = dispatch(parsed.cmd);
    return done([resultLine(result)], parsed.cmd, result);
  }

  return done([text(`不认识的命令“${tokens[0]}”。输入 help 查看已支持的命令。`, 'warn')]);
}

// —— 补全与纯文本渲染 ——

const KEYWORDS = [
  'help', 'show', 'test', 'access', 'preview', 'backup', 'rate', 'pause', 'resume', 'maintenance', 'start',
  'interface', 'shutdown', 'up', 'place', 'all', 'link', 'add', 'net', 'apply', 'subnet', 'no-advertise',
  'allow', 'deny', 'validate', 'cancel', 'at',
  'status', 'devices', 'interfaces', 'links', 'route', 'flows', 'path', 'workloads', 'racks', 'subnets',
  'policy', 'jobs', 'impact', 'log', 'failure',
];

/**
 * 补全最后一个词。返回候选词；只有一个候选时界面直接补上。
 * @returns {string[]}
 */
export function completeCli(game, line) {
  const snap = game.getSnapshot();
  const m = String(line).match(/(\S*)$/);
  const prefix = m[1].toLowerCase();
  if (!prefix) return [];
  const vocab = new Set([
    ...KEYWORDS,
    ...Object.keys(snap.devices).filter((id) => snap.devices[id].kind !== 'passive'),
    ...Object.keys(snap.racks),
    ...Object.keys(snap.workloads),
    ...Object.keys(snap.net.zones),
    ...Object.keys(snap.net.services),
    ...Object.values(snap.jobs).filter((j) => j.state === 'waiting').map((j) => j.id),
    ...snap.timed.map((t) => t.id),
  ]);
  return [...vocab].filter((w) => w.startsWith(prefix) && w !== prefix).sort();
}

/** 显示宽度：中日韩文字与全角符号按两格计算。 */
function displayWidth(str) {
  let w = 0;
  for (const ch of str) {
    const c = ch.codePointAt(0);
    w += c >= 0x2e80 && c <= 0xffef && !(c >= 0xff61 && c <= 0xff9f) ? 2 : 1;
  }
  return w;
}

/** 把输出块渲染成纯文本行（终端与测试使用）。 */
export function renderText(output) {
  const lines = [];
  for (const block of output) {
    if (block.kind === 'text') {
      lines.push(block.text);
      continue;
    }
    const all = [block.head, ...block.rows];
    const widths = block.head.map((_, i) => Math.max(...all.map((row) => displayWidth(row[i] ?? ''))));
    for (const [n, row] of all.entries()) {
      lines.push(row.map((cell, i) => (cell ?? '') + ' '.repeat(widths[i] - displayWidth(cell ?? ''))).join('  ').trimEnd());
      if (n === 0) lines.push(widths.map((w) => '-'.repeat(w)).join('  '));
    }
  }
  return lines;
}
