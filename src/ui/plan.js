// 草案（规划状态）的纯函数：条目说明、网段自动分配、规划时的访问关系检查。
// 这些函数不修改世界，也不依赖 DOM，可以在 Node 里直接测试。

import { parseCidr, cidrOverlaps, formatIp } from '../sim/ip.js';
import { evalPolicy } from '../sim/network.js';
import { zoneOfDevice } from '../sim/model.js';
import { describeCommand } from '../sim/commands.js';
import { fmtT, fmtDuration } from '../sim/format.js';

/** 草案条目的默认先后：先施工，再配置，再验证，再安排维护与限速。 */
export const DRAFT_PRIORITY = {
  PlaceServers: 1,
  AddLink: 1,
  ApplyNetworkConfig: 2,
  RunValidation: 3,
  ScheduleMaintenance: 4,
  SetBackupRate: 5,
  SetInterface: 5,
};

/** 同一件事在草案里只保留一条：再次规划时替换原来的条目。 */
function uniqueKey(cmd) {
  switch (cmd.type) {
    case 'PlaceServers': return 'place';
    case 'ApplyNetworkConfig': return `net:${cmd.zoneId}`;
    case 'RunValidation': return `validate:${cmd.workloadId}`;
    case 'ScheduleMaintenance': return `maint:${cmd.deviceId}`;
    case 'AddLink': return `link:${cmd.a}:${cmd.b}`;
    case 'SetBackupRate': return `rate:${cmd.executeAtMs ?? 'now'}`;
    case 'SetInterface': return `if:${cmd.deviceId}:${cmd.portId}:${cmd.executeAtMs ?? 'now'}`;
    default: return `${cmd.type}:${JSON.stringify(cmd)}`;
  }
}

const whenOf = (cmd) => cmd.executeAtMs ?? cmd.startAtMs ?? -1;

/**
 * 把一条命令放进草案列表，返回新列表和它的位置（不修改原列表）。
 * @param {{id: number, cmd: object}[]} list
 */
export function insertDraft(list, cmd, id) {
  const key = uniqueKey(cmd);
  const existing = list.findIndex((d) => uniqueKey(d.cmd) === key);
  if (existing >= 0) {
    const next = list.slice();
    next[existing] = { id: list[existing].id, cmd };
    return { list: next, index: existing };
  }
  const pri = DRAFT_PRIORITY[cmd.type] ?? 9;
  let index = list.length;
  for (let i = 0; i < list.length; i++) {
    const other = list[i].cmd;
    const otherPri = DRAFT_PRIORITY[other.type] ?? 9;
    if (otherPri > pri || (otherPri === pri && pri === 5 && whenOf(other) > whenOf(cmd))) {
      index = i;
      break;
    }
  }
  const next = list.slice();
  next.splice(index, 0, { id, cmd });
  return { list: next, index };
}

/**
 * 底部“变更”面板里有没有东西可看：草案、定时命令，或者备份以外的作业（包括已经做完的）。
 * 都没有的时候面板里只剩说明文字，界面就先把它收起来，把地方让给场景。
 */
export function queueHasContent(world, draft) {
  return draft.length > 0 || world.timed.length > 0 || Object.values(world.jobs).some((j) => j.kind !== 'backup');
}

const shortName = (world, id) => world.devices[id]?.name.replace('新客户服务器 ', 'N') ?? id;

/** 草案条目的标题与补充说明。 */
export function draftText(world, level, cmd) {
  const title = describeCommand(world, cmd);
  const when = cmd.executeAtMs === undefined ? '提交后立即生效' : `${fmtT(cmd.executeAtMs)} 执行`;
  switch (cmd.type) {
    case 'PlaceServers': {
      const byRack = new Map();
      for (const p of cmd.placements) {
        if (!byRack.has(p.rackId)) byRack.set(p.rackId, []);
        byRack.get(p.rackId).push(shortName(world, p.serverId));
      }
      const cost = cmd.placements.reduce((n, p) => n + (world.devices[p.serverId]?.cost ?? 0), 0);
      const where = [...byRack].map(([rackId, names]) => `${world.racks[rackId]?.name ?? rackId}：${names.join('、')}`).join('；');
      const ms = cmd.placements.length * level.rules.installMsPerServer;
      return { title, detail: `${where} · 费用 ${cost} 点 · 安装 ${fmtDuration(ms)} + 启动 ${fmtDuration(level.rules.bootMs)}` };
    }
    case 'AddLink': {
      const kit = level.catalog.uplinkKit;
      const cfg = level.rules.configLinkPhases.reduce((n, p) => n + p.ms, 0);
      return { title, detail: `费用 ${kit.cost} 点 · 施工 ${fmtDuration(level.rules.installLinkMs)} + 配置与验证 ${fmtDuration(cfg)}` };
    }
    case 'ApplyNetworkConfig': {
      const subnets = (cmd.subnets ?? [])
        .map((s) => `${world.devices[s.leafId]?.name ?? s.leafId} ${s.cidr}${s.advertise === false ? '（不宣告）' : ''}`)
        .join('、');
      return { title, detail: `${subnets || '没有网段'} · ${(cmd.policies ?? []).length} 条访问规则 · 下发 ${fmtDuration(level.rules.applyConfigMs)}` };
    }
    case 'RunValidation':
      return { title, detail: `安装、启动和配置完成后自动开始，用时 ${fmtDuration(level.rules.validateMs)}` };
    case 'ScheduleMaintenance': {
      const plan = level.maintenancePlans.find((p) => p.deviceId === cmd.deviceId);
      const start = cmd.startAtMs ?? plan?.windowStartMs;
      return { title, detail: `${fmtT(start)} 开始，工期 ${fmtDuration(plan?.durationMs ?? 0)}，期间退出承载` };
    }
    default:
      return { title, detail: when };
  }
}

