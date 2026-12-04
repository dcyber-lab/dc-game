// 作业：安装、启动、配置、验证、上联施工、维护（设计文档 6.5 / 10.6）。
//
// 规则：
//   · 物理施工（安装服务器、安装上联）串行占用唯一的现场施工队，按提交顺序排队；
//   · 启动、配置、验证不占施工队，前置作业完成后自动开始；
//   · 作业只在游戏时钟推进时消耗工期，完成的那一刻才改变世界状态；
//   · 尚未开始的作业可以取消并释放预留，已经开始的不能凭空撤销。

import { solveNetwork } from './solve.js';
import { logEvent, DEVICE_STATE_NAME } from './log.js';
import { fmtRate, fmtDuration } from './format.js';
import { parseCidr, parseIp, cidrContains, hostAt, formatIp } from './ip.js';
import { linksOf, portOf } from './model.js';

export function jobDuration(job) {
  return (job.phases ?? []).reduce((sum, p) => sum + p.ms, 0);
}

/** 新建一个排队中的作业。 */
export function addJob(state, def) {
  const id = `job-${++state.ids.job}`;
  const job = {
    id,
    kind: def.kind,
    title: def.title,
    state: 'waiting',
    seq: ++state.seq,
    createdAtMs: state.timeMs,
    startAtMs: def.startAtMs ?? null, // 约定的最早开始时间
    startedAtMs: null,
    finishedAtMs: null,
    phases: def.phases,
    phase: 0,
    phaseEndsAtMs: null,
    needsCrew: Boolean(def.needsCrew),
    cancellable: def.cancellable !== false,
    dependsOn: def.dependsOn ?? [],
    data: def.data ?? {},
    note: '',
    result: null,
  };
  state.jobs[id] = job;
  return job;
}

/** 关心某项业务的未完成作业（用于给后续作业建立依赖）。 */
export function pendingJobs(state, predicate) {
  return Object.values(state.jobs)
    .filter((j) => (j.state === 'waiting' || j.state === 'running') && predicate(j))
    .sort((a, b) => a.seq - b.seq)
    .map((j) => j.id);
}

// —— 交付验证 ——

/**
 * 新客户交付验证（设计文档 7.2）：节点状态、地址、允许与禁止的访问关系、服务吞吐。
 * 每一项都给出证据；失败时指出是哪项条件没有满足。
 */
export function runDeliveryValidation(state, level, workloadId) {
  const wl = state.workloads[workloadId];
  const servers = wl.sources.map((id) => state.devices[id]);
  const checks = [];

  const notRunning = servers.filter((d) => d.state !== 'running');
  checks.push({
    id: 'nodes',
    name: '节点状态',
    ok: notRunning.length === 0,
    text:
      notRunning.length === 0
        ? `${servers.length} 台服务器均已安装、启动并完成配置`
        : `${notRunning.length} 台未就绪：` +
          notRunning.map((d) => `${d.name}（${DEVICE_STATE_NAME[d.state]}）`).join('、'),
  });

  const badAddress = [];
  for (const dev of servers) {
    if (dev.state === 'stock') continue;
    const sn = Object.values(state.net.subnets).find(
      (s) => s.zoneId === wl.zoneId && s.leafId === dev.attach?.leafId,
    );
    if (!dev.ip) {
      badAddress.push(`${dev.name} 没有地址`);
    } else if (!sn || !cidrContains(parseCidr(sn.cidr), parseIp(dev.ip))) {
      badAddress.push(`${dev.name} 的地址 ${dev.ip} 不在所在 Leaf 的新客户网段内`);
    }
  }
  checks.push({
    id: 'address',
    name: '网络与地址',
    ok: badAddress.length === 0 && servers.every((d) => d.ip),
    text:
      badAddress.length === 0 && servers.every((d) => d.ip)
        ? '每台服务器的地址都位于所在 Leaf 的新客户网段内，网关有效'
        : badAddress.join('；') || '存在尚未配置地址的服务器',
  });

  // 假设业务已经上线，按当前网络状态求解一次：访问关系与吞吐都以它为准。
  const net = solveNetwork(state, level, { assumeActive: new Set([workloadId]) });
  for (const rel of net.access) {
    checks.push({
      id: rel.id,
      name: `${rel.kind === 'allow' ? '允许' : '禁止'}：${rel.label}`,
      ok: rel.ok,
      text: rel.summary,
    });
  }

  const agg = net.workloads[workloadId];
  checks.push({
    id: 'throughput',
    name: '服务吞吐',
    ok: agg.ok && agg.demandKbps > 0,
    text:
      `上线后可获得 ${fmtRate(agg.rateKbps)}，需求 ${fmtRate(agg.demandKbps)}` +
      (agg.ok ? '' : `。${agg.cause}`),
  });

  return { workloadId, passed: checks.every((c) => c.ok), checks };
}

