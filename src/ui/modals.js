// 对话框：任务简报、规划表单（放置、网络配置、上联、维护、限速）、存档与帮助。
//
// 规划表单只负责收集参数。能不能做、做完之后是什么样，都交给内核在世界副本上试算（tryCommand），
// 界面不自己重写一遍校验规则，所以这里的提示和提交时的受理结果不会不一致。

import { html, cx, Component } from './h.js';
import {
  S, level, closeModal, openModal, draftPut, draftRemove, draftFind, draftReplace, tryCommand,
  loadRecord, deleteRecord, saveManual, exportText, importText, toast, guideStart, guideDecline,
} from './store.js';
import { Icon, Mark, Button, Fold, shortDev, WlDot } from './kit.js';
import { leavesWithServers, autoSubnets, checkAccessPlan } from './plan.js';
import {
  fmtT, fmtClock, fmtDuration, fmtRate, fmtRateLong, fmtData, fmtPower, parseT,
} from '../sim/format.js';
import { KERNEL_VERSION } from '../sim/units.js';
import { CLI_COMMANDS } from '../cli/cli.js';
import { Shell } from './shell.js';
import { guideTip } from './guide.js';
import { SUGGEST } from './guide-steps.js';
import { PreviewModal, ReviewModal } from './review.js';

// —— 公共零件 ——

// 同一份世界和草案下，同一条命令只试算一次
let trialStamp = '';
const trialMemo = new Map();

/** 让内核在世界副本上试提交一条命令，返回受理结果和提交后的世界。 */
function trial(cmd, replaceId = null) {
  const stamp = `${S.gameId}|${S.snap.version}|${JSON.stringify(S.draft.map((d) => [d.id, d.cmd]))}`;
  if (stamp !== trialStamp) {
    trialStamp = stamp;
    trialMemo.clear();
  }
  const key = `${replaceId}|${JSON.stringify(cmd)}`;
  if (!trialMemo.has(key)) trialMemo.set(key, tryCommand(cmd, replaceId));
  return trialMemo.get(key);
}

const stripVerb = (message) => message.replace(/^(已接受并排队|已接受|立即生效|已登记定时命令)：/, '');

/** 内核对这条命令的试算结论。 */
function Verdict({ result, hint }) {
  if (!result) return html`<p class="verdict is-idle"><${Mark} tone="idle">尚未选择<//><span>${hint}</span></p>`;
  return html`<p class=${cx('verdict', result.ok ? 'is-ok' : 'is-bad')}>
    <${Mark} tone=${result.ok ? 'good' : 'bad'}>${result.ok ? '可以提交' : '会被拒绝'}<//>
    <span>${result.ok ? stripVerb(result.message) : result.message}</span>
  </p>`;
}

function Field({ label, hint, children }) {
  return html`<label class="field">
    <span class="field-label">${label}</span>
    ${children}
    ${hint && html`<span class="field-hint">${hint}</span>`}
  </label>`;
}

const stockServers = (snap) => Object.values(snap.devices).filter((d) => d.owner && d.state === 'stock');

// —— 任务简报 ——