/** 某个分区的服务器在各台 Leaf 下的数量（world 可以是当前快照，也可以是规划后的世界）。 */
export function leavesWithServers(world, zoneId) {
  const count = new Map();
  for (const wl of Object.values(world.workloads)) {
    if (wl.zoneId !== zoneId) continue;
    for (const id of wl.sources) {
      const dev = world.devices[id];
      if (dev.attach) count.set(dev.attach.leafId, (count.get(dev.attach.leafId) ?? 0) + 1);
    }
  }
  return [...count].map(([leafId, n]) => ({ leafId, count: n })).sort((a, b) => (a.leafId < b.leafId ? -1 : 1));
}

/**
 * 从分区的建议地址池里，为每台 Leaf 自动分配一个互不冲突的网段（设计文档 5.3）。
 * @returns {Record<string, string>} leafId → CIDR；地址池用尽时对应的 Leaf 不出现在结果里
 */
export function autoSubnets(world, zoneId, leafIds) {
  const zone = world.net.zones[zoneId];
  const pool = parseCidr(zone.suggestPool);
  const len = zone.suggestLen;
  const taken = [
    ...Object.values(world.net.subnets).filter((s) => s.zoneId !== zoneId || s.locked).map((s) => parseCidr(s.cidr)),
    ...world.net.reserved.map((r) => parseCidr(r.cidr)),
  ];
  const result = {};
  const size = 2 ** (32 - len);
  let offset = 0;
  for (const leafId of leafIds) {
    while (offset < pool.size) {
      const candidate = parseCidr(`${formatIp(pool.base + offset)}/${len}`);
      offset += size;
      if (!taken.some((t) => cidrOverlaps(t, candidate))) {
        result[leafId] = candidate.text;
        taken.push(candidate);
        break;
      }
    }
  }
  return result;
}

function zoneOfRef(world, ref) {
  if (ref.zone) return ref.zone;
  if (ref.workload) return world.workloads[ref.workload].zoneId ?? null;
  if (ref.device) return zoneOfDevice(world, world.devices[ref.device]);
  return null;
}

/**
 * 规划时的访问关系检查（设计文档 5.3：同时提供允许和禁止访问的验证项）。
 * 只按“策略 + 路由宣告”推断；端点是否就绪、实际路径是否存在由提交后的交付验证判定。
 *
 * @param {object} world 当前快照或规划后的世界
 * @param {object} level
 * @param {{subnets: object[], policies: object[]}} spec 待提交的配置
 */
export function checkAccessPlan(world, level, spec) {
  const policies = [
    ...world.net.policies.filter((p) => p.locked),
    ...(spec.policies ?? []).map((p, i) => ({ ...p, id: `新规则 ${i + 1}` })),
  ];
  const stateLike = { net: { policies } };
  const services = Object.keys(world.net.services);
  const items = [];

  for (const rel of level.objectives.access) {
    const src = zoneOfRef(world, rel.src);
    const dst = zoneOfRef(world, rel.dst);
    if (rel.kind === 'allow') {
      const r = evalPolicy(stateLike, src, dst, rel.service);
      const ok = r.action === 'allow';
      items.push({ id: rel.id, kind: rel.kind, label: rel.label, ok, text: ok ? `策略放行：${r.text}` : `策略没有放行：${r.text}` });
    } else {
      const open = (rel.service === 'any' ? services : [rel.service])
        .map((svc) => ({ svc, r: evalPolicy(stateLike, src, dst, svc) }))
        .filter((x) => x.r.action === 'allow');
      items.push({
        id: rel.id, kind: rel.kind, label: rel.label, ok: open.length === 0,
        text: open.length === 0
          ? '所有服务都被拒绝，隔离成立'
          : `${open[0].r.text}放行了 ${open.map((x) => world.net.services[x.svc].name).join('、')}`,
      });
    }
  }

  const silent = (spec.subnets ?? []).filter((s) => s.advertise === false);
  items.push({
    id: 'routes', kind: 'allow', label: '去程与回程路由',
    ok: silent.length === 0 && (spec.subnets ?? []).length > 0,
    text: (spec.subnets ?? []).length === 0
      ? '还没有配置网段'
      : silent.length === 0
        ? '新网段向 Fabric 宣告，其他 Leaf 可以学到去往新客户的路由'
        : `${silent.map((s) => s.cidr).join('、')} 没有宣告：其他 Leaf 学不到这段地址，存储的回包和运维访问都无路可走`,
  });
  return items;
}