// —— 网络配置落地 ——

/** 把一份分区配置写进世界：网段与网关、路由宣告、访问规则、服务器地址。 */
function applyZoneConfig(state, zoneId, spec) {
  // 网段：整体替换该分区由玩家管理的网段
  for (const sn of Object.values(state.net.subnets)) {
    if (sn.zoneId === zoneId && !sn.locked) delete state.net.subnets[sn.id];
  }
  for (const item of spec.subnets) {
    const cidr = parseCidr(item.cidr);
    const id = `sn-u${++state.ids.subnet}`;
    state.net.subnets[id] = {
      id,
      cidr: cidr.text,
      zoneId,
      leafId: item.leafId,
      gateway: formatIp(hostAt(cidr, 1)),
      advertise: item.advertise !== false,
      locked: false,
    };
  }

  // 访问规则：历史规则保留在前，玩家规则整体替换并排在其后
  state.net.policies = state.net.policies.filter((p) => p.locked);
  for (const rule of spec.policies) {
    state.net.policies.push({
      id: `p-u${++state.ids.rule}`,
      src: rule.src,
      dst: rule.dst,
      service: rule.service,
      action: rule.action,
      note: rule.note ?? '',
      locked: false,
    });
  }

  // 地址：给该分区内已就绪的服务器自动分配。已有且仍然有效的地址保持不变。
  const servers = Object.values(state.workloads)
    .filter((w) => w.zoneId === zoneId)
    .flatMap((w) => w.sources)
    .map((id) => state.devices[id])
    .filter((d) => d.state === 'ready' || d.state === 'running');
  const zoneSubnets = Object.values(state.net.subnets).filter((s) => s.zoneId === zoneId);
  const used = new Set();
  const pending = [];
  for (const dev of servers) {
    const sn = zoneSubnets.find((s) => s.leafId === dev.attach.leafId);
    if (sn && dev.ip && cidrContains(parseCidr(sn.cidr), parseIp(dev.ip)) && dev.ip !== sn.gateway) {
      used.add(dev.ip);
      dev.state = 'running';
    } else {
      dev.ip = null;
      pending.push({ dev, sn });
    }
  }
  for (const { dev, sn } of pending) {
    if (!sn) {
      dev.state = 'ready'; // 所在 Leaf 没有该分区的网段：保持未配置
      continue;
    }
    const cidr = parseCidr(sn.cidr);
    for (let i = 2; i < cidr.size - 1; i++) {
      const ip = formatIp(hostAt(cidr, i));
      if (!used.has(ip)) {
        dev.ip = ip;
        used.add(ip);
        break;
      }
    }
    dev.state = dev.ip ? 'running' : 'ready';
  }
  return servers.filter((d) => d.state === 'running').length;
}

// —— 各类作业在开始、阶段结束、完成、取消时对世界的影响 ——