function Brief({ modal }) {
  const snap = S.snap;
  const o = level.objectives;
  const plan = level.maintenancePlans[0];
  const backup = level.workloads.find((w) => w.backup);
  const servers = Object.values(snap.devices).filter((d) => d.owner);
  const demandOf = (wlId) => snap.flows.filter((f) => f.wl === wlId).reduce((n, f) => n + (f.demandKbps ?? 0), 0);
  const kit = level.catalog.uplinkKit;
  const started = snap.timeMs > 0 || snap.commandLog.length > 0;
  const first = !S.guide.known; // 第一次来：主推引导。怎么关掉简报都会带上引导，除非明确说不要
  const start = () => closeModal();
  const plain = () => {
    guideDecline();
    closeModal();
  };
  const withGuide = () => {
    guideStart();
    closeModal();
  };
  const resume = async () => {
    const error = await loadRecord('autosave');
    if (error) toast(`读取失败：${error}`, 'bad');
  };

  return html`<${Shell} title=${`《${level.title}》`} kicker="任务简报" size="lg" onClose=${start}
    foot=${html`
      <span class="foot-note">时钟现在是暂停的：先调查、再规划，准备好了再让时间走。</span>
      ${modal.resume && html`<${Button} kind="solid" icon="retry" onClick=${resume}>继续上次进度（${fmtT(modal.resume.timeMs)}）<//>`}
      ${first
        ? html`<${Button} onClick=${plain}>${started ? '回到机房，不用引导' : '直接开始，不用引导'}<//>
            <${Button} kind="primary" icon="guide" onClick=${start}>${started ? '打开引导' : '跟着引导开始'}<//>`
        : html`${!S.guide.on && html`<${Button} icon="guide" onClick=${withGuide}>打开引导<//>`}
            <${Button} kind="primary" icon="play" onClick=${start}>${started ? '回到机房' : modal.resume ? '从头开始' : '开始接班'}<//>`}`}>
    <p class="brief-lead">${level.tagline}</p>
    <p>交班单上留了三件事，都得在这个夜班里办完：</p>

    <ol class="brief-tasks">
      <li>
        <span class="brief-when">${fmtT(o.delivery.deadlineMs)} 前</span>
        <h3>交付新客户</h3>
        <p>${servers.length} 台新服务器装好、配好网络并通过交付验证，上线后以 ${fmtRateLong(demandOf('wl-new'))} 写入共享存储。</p>
      </li>
      <li>
        <span class="brief-when">${fmtT(plan.windowStartMs)}–${fmtT(plan.windowStartMs + plan.durationMs)}</span>
        <h3>${snap.devices[plan.deviceId].name} 维护</h3>
        <p>工期 ${fmtDuration(plan.durationMs)}。期间它退出承载，全网只剩另一台核心。</p>
      </li>
      <li>
        <span class="brief-when">${fmtT(o.backup.deadlineMs)} 前</span>
        <h3>备份传完</h3>
        <p>${fmtData(backup.backup.totalBits)} 备份数据全部写入共享存储，可以限速或暂停。</p>
      </li>
    </ol>

    <section class="brief-rules">
      <h3>约束</h3>
      <ul>
        <li>在线业务受影响（实际速率低于需求的 ${level.rules.okRatioPct}%）每项累计不能超过 ${fmtDuration(level.rules.impactLimitMs)}。</li>
        <li>访问隔离：新客户只能访问指定的共享存储服务，管理网络可以访问它的运维服务。</li>
        <li>预算 ${level.budget} 点：服务器每台 ${servers[0].cost} 点，${kit.name}每套 ${kit.cost} 点。</li>
        <li>只有一支施工队：安装服务器和安装上联要排队。</li>
      </ul>
    </section>

    <${Fold} cls="brief-more" title="背景、规则细节与玩法" aside="想细看再展开，简报随时能从顶栏再打开">
      <p class="brief-bg">机房已经在承载业务：机柜 A 的在线业务正以 ${fmtRateLong(demandOf('wl-online'))} 持续写入机柜 B 的共享存储，
        一个 ${fmtData(backup.backup.totalBits)} 的备份也刚刚开始。</p>
      <div class="brief-cols">
        <section>
          <h3>规则细节</h3>
          <ul>
            <li>受影响时间按游戏时间累计，已有的和新客户的在线业务分别计算；备份不计入。</li>
            <li>访问隔离的完整要求：新客户不能访问原有客户业务网络和管理网络。交付验证会逐项检查允许和禁止的访问关系。</li>
            <li>维护由你安排的作业驱动，场景不会替你执行；可以提前安排，到点自动开始。</li>
            <li>备份限速可在 0～${fmtRate(backup.backup.maxKbps)} 之间调整，0 表示暂停；进度按实际分配到的速率累计，不是按限速值。</li>
          </ul>
        </section>
        <section>
          <h3>怎么玩</h3>
          <ul>
            <li>第一次玩可以<b>跟着引导</b>：它会一步步告诉你现在该点哪里，也可以替你做其中一步。顶栏的“引导”随时能开关。</li>
            <li>先看现网：网络、机房、业务三个视图，点任何对象看详情；也可以用底部的 CLI 查。</li>
            <li>把想做的变更加入<b>草案</b>，<b>预演</b>看它一路推演到结束的结果，满意后<b>提交</b>。提交后才占用资源，并按游戏时间执行。</li>
            <li>没有“选方案”的按钮。服务器放哪、要不要加上联、什么时候限速，都由你决定；结算只看实际交付结果。</li>
          </ul>
        </section>
      </div>
      <p class="brief-model">模型说明：这是确定性的流量级仿真。每条业务流只走一条路径（逐流散列选路）；链路拥塞时，经过它的流按需求比例一起缩放，没有业务优先级。
        不模拟逐包转发、队列、时延和丢包。所有容量、工期和费用都是游戏参数，不代表真实设备的报价或性能。</p>
    <//>
  <//>`;
}

// —— 放置服务器 ——

class PlaceModal extends Component {
  constructor(props) {
    super(props);
    const snap = S.snap;
    const stock = stockServers(snap);
    const draft = draftFind('PlaceServers');
    const choice = {};
    for (const d of stock) choice[d.id] = null;
    if (draft) {
      for (const p of draft.cmd.placements) if (p.serverId in choice) choice[p.serverId] = p.rackId;
    } else if (props.modal.rackId && stock.length && this.probe(stock[0], props.modal.rackId).ok) {
      for (const d of stock) choice[d.id] = props.modal.rackId;
    }
    this.state = { choice };
  }

  /** 这个机柜还放得下一台吗（由内核判断机位、电力和接入口）。 */
  probe(server, rackId) {
    return trial({ type: 'PlaceServers', placements: [{ serverId: server.id, rackId }] }).result;
  }

  command() {
    const placements = Object.entries(this.state.choice)
      .filter(([, rackId]) => rackId)
      .map(([serverId, rackId]) => ({ serverId, rackId }));
    return placements.length ? { type: 'PlaceServers', placements } : null;
  }

  pick(serverId, rackId) {
    this.setState({ choice: { ...this.state.choice, [serverId]: rackId } });
  }

  pickAll(rackId) {
    this.setState({ choice: Object.fromEntries(Object.keys(this.state.choice).map((id) => [id, rackId])) });
  }

  render() {
    const snap = S.snap;
    const { choice } = this.state;
    const stock = stockServers(snap);
    const placed = Object.values(snap.devices).filter((d) => d.owner && d.state !== 'stock');
    const racks = Object.values(snap.racks).filter((r) => r.leafId);
    const draft = draftFind('PlaceServers');
    const cmd = this.command();
    const t = cmd ? trial(cmd) : null;
    const fits = Object.fromEntries(racks.map((r) => [r.id, stock.length ? this.probe(stock[0], r.id) : { ok: false, message: '' }]));
    const dst = snap.devices[snap.workloads[stock[0]?.owner ?? level.objectives.delivery.workloadId].dst];
    const cost = cmd ? cmd.placements.reduce((n, p) => n + snap.devices[p.serverId].cost, 0) : 0;
    const left = snap.budget.total - snap.budget.spent - snap.budget.reserved;
    const tip = guideTip('place', { empty: stock.length === 0, ok: Boolean(cmd && t.result.ok) });

    const save = () => {
      if (cmd) draftPut(cmd);
      else if (draft) draftRemove(draft.id);
      closeModal();
    };

    return html`<${Shell} title="放置服务器" kicker="规划" size="lg" tip=${tip}
      foot=${html`
        <${Button} onClick=${closeModal}>取消<//>
        ${!cmd && draft
          ? html`<${Button} kind="primary" icon="trash" onClick=${save}>从草案移除<//>`
          : html`<${Button} kind="primary" icon="plus" disabled=${!cmd || !t.result.ok} pulse=${tip?.focus === 'save'}
              onClick=${save}>${draft ? '更新草案' : '加入草案'}<//>`}`}>
      ${stock.length === 0
        ? html`<p class="d-note">新服务器已经全部领用，没有可放置的库存。</p>`
        : html`
          <p class="modal-lead">为每台服务器选一个机柜。一次提交可以包含多个机柜；安装每台 ${fmtDuration(level.rules.installMsPerServer)}（占用施工队），
            装完后自动启动 ${fmtDuration(level.rules.bootMs)}。</p>
          <table class="choice-table">
            <thead><tr>
              <th>服务器</th><th>留在库存</th>
              ${racks.map((r) => html`<th key=${r.id}>机柜 ${r.label}</th>`)}
            </tr></thead>
            <tbody>
              ${stock.map((d) => html`<tr key=${d.id}>
                <th scope="row">${shortDev(d)}<small>${d.uSize}U · ${fmtPower(d.powerW)} · ${fmtRate(d.nicKbps)} · ${d.cost} 点</small></th>
                <td><label class="radio"><input type="radio" name=${`place-${d.id}`} checked=${!choice[d.id]}
                  onChange=${() => this.pick(d.id, null)} /><span>不放</span></label></td>
                ${racks.map((r) => html`<td key=${r.id}><label class=${cx('radio', !fits[r.id].ok && 'is-disabled')}
                  title=${fits[r.id].ok ? '' : fits[r.id].message}>
                  <input type="radio" name=${`place-${d.id}`} disabled=${!fits[r.id].ok} checked=${choice[d.id] === r.id}
                    onChange=${() => this.pick(d.id, r.id)} /><span>${r.label}</span></label></td>`)}
              </tr>`)}
              <tr class="choice-all">
                <th scope="row">全部</th>
                <td><button type="button" class="link-btn" onClick=${() => this.pickAll(null)}>都不放</button></td>
                ${racks.map((r) => html`<td key=${r.id}><button type="button" disabled=${!fits[r.id].ok}
                  class=${cx('link-btn', tip?.focus === 'all' && r.id === SUGGEST.rackId && 'is-guide-on')}
                  onClick=${() => this.pickAll(r.id)}>全放 ${r.label}</button></td>`)}
              </tr>
            </tbody>
          </table>

          <div class="rack-cards">
            ${racks.map((r) => {
              const now = snap.perf.racks[r.id];
              const after = t?.result.ok ? t.after.perf.racks[r.id] : now;
              const count = Object.values(choice).filter((id) => id === r.id).length;
              const route = S.game.routeFromLeaf(r.leafId, dst.ip);
              const change = (a, b, fmt) => (a === b ? fmt(a) : html`${fmt(a)} → <b>${fmt(b)}</b>`);
              return html`<section key=${r.id} class=${cx('rack-card', !fits[r.id].ok && 'is-off', count > 0 && 'is-on')}>
                <header><b>机柜 ${r.label}</b><span>${r.name}</span>${count > 0 && html`<em>放 ${count} 台</em>`}</header>
                ${fits[r.id].ok
                  ? html`<dl>
                      <div><dt>机位</dt><dd>${change(now.uFree, after.uFree, (v) => `${v}U`)}</dd></div>
                      <div><dt>电力余量</dt><dd>${change(now.powerFreeW, after.powerFreeW, fmtPower)}</dd></div>
                      <div><dt>25G 接入口</dt><dd>${change(now.accessFree, after.accessFree, (v) => `${v} 个`)}</dd></div>
                    </dl>
                    <p>
                      ${route.kind === 'local' && `${dst.name}就在本柜：新业务的数据留在柜内，不经过核心，也不占用任何上联。`}
                      ${route.kind === 'fabric' && `去往${dst.name}要经 ${route.via.map((id) => snap.devices[id].name).join('、')} 跨机柜：占用本柜的上联和存储所在机柜的上联。`}
                      ${route.kind === 'none' && `目前没有去往${dst.name}的路由。`}
                    </p>`
                  : html`<p><${Mark} tone="idle">不能放置<//> ${fits[r.id].message}</p>`}
              </section>`;
            })}
          </div>

          ${placed.length > 0 && html`<p class="d-note">已提交放置：${placed.map((d) => `${shortDev(d)}（机柜 ${snap.racks[d.rackId].label}）`).join('、')}。</p>`}
          ${cmd && html`<p class="modal-sum">费用 <b>${cost} 点</b>（可用 ${left} 点） · 安装 ${fmtDuration(cmd.placements.length * level.rules.installMsPerServer)}
            + 启动 ${fmtDuration(level.rules.bootMs)}</p>`}
          <${Verdict} result=${t?.result} hint="选好机柜后，内核会检查机位、电力、接入口和预算。" />`}
    <//>`;
  }
}

// —— 新客户网络配置 ——

const ACTION_NAME = { allow: '允许', deny: '拒绝' };

class NetcfgModal extends Component {
  constructor(props) {
    super(props);
    const snap = S.snap;
    this.zoneId = Object.values(snap.net.zones).find((z) => z.playerManaged).id;
    const draft = draftFind('ApplyNetworkConfig');
    const subnets = {};
    let rules = [];
    if (draft) {
      for (const s of draft.cmd.subnets ?? []) subnets[s.leafId] = { cidr: s.cidr, advertise: s.advertise !== false };
      rules = (draft.cmd.policies ?? []).map(({ src, dst, service, action }) => ({ src, dst, service, action }));
    } else {
      for (const s of Object.values(snap.net.subnets)) {
        if (s.zoneId === this.zoneId && !s.locked) subnets[s.leafId] = { cidr: s.cidr, advertise: s.advertise };
      }
      rules = snap.net.policies.filter((p) => !p.locked).map(({ src, dst, service, action }) => ({ src, dst, service, action }));
    }
    // 还没有网段的 Leaf 先自动分配一个，玩家可以改
    const world = this.world();
    const leaves = leavesWithServers(world, this.zoneId).map((l) => l.leafId);
    const auto = autoSubnets(world, this.zoneId, leaves);
    this.autoFilled = false;
    for (const id of leaves) {
      if (!subnets[id] && auto[id]) {
        subnets[id] = { cidr: auto[id], advertise: true };
        this.autoFilled = true;
      }
    }
    this.state = { subnets, rules };
  }

  /** 草案生效后的世界（服务器按规划放好之后），没有草案时就是当前世界。 */
  world() {
    return S.plan?.after ?? S.snap;
  }

  setSubnet(leafId, patch) {
    const cur = this.state.subnets[leafId] ?? { cidr: '', advertise: true };
    this.setState({ subnets: { ...this.state.subnets, [leafId]: { ...cur, ...patch } } });
  }

  setRule(i, patch) {
    this.setState({ rules: this.state.rules.map((r, k) => (k === i ? { ...r, ...patch } : r)) });
  }

  moveRule(i, delta) {
    const rules = this.state.rules.slice();
    const j = i + delta;
    if (j < 0 || j >= rules.length) return;
    [rules[i], rules[j]] = [rules[j], rules[i]];
    this.setState({ rules });
  }

  render() {
    const snap = S.snap;
    const world = this.world();
    const zone = snap.net.zones[this.zoneId];
    const { subnets, rules } = this.state;
    const leaves = leavesWithServers(world, this.zoneId);
    const draft = draftFind('ApplyNetworkConfig');
    const zones = Object.values(snap.net.zones);
    const services = Object.values(snap.net.services);
    const locked = snap.net.policies.filter((p) => p.locked);
    const zoneName = (id) => (id === 'any' ? '任意分区' : snap.net.zones[id]?.name ?? id);
    const svcName = (id) => (id === 'any' ? '任意服务' : snap.net.services[id]?.name ?? id);

    const spec = {
      subnets: leaves.map(({ leafId }) => ({
        leafId, cidr: (subnets[leafId]?.cidr ?? '').trim(), advertise: subnets[leafId]?.advertise !== false,
      })),
      policies: rules,
    };
    const cmd = { type: 'ApplyNetworkConfig', zoneId: this.zoneId, ...spec };
    const t = trial(cmd);
    const checks = checkAccessPlan(world, level, spec);
    const failing = checks.filter((c) => !c.ok).length;
    const tip = guideTip('netcfg', { empty: leaves.length === 0, ok: t.result.ok, failing, rules: rules.length });
    // “替我填好”：建议的两条规则，并且每个网段都宣告
    const fillSuggested = () => this.setState({
      rules: tip.fill,
      subnets: Object.fromEntries(Object.entries(subnets).map(([id, s]) => [id, { ...s, advertise: true }])),
    });

    const autoAll = () => {
      const auto = autoSubnets(world, this.zoneId, leaves.map((l) => l.leafId));
      const next = { ...subnets };
      for (const [leafId, cidr] of Object.entries(auto)) next[leafId] = { cidr, advertise: next[leafId]?.advertise !== false };
      this.setState({ subnets: next });
    };
    const save = () => {
      draftPut(cmd);
      closeModal();
    };
    const zoneSelect = (value, onChange, label) => html`<select class="input" aria-label=${label} value=${value}
      onChange=${(e) => onChange(e.target.value)}>
      <option value="any">任意分区</option>
      ${zones.map((z) => html`<option key=${z.id} value=${z.id}>${z.name}</option>`)}
    </select>`;

    return html`<${Shell} title=${`${zone.name}配置`} kicker="规划" size="lg" tip=${tip}
      tipAction=${tip?.fill && { label: rules.length ? '替我改好' : '替我填好这两条', run: fillSuggested }}
      foot=${html`
        ${t.result.ok && failing > 0 && html`<span class="foot-note"><${Mark} tone="warn">${failing} 项访问关系不符合要求<//> 仍然可以提交，但交付验证会指出问题。</span>`}
        <${Button} onClick=${closeModal}>取消<//>
        <${Button} kind="primary" icon="plus" disabled=${!t.result.ok} pulse=${tip?.focus === 'save'}
          onClick=${save}>${draft ? '更新草案' : '加入草案'}<//>`}>
      ${leaves.length === 0
        ? html`<p class="d-alert"><${Mark} tone="idle">还没有服务器<//> 网段和网关配在服务器所在的接入交换机上：先规划放置，再回来配置网络。</p>
            <div class="d-actions"><${Button} icon="plus" onClick=${() => openModal({ type: 'place' })}>放置服务器<//></div>`
        : html`
          <section class="form-sec">
            <h3><span>网段与网关</span>
              <small>${this.autoFilled ? '已从地址池自动分配，可以修改' : `建议地址池 ${zone.suggestPool}`}</small></h3>
            <div class="subnet-rows">
              ${leaves.map(({ leafId, count }) => {
                const s = subnets[leafId] ?? { cidr: '', advertise: true };
                return html`<div key=${leafId} class="subnet-row">
                  <span class="subnet-leaf"><b>${snap.devices[leafId].name}</b><small>${count} 台服务器</small></span>
                  <input class="input mono" type="text" aria-label=${`${snap.devices[leafId].name} 的网段`} placeholder="例如 10.30.0.0/26"
                    spellcheck=${false} value=${s.cidr} onInput=${(e) => this.setSubnet(leafId, { cidr: e.target.value })} />
                  <label class="check"><input type="checkbox" checked=${s.advertise !== false}
                    onChange=${(e) => this.setSubnet(leafId, { advertise: e.target.checked })} /><span>向 Fabric 宣告这段路由</span></label>
                </div>`;
              })}
            </div>
            <div class="form-tools">
              <${Button} small icon="retry" onClick=${autoAll}>重新自动分配<//>
              <span class="dim">网关取网段的第一个地址，服务器地址依次分配；与已有网段冲突会被拒绝。</span>
            </div>
          </section>

          <section class="form-sec">
            <h3><span>访问规则</span><small>自上而下，第一条命中的生效</small></h3>
            <details class="locked-rules">
              <summary>历史规则 ${locked.length} 条（只读，先于新规则匹配）</summary>
              <ol>
                ${locked.map((p) => html`<li key=${p.id}><span class="mono">${p.id}</span>
                  <span>${zoneName(p.src)} → ${zoneName(p.dst)} · ${svcName(p.service)}</span>
                  <b>${ACTION_NAME[p.action]}</b><small>${p.note}</small></li>`)}
              </ol>
            </details>
            ${rules.length === 0
              ? html`<p class="d-note">还没有新规则。未匹配任何规则的跨分区访问一律拒绝；同一分区内默认放行。</p>`
              : html`<ol class="rule-list">
                  ${rules.map((r, i) => html`<li key=${i} class="rule">
                    <span class="rule-n">${i + 1}</span>
                    ${zoneSelect(r.src, (v) => this.setRule(i, { src: v }), '源分区')}
                    <span class="rule-arrow">→</span>
                    ${zoneSelect(r.dst, (v) => this.setRule(i, { dst: v }), '目的分区')}
                    <select class="input" aria-label="服务" value=${r.service} onChange=${(e) => this.setRule(i, { service: e.target.value })}>
                      <option value="any">任意服务</option>
                      ${services.map((s) => html`<option key=${s.id} value=${s.id}>${s.name}</option>`)}
                    </select>
                    <select class=${cx('input', 'rule-action', `is-${r.action}`)} aria-label="动作" value=${r.action}
                      onChange=${(e) => this.setRule(i, { action: e.target.value })}>
                      <option value="allow">允许</option>
                      <option value="deny">拒绝</option>
                    </select>
                    <span class="q-btns">
                      <button type="button" title="上移" disabled=${i === 0} onClick=${() => this.moveRule(i, -1)}><${Icon} name="up" /></button>
                      <button type="button" title="下移" disabled=${i === rules.length - 1} onClick=${() => this.moveRule(i, 1)}><${Icon} name="down" /></button>
                      <button type="button" title="删除这条规则" onClick=${() => this.setState({ rules: rules.filter((_, k) => k !== i) })}><${Icon} name="trash" /></button>
                    </span>
                  </li>`)}
                </ol>`}
            <div class="form-tools">
              <${Button} small icon="plus" disabled=${rules.length >= 16}
                onClick=${() => this.setState({ rules: [...rules, { src: this.zoneId, dst: 'any', service: 'any', action: 'deny' }] })}>添加规则<//>
              <span class="dim">规则按连接的发起方向和服务匹配；获准的连接包含回包，但回程路由必须存在。</span>
            </div>
          </section>

          <section class="form-sec">
            <h3><span>访问关系检查</span><small>按策略和路由宣告推断；端点与实际路径由交付验证确认</small></h3>
            <ul class="d-checks">
              ${checks.map((c) => html`<li key=${c.id} class=${c.ok ? 'is-ok' : 'is-bad'}>
                <${Icon} name=${c.ok ? 'check' : 'x'} size=${12} />
                <div><b>${c.id === 'routes' ? c.label : `${c.kind === 'allow' ? '应当允许' : '应当禁止'}：${c.label}`}</b><small>${c.text}</small></div>
              </li>`)}
            </ul>
          </section>
          <p class="modal-sum">配置在相关服务器装好并启动后下发，用时 ${fmtDuration(level.rules.applyConfigMs)}。</p>`}
      ${leaves.length > 0 && html`<${Verdict} result=${t.result} />`}
    <//>`;
  }
}

// —— 新增上联 ——

class LinkModal extends Component {
  constructor(props) {
    super(props);
    const editing = props.modal.editId ? S.draft.find((d) => d.id === props.modal.editId) : draftFind('AddLink');
    this.editId = editing?.id ?? null;
    let choice = editing ? { a: editing.cmd.a, b: editing.cmd.b } : null;
    if (!choice) {
      const open = this.options().flat().filter((o) => o.result.ok);
      if (open.length === 1) choice = { a: open[0].a, b: open[0].b };
    }
    this.state = { choice };
  }

  /** 每一对 Leaf–Spine 能不能再加一条上联，由内核判断端口、组件和预算。 */
  options() {
    const devs = Object.values(S.snap.devices);
    const spines = devs.filter((d) => d.kind === 'spine');
    return devs.filter((d) => d.kind === 'leaf').map((leaf) => spines.map((spine) => ({
      a: leaf.id, b: spine.id, result: trial({ type: 'AddLink', a: leaf.id, b: spine.id }, this.editId).result,
    })));
  }

  render() {
    const snap = S.snap;
    const { choice } = this.state;
    const kit = level.catalog.uplinkKit;
    const spines = Object.values(snap.devices).filter((d) => d.kind === 'spine');
    const rows = this.options();
    const cmd = choice ? { type: 'AddLink', a: choice.a, b: choice.b } : null;
    const t = cmd ? trial(cmd, this.editId) : null;
    const link = t?.result.ok ? t.after.links[t.result.linkId] : null;
    const existing = cmd ? Object.values(snap.links).filter((l) => l.a.dev === cmd.a) : [];
    const parallel = existing.filter((l) => l.b.dev === cmd?.b).length;
    const cfg = level.rules.configLinkPhases.reduce((n, p) => n + p.ms, 0);
    const kits = snap.inventory.uplinkKits;

    const save = () => {
      if (this.editId !== null) draftReplace(this.editId, cmd);
      else draftPut(cmd);
      closeModal();
    };
    const remove = () => {
      draftRemove(this.editId);
      closeModal();
    };

    return html`<${Shell} title="新增上联" kicker="规划" size="md"
      foot=${html`
        ${this.editId !== null && html`<${Button} icon="trash" onClick=${remove}>从草案移除<//>`}
        <${Button} onClick=${closeModal}>取消<//>
        <${Button} kind="primary" icon="plus" disabled=${!t?.result.ok} onClick=${save}>${this.editId !== null ? '更新草案' : '加入草案'}<//>`}>
      <p class="modal-lead">领用一套${kit.name}（${fmtRateLong(kit.speedKbps)}，${kit.cost} 点，库存 ${kits} 套），在一台接入交换机和一台核心之间新增一条独立链路。</p>
      <table class="choice-table pick-table">
        <thead><tr><th>接入交换机</th>${spines.map((s) => html`<th key=${s.id}>${s.name}</th>`)}</tr></thead>
        <tbody>
          ${rows.map((row) => html`<tr key=${row[0].a}>
            <th scope="row">${snap.devices[row[0].a].name}</th>
            ${row.map((o) => {
              const on = choice && choice.a === o.a && choice.b === o.b;
              return html`<td key=${o.b}>
                <button type="button" class=${cx('pick', on && 'is-on', !o.result.ok && 'is-off')} disabled=${!o.result.ok}
                  aria-pressed=${on} onClick=${() => this.setState({ choice: { a: o.a, b: o.b } })}>
                  <${Icon} name=${o.result.ok ? (on ? 'check' : 'plus') : 'lock'} size=${12} />
                  <span>${o.result.ok ? (on ? '已选' : '可以新增') : o.result.message}</span>
                </button></td>`;
            })}
          </tr>`)}
        </tbody>
      </table>
      ${link && html`<dl class="kv">
        <div><dt>端口</dt><dd>${snap.devices[link.a.dev].name} ${link.a.port} ↔ ${snap.devices[link.b.dev].name} ${link.b.port}</dd></div>
        <div><dt>容量变化</dt><dd>${snap.devices[cmd.a].name} 的上联 ${existing.length} 条 → <b>${existing.length + 1} 条</b>，
          合计 ${fmtRate(existing.reduce((n, l) => n + l.capKbps, 0))} → <b>${fmtRate(existing.reduce((n, l) => n + l.capKbps, 0) + link.capKbps)}</b></dd></div>
        ${parallel > 0 && html`<div><dt>并行链路</dt><dd>这对设备之间将有 ${parallel + 1} 条链路：每条独立计量，业务流按散列分到其中一条上，不会平均摊开。</dd></div>`}
        <div><dt>工期</dt><dd>施工 ${fmtDuration(level.rules.installLinkMs)}（占用施工队，和服务器安装排队） + 配置与验证 ${fmtDuration(cfg)}；验证完成后才能转发。</dd></div>
      </dl>`}
      <${Verdict} result=${t?.result} hint="选择要连接的一对设备。" />
    <//>`;
  }
}

// —— 安排维护 ——

class MaintModal extends Component {
  constructor(props) {
    super(props);
    this.plan = level.maintenancePlans.find((p) => p.deviceId === props.modal.deviceId) ?? level.maintenancePlans[0];
    const draft = S.draft.find((d) => d.cmd.type === 'ScheduleMaintenance' && d.cmd.deviceId === this.plan.deviceId);
    this.draftId = draft?.id ?? null;
    const start = draft?.cmd.startAtMs ?? Math.max(this.plan.windowStartMs, S.snap.timeMs);
    this.state = { text: fmtClock(start) };
  }

  render() {
    const snap = S.snap;
    const plan = this.plan;
    const dev = snap.devices[plan.deviceId];
    const startAtMs = parseT(this.state.text);
    const cmd = startAtMs === null ? null : { type: 'ScheduleMaintenance', deviceId: dev.id, startAtMs };
    const t = cmd ? trial(cmd) : null;
    const links = Object.values(snap.links).filter((l) => l.a.dev === dev.id || l.b.dev === dev.id);
    const through = links.reduce((n, l) => n + snap.net.links[l.id].ab.loadKbps, 0);
    const flows = Object.values(snap.net.flows).filter((f) => f.rateKbps > 0 && f.hops.some((h) => h.to === dev.id)).length;
    const late = startAtMs !== null && startAtMs > plan.windowStartMs;
    const tip = guideTip('maint', { ok: Boolean(t?.result.ok), late });

    const save = () => {
      draftPut(cmd);
      closeModal();
    };
    const remove = () => {
      draftRemove(this.draftId);
      closeModal();
    };

    return html`<${Shell} title=${`安排 ${dev.name} 维护`} kicker="规划" size="md" tip=${tip}
      foot=${html`
        ${this.draftId !== null && html`<${Button} icon="trash" onClick=${remove}>从草案移除<//>`}
        <${Button} onClick=${closeModal}>取消<//>
        <${Button} kind="primary" icon="plus" disabled=${!t?.result.ok} pulse=${tip?.focus === 'save'}
          onClick=${save}>${this.draftId !== null ? '更新草案' : '加入草案'}<//>`}>
      <p class="modal-lead">约定的维护窗口是 ${fmtT(plan.windowStartMs)}–${fmtT(plan.windowStartMs + plan.durationMs)}。
        提交后到点自动开始，不需要你卡着时间点击。</p>
      <div class="form-row">
        <${Field} label="开始时间（游戏时间，分:秒）" hint=${`工期 ${fmtDuration(plan.durationMs)}：${plan.phases.map((p) => `${p.name} ${fmtDuration(p.ms)}`).join(' → ')}`}>
          <input class="input mono" type="text" inputmode="numeric" spellcheck=${false} value=${this.state.text}
            onInput=${(e) => this.setState({ text: e.target.value })} />
        <//>
        <div class="form-side">
          ${startAtMs !== null && html`<b class="mono">${fmtT(startAtMs)}–${fmtT(startAtMs + plan.durationMs)}</b>`}
          ${late && html`<${Mark} tone="warn">晚于约定窗口：会被记为未按期<//>`}
        </div>
      </div>
      <dl class="kv">
        <div><dt>期间</dt><dd>${dev.name} 完全退出承载，它的 ${links.length} 条链路都不转发；经过它的业务流会改走其余等价路径。</dd></div>
        <div><dt>现在经过它</dt><dd>${flows} 条流，共 ${fmtRateLong(through)}</dd></div>
        <div><dt>结束后</dt><dd>链路恢复转发，业务流回到原来的路径。</dd></div>
      </dl>
      <p class="d-note">其余路径够不够承载、该不该先调整备份或容量，可以把这项维护加入草案后用“预演”查看。</p>
      ${startAtMs === null
        ? html`<p class="verdict is-bad"><${Mark} tone="bad">时间格式不对<//><span>请写成 分:秒，例如 20:00。</span></p>`
        : html`<${Verdict} result=${t.result} />`}
    <//>`;
  }
}

// —— 备份限速 ——

class RateModal extends Component {
  constructor(props) {
    super(props);
    const snap = S.snap;
    const editing = props.modal.editId ? S.draft.find((d) => d.id === props.modal.editId) : null;
    this.editId = editing?.id ?? null;
    this.jobId = Object.values(snap.jobs).find((j) => j.kind === 'backup').id;
    const job = snap.jobs[this.jobId];
    const m = snap.objectives.maintenance;
    const at = editing?.cmd.executeAtMs;
    // 定时的默认时刻：维护窗口的起止里，还没到、也还没安排过限速的那一个
    const taken = new Set([
      ...S.draft.filter((d) => d.cmd.type === 'SetBackupRate').map((d) => d.cmd.executeAtMs),
      ...snap.timed.filter((x) => x.cmd.type === 'SetBackupRate').map((x) => x.atMs),
    ]);
    const nextMark = [m.windowStartMs, m.windowEndMs].find((x) => x > snap.timeMs && !taken.has(x)) ?? snap.timeMs;
    this.nextMark = nextMark;
    this.state = {
      gbps: editing ? Number(editing.cmd.gbps) : job.limitKbps / 1e6,
      mode: at !== undefined ? 'at' : 'now',
      text: fmtClock(at ?? nextMark),
    };
  }

  render() {
    const snap = S.snap;
    const { gbps, mode, text } = this.state;
    const job = snap.jobs[this.jobId];
    const agg = snap.net.workloads[job.workloadId];
    const max = job.maxKbps / 1e6;
    const atMs = mode === 'at' ? parseT(text) : undefined;
    const valid = Number.isFinite(gbps) && (mode === 'now' || atMs !== null);
    const cmd = valid ? { type: 'SetBackupRate', jobId: job.id, gbps, ...(mode === 'at' ? { executeAtMs: atMs } : {}) } : null;
    const t = cmd ? trial(cmd, this.editId) : null;
    const kbps = Math.round(gbps * 1e6);
    const need = kbps > 0 ? Math.ceil(job.remainingBits / kbps) : null;
    const tip = guideTip('rate', { cmd, editing: this.editId !== null });
    const fill = tip?.fill;

    const save = () => {
      if (this.editId !== null) draftReplace(this.editId, cmd);
      else draftPut(cmd);
      closeModal();
    };
    const setRate = (v) => this.setState({ gbps: Math.max(0, Math.min(max, v)) });

    return html`<${Shell} title="备份限速" kicker="规划" size="md" tip=${tip}
      tipAction=${fill && {
        label: '替我填好',
        run: () => this.setState({
          gbps: Number(fill.gbps),
          mode: fill.executeAtMs === undefined ? 'now' : 'at',
          text: fmtClock(fill.executeAtMs ?? this.nextMark),
        }),
      }}
      foot=${html`
        <${Button} onClick=${closeModal}>取消<//>
        <${Button} kind="primary" icon="plus" disabled=${!t?.result.ok} pulse=${tip?.focus === 'save'}
          onClick=${save}>${this.editId !== null ? '更新草案' : '加入草案'}<//>`}>
      <dl class="kv kv-inline">
        <div><dt>当前限速</dt><dd>${job.limitKbps === 0 ? '0（已暂停）' : fmtRateLong(job.limitKbps)}</dd></div>
        <div><dt>实际速率</dt><dd>${fmtRateLong(agg.rateKbps)}</dd></div>
        <div><dt>还剩</dt><dd>${fmtData(job.remainingBits)} / ${fmtData(job.totalBits)}</dd></div>
        <div><dt>期限</dt><dd>${fmtT(snap.objectives.backup.deadlineMs)}</dd></div>
      </dl>
      <${Field} label=${`限速（Gbps，0 表示暂停，最高 ${max}）`}>
        <div class="rate-row">
          <input type="range" min="0" max=${max} step="1" value=${Number.isFinite(gbps) ? gbps : 0} aria-label="限速滑块"
            onInput=${(e) => setRate(Number(e.target.value))} />
          <input class="input mono rate-num" type="number" min="0" max=${max} step="0.5" value=${Number.isFinite(gbps) ? gbps : ''}
            aria-label="限速数值" onInput=${(e) => this.setState({ gbps: e.target.value === '' ? NaN : Number(e.target.value) })} />
          <span>Gbps</span>
        </div>
      <//>
      <div class="preset-row" role="group" aria-label="常用值">
        ${[0, max / 4, max / 2, (max * 3) / 4, max].map((v) => html`<button type="button" key=${v}
          class=${cx('chip', 'chip-btn', gbps === v && 'is-on')} onClick=${() => setRate(v)}>${v === 0 ? '暂停' : `${v}G`}</button>`)}
      </div>
      <fieldset class="when">
        <legend class="field-label">什么时候生效</legend>
        <label class="radio"><input type="radio" name="rate-when" checked=${mode === 'now'} onChange=${() => this.setState({ mode: 'now' })} />
          <span>提交后立即生效</span></label>
        <label class="radio"><input type="radio" name="rate-when" checked=${mode === 'at'} onChange=${() => this.setState({ mode: 'at' })} />
          <span>定时：游戏时间</span>
          <input class="input mono when-input" type="text" inputmode="numeric" spellcheck=${false} value=${text} disabled=${mode !== 'at'}
            aria-label="定时执行的游戏时间" onInput=${(e) => this.setState({ text: e.target.value })} /></label>
      </fieldset>
      <p class="d-note">
        ${kbps > 0
          ? `如果一直能跑满 ${fmtRate(kbps)}，剩下的 ${fmtData(job.remainingBits)} 需要 ${fmtDuration(need)}。`
          : '暂停期间备份没有进度。'}
        这只是算术：实际速率还取决于途经链路是否拥塞。想知道几时传完，请把限速加入草案后预演。可以加入多条不同时刻的限速。
      </p>
      ${mode === 'at' && atMs === null
        ? html`<p class="verdict is-bad"><${Mark} tone="bad">时间格式不对<//><span>请写成 分:秒，例如 30:00。</span></p>`
        : html`<${Verdict} result=${t?.result} hint="请输入 0 到上限之间的数字。" />`}
    <//>`;
  }
}

// —— 存档 ——

const SAVE_KIND = { auto: '自动', checkpoint: '检查点', manual: '手动' };
const STORAGE_NOTE = {
  idb: '存档保存在这台设备的浏览器里（IndexedDB），清除站点数据会一并删除。',
  local: '存档保存在这台设备的浏览器里（localStorage），清除站点数据会一并删除。',
  memory: '当前环境不允许页面使用本地存储：存档只在这次打开期间有效。想保留进度，请用下面的“导出”。',
};

class SavesModal extends Component {
  constructor() {
    super();
    this.state = { name: '', exported: null, copied: false, importing: '', error: null, busy: false };
  }

  async load(id) {
    this.setState({ busy: true, error: null });
    const error = await loadRecord(id);
    if (error) this.setState({ busy: false, error: `读取失败：${error}` });
  }

  async copy() {
    const text = this.state.exported;
    try {
      await navigator.clipboard.writeText(text);
      this.setState({ copied: true });
    } catch {
      // 剪贴板不可用时，选中文本让玩家手动复制
      this.area?.focus();
      this.area?.select();
      this.setState({ copied: false });
      toast('无法直接写入剪贴板：文本已选中，请按 Ctrl/⌘+C 复制', 'warn');
    }
  }

  render() {
    const { name, exported, copied, importing, error, busy } = this.state;
    const snap = S.snap;
    const time = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const doImport = () => {
      const err = importText(importing);
      if (err) this.setState({ error: `导入失败：${err}` });
    };

    return html`<${Shell} title="存档与读档" kicker=${level.title} size="lg"
      foot=${html`<span class="foot-note">内核 ${KERNEL_VERSION} · 关卡版本 ${level.version}</span><${Button} onClick=${closeModal}>关闭<//>`}>
      <p class=${cx('d-note', S.storage === 'memory' && 'is-warn')}>${STORAGE_NOTE[S.storage]}</p>

      <section class="form-sec">
        <h3><span>保存当前进度</span><small>${fmtT(snap.timeMs)}${snap.settled ? ' · 已结算' : ''}，草案 ${S.draft.length} 项一并保存</small></h3>
        <div class="save-new">
          <input class="input" type="text" placeholder=${`手动存档 ${fmtT(snap.timeMs)}`} aria-label="存档名称" maxlength="40" value=${name}
            onInput=${(e) => this.setState({ name: e.target.value })} />
          <${Button} kind="solid" icon="save" onClick=${() => { saveManual(name); this.setState({ name: '' }); }}>保存<//>
        </div>
      </section>

      <section class="form-sec">
        <h3><span>已有存档</span><small>读取后时钟保持暂停</small></h3>
        ${S.saves.length === 0
          ? html`<p class="d-note">还没有存档。游戏会在暂停、提交变更时自动保存一份。</p>`
          : html`<ul class="save-list">
              ${S.saves.map((s) => html`<li key=${s.id}>
                <span class="chip">${SAVE_KIND[s.kind]}</span>
                <span class="save-name"><b>${s.name}</b><small>${time(s.savedAt)}</small></span>
                <span class="mono">${fmtT(s.timeMs)}${s.settled ? ' · 已结算' : ''}</span>
                <${Button} small disabled=${busy} onClick=${() => this.load(s.id)}>读取<//>
                <${Button} small icon="trash" title="删除这条存档" onClick=${() => deleteRecord(s.id)} />
              </li>`)}
            </ul>`}
      </section>

      <section class="form-sec">
        <h3><span>导出与导入</span><small>存档就是一段文本，可以带到别的设备</small></h3>
        <div class="io-cols">
          <div>
            <div class="form-tools">
              <${Button} small icon="doc" onClick=${() => this.setState({ exported: exportText(), copied: false })}>生成当前进度的存档文本<//>
              ${exported && html`<${Button} small icon=${copied ? 'check' : 'doc'} onClick=${() => this.copy()}>${copied ? '已复制' : '复制'}<//>`}
            </div>
            ${exported && html`<textarea class="input mono io-text" readonly aria-label="存档文本" ref=${(el) => (this.area = el)}
              onFocus=${(e) => e.target.select()} value=${exported}></textarea>`}
          </div>
          <div>
            <textarea class="input mono io-text" placeholder="把存档文本粘贴到这里" aria-label="要导入的存档文本" spellcheck=${false}
              value=${importing} onInput=${(e) => this.setState({ importing: e.target.value, error: null })}></textarea>
            <div class="form-tools">
              <${Button} small icon="up" disabled=${importing.trim() === ''} onClick=${doImport}>导入并读取<//>
              <span class="dim">会替换当前这一局；版本不符的存档会被拒绝。</span>
            </div>
          </div>
        </div>
      </section>
      ${error && html`<p class="verdict is-bad"><${Mark} tone="bad">出错了<//><span>${error}</span></p>`}
    <//>`;
  }
}

// —— 帮助 ——

function Help() {
  const groups = [...new Set(CLI_COMMANDS.map((c) => c.group))];
  const guide = () => {
    guideStart();
    closeModal();
  };
  return html`<${Shell} title="帮助" kicker="操作、规则与命令" size="lg" foot=${html`<${Button} onClick=${closeModal}>关闭<//>`}>
    <p class="help-guide">
      <span><b>不知道从哪下手？</b>打开新手引导：它会一步步告诉你现在该点哪里、为什么，也可以替你做其中一步。</span>
      <${Button} kind="solid" icon="guide" onClick=${guide}>${S.guide.on ? '从头再看一遍引导' : '打开引导'}<//>
    </p>
    <div class="brief-cols">
      <section>
        <h3>操作</h3>
        <ul>
          <li><b>空格</b> 暂停或继续；<b>N</b> 暂停并跳到下一个事件；<b>Esc</b> 关闭对话框或取消选择。</li>
          <li>场景可以用滚轮缩放、按住拖动；点设备、链路、机柜、业务查看详情。切换视图时选择保持不变。</li>
          <li>网络视图里，深色车道的宽度是链路容量，色带的粗细是实际速率。虚线是草案，斜纹是已提交、正在施工。</li>
          <li>底部面板在没有草案和队列时是收起的，加入第一条草案后自动展开；点标签或“展开 / 收起”可以自己控制。</li>
          <li><b>草案</b>不占用任何资源，可以随时改；<b>提交</b>后预留机位、端口和预算，作业按游戏时间执行。</li>
          <li><b>预演</b>把草案和已提交的队列放到世界副本上一路推演到结束，不动正式世界；世界或草案变了，预演会标为过期。</li>
          <li>尚未开始的作业可以取消并释放预留；已经开始的不能撤销，只能补救。</li>
          <li>切到别的标签页时游戏会自动暂停。</li>
        </ul>
      </section>
      <section>
        <h3>公开的模型规则</h3>
        <ul>
          <li>每条业务流只走一条路径。在等价的下一跳之间，由流标识、节点和固定种子散列决定，不会每帧换路。</li>
          <li>链路两个方向各自计量。拥塞时，经过瓶颈的流按需求比例一起缩放；没有业务优先级。</li>
          <li>在线业务实际速率不低于需求的 ${level.rules.okRatioPct}% 算达标，否则累计受影响时间，每项上限 ${fmtDuration(level.rules.impactLimitMs)}。</li>
          <li>一条连接要成立，需要端点就绪、策略允许、去程和回程路由都存在。拓扑连通不等于可达。</li>
          <li>同一时刻先结算已完成的传输和作业，再检查期限：恰好在期限完成算按期。</li>
          <li>不模拟逐包转发、队列、时延、抖动和丢包，也不会显示这类指标。</li>
        </ul>
      </section>
    </div>
    <section class="form-sec">
      <h3><span>CLI 命令</span><small>与界面读同一份世界状态，变更走同一个命令入口；Tab 补全</small></h3>
      ${groups.map((g) => html`<table key=${g} class="d-table cli-help">
        <thead><tr><th colspan="2">${g}</th></tr></thead>
        <tbody>
          ${CLI_COMMANDS.filter((c) => c.group === g).map((c) => html`<tr key=${c.usage}><td class="mono">${c.usage}</td><td>${c.desc}</td></tr>`)}
        </tbody>
      </table>`)}
    </section>
  <//>`;
}

// —— 入口 ——

export function ModalHost() {
  const m = S.modal;
  if (!m) return null;
  switch (m.type) {
    case 'brief': return html`<${Brief} modal=${m} />`;
    case 'place': return html`<${PlaceModal} modal=${m} />`;
    case 'netcfg': return html`<${NetcfgModal} modal=${m} />`;
    case 'link': return html`<${LinkModal} modal=${m} />`;
    case 'maint': return html`<${MaintModal} modal=${m} />`;
    case 'rate': return html`<${RateModal} key=${m.editId ?? 'new'} modal=${m} />`;
    case 'saves': return html`<${SavesModal} />`;
    case 'help': return html`<${Help} />`;
    case 'preview': return html`<${PreviewModal} />`;
    case 'review': return html`<${ReviewModal} />`;
    default: return null;
  }
}