const HANDLERS = {
  'install-servers': {
    start(state, level, job) {
      for (const id of job.data.servers) state.devices[id].state = 'installing';
      state.budget.reserved -= job.data.cost;
      state.budget.spent += job.data.cost;
    },
    done(state, level, job) {
      for (const id of job.data.servers) state.devices[id].state = 'booting';
    },
    cancel(state, level, job) {
      for (const id of job.data.servers) {
        const dev = state.devices[id];
        const leaf = state.devices[dev.attach.leafId];
        for (const portId of dev.attach.ports) portOf(leaf, portId).use = null;
        dev.state = 'stock';
        dev.rackId = null;
        dev.uPos = null;
        dev.attach = null;
      }
      state.budget.reserved -= job.data.cost;
    },
  },

  'boot-servers': {
    done(state, level, job) {
      for (const id of job.data.servers) state.devices[id].state = 'ready';
    },
  },

  'apply-config': {
    done(state, level, job) {
      const count = applyZoneConfig(state, job.data.zoneId, job.data.spec);
      job.note = `配置已生效，${count} 台服务器获得地址`;
    },
  },

  validate: {
    done(state, level, job, now) {
      const result = runDeliveryValidation(state, level, job.data.workloadId);
      job.result = result;
      state.validations.push({ t: now, jobId: job.id, ...result });
      const wl = state.workloads[result.workloadId];
      if (!result.passed) {
        job.state = 'failed';
        const failed = result.checks.filter((c) => !c.ok);
        job.note = `未通过 ${failed.length} 项：${failed[0].name}——${failed[0].text}`;
        logEvent(state, 'verify', 'bad', `${wl.name}交付验证未通过。${job.note}`, job.id);
        return;
      }
      job.note = '全部验证项通过';
      if (!wl.active) {
        wl.active = true;
        wl.activatedAtMs = now;
        const delivery = state.objectives.delivery;
        delivery.atMs = now;
        if (delivery.status === 'pending') delivery.status = 'met';
        if (state.objectives.access.status === 'pending') state.objectives.access.status = 'ontrack';
        const late = now > delivery.deadlineMs;
        logEvent(
          state, 'obj', late ? 'warn' : 'good',
          `${wl.name}通过验证并正式激活${late ? '，但已超过交付期限' : ''}`, wl.id,
        );
      } else {
        logEvent(state, 'verify', 'good', `${wl.name}复验通过`, job.id);
      }
    },
  },

  'install-link': {
    start(state, level, job) {
      state.budget.reserved -= job.data.cost;
      state.budget.spent += job.data.cost;
    },
    done(state, level, job) {
      state.links[job.data.linkId].state = 'cabled';
    },
    cancel(state, level, job) {
      const link = state.links[job.data.linkId];
      portOf(state.devices[link.a.dev], link.a.port).use = null;
      portOf(state.devices[link.b.dev], link.b.port).use = null;
      delete state.links[link.id];
      state.inventory.uplinkKits += 1;
      state.budget.reserved -= job.data.cost;
    },
  },

  'config-link': {
    phaseDone(state, level, job, index) {
      // 配置完成但尚未验证：还不能承载业务
      if (index === 0) state.links[job.data.linkId].state = 'configured';
    },
    done(state, level, job) {
      state.links[job.data.linkId].state = 'forwarding';
    },
  },

  maintenance: {
    canStart(state, level, job) {
      const dev = state.devices[job.data.deviceId];
      if (dev.state !== 'running') {
        return `${dev.name} 当前为“${DEVICE_STATE_NAME[dev.state]}”状态，无法进入维护`;
      }
      return null;
    },
    start(state, level, job, now) {
      const dev = state.devices[job.data.deviceId];
      dev.state = 'maintenance';
      job.data.drained = [];
      for (const link of linksOf(state, dev.id)) {
        if (link.state === 'forwarding') {
          link.state = 'drained';
          job.data.drained.push(link.id);
        }
      }
      const obj = state.objectives.maintenance;
      if (obj.deviceId === dev.id && obj.startedAtMs === null) obj.startedAtMs = now;
    },
    done(state, level, job, now) {
      const dev = state.devices[job.data.deviceId];
      dev.state = 'running';
      for (const id of job.data.drained) {
        if (state.links[id] && state.links[id].state === 'drained') state.links[id].state = 'forwarding';
      }
      const obj = state.objectives.maintenance;
      if (obj.deviceId === dev.id && obj.endedAtMs === null) {
        obj.endedAtMs = now;
        if (obj.status === 'pending' && obj.startedAtMs === obj.windowStartMs && now === obj.windowEndMs) {
          obj.status = 'met';
          obj.note = '按窗口完成并恢复承载';
        }
      }
    },
    fail(state, level, job) {
      const obj = state.objectives.maintenance;
      if (obj.deviceId === job.data.deviceId && !obj.note) obj.note = job.note;
    },
  },
};

function crewBusy(state) {
  return Object.values(state.jobs).some((j) => j.needsCrew && j.state === 'running');
}

function startJob(state, level, job, now) {
  const handler = HANDLERS[job.kind];
  const blocked = handler.canStart ? handler.canStart(state, level, job) : null;
  if (blocked) {
    job.state = 'failed';
    job.finishedAtMs = now;
    job.note = `无法开始：${blocked}`;
    handler.fail?.(state, level, job, now);
    logEvent(state, 'job', 'bad', `${job.title}${job.note}`, job.id);
    return;
  }
  job.state = 'running';
  job.startedAtMs = now;
  job.phase = 0;
  job.phaseEndsAtMs = now + job.phases[0].ms;
  handler.start?.(state, level, job, now);
  logEvent(state, 'job', 'info', `${job.title}开始，预计 ${fmtDuration(jobDuration(job))}`, job.id);
}

function finishPhase(state, level, job, now) {
  const handler = HANDLERS[job.kind];
  handler.phaseDone?.(state, level, job, job.phase, now);
  if (job.phase + 1 < job.phases.length) {
    job.phase += 1;
    job.phaseEndsAtMs = now + job.phases[job.phase].ms;
    logEvent(state, 'job', 'info', `${job.title}进入“${job.phases[job.phase].name}”阶段`, job.id);
    return;
  }
  job.state = 'done';
  job.finishedAtMs = now;
  job.phaseEndsAtMs = null;
  handler.done?.(state, level, job, now);
  if (job.state === 'done') {
    logEvent(state, 'job', 'good', `${job.title}完成${job.note ? `：${job.note}` : ''}`, job.id);
  }
}

function markCancelled(state, level, job, reason) {
  job.state = 'cancelled';
  job.finishedAtMs = state.timeMs;
  job.note = reason;
  HANDLERS[job.kind].cancel?.(state, level, job);
}

/**
 * 取消一个尚未开始的作业，并连带取消依赖它的作业。
 * @returns {string[]} 被取消的作业 ID
 */
export function cancelJob(state, level, jobId, reason) {
  const cancelled = [];
  const visit = (id, why) => {
    const job = state.jobs[id];
    if (!job || job.state !== 'waiting') return;
    markCancelled(state, level, job, why);
    cancelled.push(id);
    for (const other of Object.values(state.jobs)) {
      if (other.dependsOn.includes(id)) visit(other.id, `所依赖的“${job.title}”已取消`);
    }
  };
  visit(jobId, reason);
  return cancelled;
}

/**
 * 处理当前时刻到期的作业：先结算已完成工期的阶段，再启动具备条件的作业。
 * @returns {boolean} 是否有状态变化
 */
export function runJobs(state, level, now) {
  const jobs = Object.values(state.jobs)
    .filter((j) => j.kind !== 'backup')
    .sort((a, b) => a.seq - b.seq);
  let progressed = false;

  for (const job of jobs) {
    while (job.state === 'running' && job.phaseEndsAtMs <= now) {
      finishPhase(state, level, job, now);
      progressed = true;
    }
  }

  for (const job of jobs) {
    if (job.state !== 'waiting') continue;
    const dead = job.dependsOn.find((id) => {
      const dep = state.jobs[id];
      return !dep || dep.state === 'cancelled' || dep.state === 'failed';
    });
    if (dead) {
      markCancelled(state, level, job, `所依赖的作业 ${dead} 没有完成`);
      logEvent(state, 'job', 'warn', `${job.title}已取消：${job.note}`, job.id);
      progressed = true;
      continue;
    }
    if (job.startAtMs !== null && now < job.startAtMs) continue;
    if (!job.dependsOn.every((id) => state.jobs[id].state === 'done')) continue;
    if (job.needsCrew && crewBusy(state)) continue;
    startJob(state, level, job, now);
    progressed = true;
  }

  return progressed;
}

/** 下一个与作业有关的时刻（严格晚于 now），没有则返回 null。 */
export function nextJobTime(state, now) {
  let next = null;
  const consider = (t) => {
    if (t !== null && t > now && (next === null || t < next)) next = t;
  };
  for (const job of Object.values(state.jobs)) {
    if (job.kind === 'backup') continue;
    if (job.state === 'running') consider(job.phaseEndsAtMs);
    if (job.state === 'waiting') consider(job.startAtMs);
  }
  return next;
}
