// 新手引导的步骤逻辑（src/ui/guide-steps.js）。
//
// 引导每次都从世界状态推出“现在该做什么”。这里用一个和界面同构的小会话（草案 + 预演 + 提交 + 走时钟）
// 直接驱动内核，检查两件事：照着引导的建议做，真的能通关；玩家不照着做，引导也说得出当前该做什么。
// 通关时的数值期望来自设计文档第 8 节的参考方案（全放 C、维护期间备份限到 10G）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  guideState, guideGuards, guidePause, suggestedCommands, ruleText, SUGGEST, GUIDE_STEP_IDS,
} from '../src/ui/guide-steps.js';
import { insertDraft } from '../src/ui/plan.js';
import {
  level, newGame, T, must, deliver, maintain, backupRate, place, validate, networkConfig,
  STANDARD_POLICIES, ALL_B, ALL_C,
} from './helpers.js';

/** 一局游戏加上界面那一层状态：草案、上一次预演、已看过和已跳过的步骤。 */
function session(game = newGame()) {
  const s = {
    game,
    draft: [],
    seq: 0,
    previewed: null,
    seen: {},
    skipped: {},
    fired: {},
    stoppedBy: null,
    running: false,

    commands: () => s.draft.map((d) => d.cmd),
    key: () => JSON.stringify(s.commands()),

    ctx() {
      const snap = game.getSnapshot();
      const p = game.preview({ commands: s.commands() });
      return {
        level,
        snap,
        world: s.draft.length ? p.afterCommands : snap,
        draft: s.commands(),
        results: p.commands.map((c) => c.result),
        predicted: p.final,
        preview: s.previewed
          ? { fresh: s.previewed.version === snap.version && s.previewed.key === s.key(), maintenance: s.previewed.maintenance }
          : null,
        seen: s.seen,
        skipped: s.skipped,
        hasCheckpoint: game.timeMs >= level.checkpoints[0].atMs,
        running: s.running,
      };
    },

    guide: () => guideState(s.ctx()),

    put(...cmds) {
      for (const cmd of cmds) s.draft = insertDraft(s.draft, cmd, ++s.seq).list;
    },

    preview() {
      const { final } = game.preview({ commands: s.commands() });
      const deviceId = level.objectives.maintenance.deviceId;
      s.previewed = {
        version: game.getSnapshot().version,
        key: s.key(),
        maintenance: Object.values(final.jobs).some((j) => j.kind === 'maintenance' && j.data.deviceId === deviceId && j.state !== 'cancelled'),
      };
    },

    commit() {
      s.draft = s.draft.filter((d) => !game.dispatch(d.cmd).ok);
      s.previewed = null;
    },

    /** 让时钟走，直到引导替玩家停表（拦截点、出状况、轮到下一件要动手的事）或结算。 */
    run() {
      s.running = true;
      try {
        s.advance();
      } finally {
        s.running = false;
      }
    },

    advance() {
      let key = s.guide().key;
      s.stoppedBy = null;
      while (!game.settled) {
        const next = game.getSnapshot().nextEventMs ?? level.durationMs;
        const guard = guideGuards(level, game.state)
          .filter((g) => !s.fired[g.id] && next >= g.atMs)
          .sort((a, b) => a.atMs - b.atMs)[0];
        if (guard) {
          game.advanceTo(Math.max(game.timeMs, guard.atMs));
          s.fired[guard.id] = true;
          s.stoppedBy = guard;
          return;
        }
        const seen = game.state.log.length;
        game.advanceTo(next);
        const g = s.guide();
        const pause = game.settled ? null : guidePause(key, g, game.state.log.slice(seen));
        key = g.key;
        if (pause) {
          s.stoppedBy = pause;
          return;
        }
      }
    },

    /** “替我做这一步”。 */
    act(auto) {
      if (auto.kind === 'draft') s.put(...auto.commands);
      else if (auto.kind === 'preview') s.preview();
      else if (auto.kind === 'commit') s.commit();
      else if (auto.kind === 'run') s.run();
      else throw new Error(`不认识的动作 ${auto.kind}`);
    },
  };
  return s;
}

/** 一路照着引导做，返回走过的每一步。 */
function follow(s, limit = 60) {
  const visited = [];
  for (let i = 0; i < limit; i++) {
    const g = s.guide();
    visited.push(g.key);
    if (g.step.id === 'finish') return visited;
    if (g.step.ack) {
      s.seen[g.step.id] = true;
    } else {
      assert.ok(g.item.auto, `“${g.step.title} / ${g.item.label}”应当有可以代做的建议`);
      s.act(g.item.auto);
    }
  }
  assert.fail(`引导没有走到结算：${visited.join(' → ')}`);
  return visited;
}

const statusOf = (snap) => Object.fromEntries(Object.entries(snap.objectives).map(([k, v]) => [k, v.status]));

test('新开一局：先讲目标和现场，点过“知道了”才进入规划', () => {
  const s = session();
  let g = s.guide();
  assert.deepEqual(g.steps.map((x) => x.id), GUIDE_STEP_IDS);
  assert.equal(g.total, 8);
  assert.equal(g.index, 0);
  assert.equal(g.step.id, 'goals');
  assert.equal(g.item, null);
  assert.equal(g.target, 'goals');
  assert.equal(g.step.ack, '知道了');
  // 说明里的时间都取自关卡定义
  for (const text of ['T15:00', 'T20:00–T30:00', 'T50:00', '5 秒', 'Spine-1']) assert.ok(g.step.body.includes(text), text);
  assert.equal(g.warning, null);

  s.seen.goals = true;
  g = s.guide();
  assert.equal(g.step.id, 'look');
  assert.equal(g.target, 'views');

  s.seen.look = true;
  g = s.guide();
  assert.equal(g.key, 'plan:place');
  assert.equal(g.index, 2);
  assert.equal(g.target, 'act-place');
  assert.ok(g.item.hint.includes('全放 C'));
  assert.deepEqual(g.step.items.map((it) => [it.id, it.done]), [['place', false], ['netcfg', false], ['validate', false]]);
});

test('玩家直接动手：说明步骤自动算看过', () => {
  const s = session();
  s.put({ type: 'RunValidation', workloadId: 'wl-new' });
  const g = s.guide();
  assert.equal(g.key, 'plan:place');
  // 验证已经在草案里：清单上先打了勾
  assert.deepEqual(g.step.items.map((it) => it.done), [false, false, true]);
});

test('照着引导的建议从头做到尾：按设计文档的参考方案通关', () => {
  const s = session();
  const visited = follow(s);
  assert.deepEqual(visited, [
    'goals:', 'look:',
    'plan:place', 'plan:netcfg', 'plan:validate',
    'commit:preview', 'commit:commit',
    'run:run',
    'maint:schedule', 'maint:check', 'maint:fix', 'maint:check',
    'go:commit', 'go:run',
    'finish:',
  ]);

  const snap = s.game.getSnapshot();
  assert.equal(snap.settled.passed, true);
  assert.deepEqual(statusOf(snap), {
    delivery: 'met', access: 'met', maintenance: 'met', impact: 'met', backup: 'met', budget: 'met',
  });
  // 设计文档 8.4：T0 提交，安装 4 + 启动 2 + 配置 2 + 验证 1 分钟 → T09:00 交付
  assert.equal(snap.objectives.delivery.atMs, T(9));
  // 设计文档 8.2：前 20 分钟 40G，维护 10 分钟 10G，之后 40G → T47:30 传完
  assert.equal(snap.objectives.backup.doneAtMs, T(47.5));
  // 四台服务器各 15 点，没有别的支出
  assert.equal(snap.budget.spent, 60);
  assert.deepEqual(Object.values(snap.objectives.impact.workloads).map((r) => r.ms), [0, 0]);
  assert.deepEqual(snap.settled.perf.placement, { 'rack-n': 0, 'rack-a': 0, 'rack-b': 0, 'rack-c': 4 });

  const g = s.guide();
  assert.equal(g.step.title, '通关了');
  assert.equal(g.step.ack, '结束引导');
  assert.equal(g.target, 'review');
  assert.equal(g.warning, null);
});

test('引导停表的时机：交付之后停在安排维护之前', () => {
  const s = session();
  s.seen = { goals: true, look: true };
  for (const key of ['plan:place', 'plan:netcfg', 'plan:validate', 'commit:preview', 'commit:commit']) {
    const g = s.guide();
    assert.equal(g.key, key);
    s.act(g.item.auto);
  }
  let g = s.guide();
  assert.equal(g.key, 'run:run');
  assert.ok(g.item.hint.includes('预计 T09:00 交付'), g.item.hint);
  assert.equal(s.game.timeMs, 0);

  s.act(g.item.auto);
  assert.equal(s.game.timeMs, T(9)); // 交付的那一刻
  assert.deepEqual(s.stoppedBy, { reason: 'step', text: '时钟已暂停。下一步：安排 Spine-1 维护 · 安排维护' });
  g = s.guide();
  assert.equal(g.key, 'maint:schedule');
  assert.ok(g.item.hint.startsWith('新客户已经交付。'));
});

test('建议的命令：全放 C、自动网段加两条规则、按窗口维护、维护期间限速', () => {
  const s = session();
  const snap = s.game.getSnapshot();
  const first = suggestedCommands(level, snap);
  assert.deepEqual(first.place, [{
    type: 'PlaceServers',
    placements: [1, 2, 3, 4].map((n) => ({ serverId: `srv-n${n}`, rackId: 'rack-c' })),
  }]);
  assert.deepEqual(first.netcfg, []); // 还没有服务器落位，无从配置网段
  assert.deepEqual(first.schedule, [{ type: 'ScheduleMaintenance', deviceId: 'spine-1', startAtMs: T(20) }]);
  assert.deepEqual(first.throttle, [
    { type: 'SetBackupRate', jobId: 'backup-01', gbps: 10, executeAtMs: T(20) },
    { type: 'SetBackupRate', jobId: 'backup-01', gbps: 40, executeAtMs: T(30) },
  ]);

  // 放置进了草案之后，网段配在服务器将要落位的 Leaf 上
  s.put(...first.place);
  const ctx = s.ctx();
  const next = suggestedCommands(level, ctx.snap, ctx.world);
  assert.deepEqual(next.netcfg, [{
    type: 'ApplyNetworkConfig',
    zoneId: 'cust-new',
    subnets: [{ leafId: 'leaf-c', cidr: '10.30.0.0/26', advertise: true }],
    policies: STANDARD_POLICIES,
  }]);
  assert.deepEqual(SUGGEST.policies, STANDARD_POLICIES);
  assert.equal(ruleText(snap, SUGGEST.policies[0]), '新客户网络 → 存储网络 · 共享存储写入服务 · 允许');
  assert.equal(ruleText(snap, SUGGEST.policies[1]), '管理网络 → 新客户网络 · 运维服务 · 允许');

  // 维护已经开始：限速立即生效，结束时恢复；窗口过了就没有可建议的
  const mid = newGame();
  mid.advanceTo(T(22));
  assert.deepEqual(suggestedCommands(level, mid.getSnapshot()).throttle, [
    { type: 'SetBackupRate', jobId: 'backup-01', gbps: 10 },
    { type: 'SetBackupRate', jobId: 'backup-01', gbps: 40, executeAtMs: T(30) },
  ]);
  mid.advanceTo(T(30));
  assert.deepEqual(suggestedCommands(level, mid.getSnapshot()).throttle, []);
});

test('玩家不按顺序来：一上来把所有事情都提交了，引导直接等结算', () => {
  const s = session();
  deliver(s.game, ALL_C);
  maintain(s.game);
  backupRate(s.game, 10, T(20));
  backupRate(s.game, 40, T(30));

  // 规划、提交、维护都已经办妥，只差让时钟走到交付
  let g = s.guide();
  assert.equal(g.key, 'run:run');
  assert.equal(g.willPass, true);
  assert.deepEqual(g.steps.filter((x) => x.done).map((x) => x.id), ['goals', 'look', 'plan', 'commit', 'maint']);
  assert.ok(!g.item.hint.includes('替你停下时钟'), g.item.hint); // 维护已经安排好，交付后不需要停表

  // 交付之后下一步还是“让时钟走”，中途不停，一直到结算
  s.run();
  assert.equal(s.stoppedBy, null);
  g = s.guide();
  assert.equal(g.key, 'finish:');
  assert.equal(s.game.getSnapshot().settled.passed, true);
});

test('先走时钟到交付再回头看：run 步骤完成后才轮到维护', () => {
  const s = session();
  deliver(s.game, ALL_C);
  assert.equal(s.guide().key, 'run:run');
  s.game.advanceTo(T(9));
  assert.equal(s.guide().key, 'maint:schedule');
});

test('访问规则漏了一条：还在草案阶段就指出交付验证会卡在哪一项', () => {
  const s = session();
  s.seen = { goals: true, look: true };
  s.put(...suggestedCommands(level, s.game.getSnapshot()).place);
  const ctx = s.ctx();
  const [cfg] = suggestedCommands(level, ctx.snap, ctx.world).netcfg;
  // 只放行了写存储，没有放行运维访问
  s.put({ ...cfg, policies: [STANDARD_POLICIES[0]] });

  // 还没有安排验证，规划时的访问检查已经看得出来
  let g = s.guide();
  assert.equal(g.key, 'plan:netcfg');
  assert.ok(g.item.hint.includes('按现在的草案，交付验证会卡在“允许：管理网络 → 新客户指定运维服务”'), g.item.hint);
  assert.deepEqual(g.step.items.map((it) => it.done), [true, false, false]);

  // 排上验证之后，说法改由内核推演出的验证结果给出，指的是同一项
  s.put({ type: 'RunValidation', workloadId: 'wl-new' });
  g = s.guide();
  assert.equal(g.key, 'plan:netcfg');
  assert.ok(g.item.hint.includes('按现在的草案，交付验证会卡在'), g.item.hint);
  assert.ok(g.item.hint.includes('“允许：管理网络 → 新客户指定运维服务”'), g.item.hint);
  assert.ok(g.item.hint.includes('② 管理网络 → 新客户网络 · 运维服务 · 允许'), g.item.hint);
  assert.deepEqual(g.step.items.map((it) => it.done), [true, false, true]);

  // 把规则补全
  s.put(cfg);
  g = s.guide();
  assert.equal(g.key, 'commit:preview');
});

test('网段没有向 Fabric 宣告、多放行了不该放行的访问：草案阶段逐项指出', () => {
  const s = session();
  s.put(...suggestedCommands(level, s.game.getSnapshot()).place);
  const ctx = s.ctx();
  const [cfg] = suggestedCommands(level, ctx.snap, ctx.world).netcfg;

  s.put({ ...cfg, subnets: cfg.subnets.map((x) => ({ ...x, advertise: false })) });
  let g = s.guide();
  assert.equal(g.key, 'plan:netcfg');
  assert.ok(g.item.hint.includes('“去程与回程路由”'), g.item.hint);
  assert.ok(g.item.hint.includes('网段要向 Fabric 宣告'), g.item.hint);

  // 新客户网络对谁都放行：两项“应当禁止”的隔离不成立
  s.put({ ...cfg, policies: [{ src: 'cust-new', dst: 'any', service: 'any', action: 'allow' }, ...cfg.policies] });
  g = s.guide();
  assert.equal(g.key, 'plan:netcfg');
  const denied = level.objectives.access.filter((a) => a.kind === 'deny');
  assert.ok(denied.length > 0);
  for (const rel of denied) assert.ok(g.item.hint.includes(`“禁止：${rel.label}”`), g.item.hint);

  // 引导自己的建议不会被它自己挑出毛病
  s.put(cfg);
  assert.equal(s.guide().key, 'plan:validate');
});

test('来不及了：该排的都排上了，算下来还是赶不上交付期限，照实提醒', () => {
  const s = session();
  s.game.advanceTo(T(7)); // 最晚 T06:00 就得提交
  s.put(...suggestedCommands(level, s.game.getSnapshot()).place);
  let ctx = s.ctx();
  s.put(...suggestedCommands(level, ctx.snap, ctx.world).netcfg);
  assert.equal(s.guide().warning, null); // 计划还没排完，谈不上“来不及”
  s.put(...suggestedCommands(level, ctx.snap, ctx.world).validate);

  let g = s.guide();
  assert.equal(g.key, 'commit:preview');
  assert.equal(g.warning.kind, 'late');
  // T07:00 + 安装 4 + 启动 2 + 配置 2 + 验证 1 = T16:00
  assert.ok(g.warning.text.includes('要到 T16:00 才能交付，赶不上 T15:00 的期限'), g.warning.text);

  s.preview();
  s.commit();
  g = s.guide();
  assert.equal(g.key, 'run:run');
  assert.equal(g.warning.kind, 'late');

  s.run(); // 期限一过，条件失败，引导停表
  assert.equal(s.game.timeMs, T(15));
  assert.equal(s.stoppedBy.reason, 'trouble');
  g = s.guide();
  assert.equal(g.warning.kind, 'lost');
  assert.deepEqual(g.warning.lost, ['delivery']);
});

test('按时的计划不提醒“来不及”', () => {
  const s = session();
  s.put(...suggestedCommands(level, s.game.getSnapshot()).place);
  const ctx = s.ctx();
  const suggest = suggestedCommands(level, ctx.snap, ctx.world);
  s.put(...suggest.netcfg, ...suggest.validate);
  const g = s.guide();
  assert.equal(g.key, 'commit:preview');
  assert.equal(g.warning, null);
});

test('错误的配置已经提交并验证失败：引导退回规划，改正并重新验证后继续', () => {
  const s = session();
  place(s.game, ALL_C);
  must(s.game.dispatch(networkConfig(s.game, { advertise: false }))); // 网段没有宣告：存储的回包无路可走
  validate(s.game);
  assert.equal(s.guide().key, 'plan:netcfg'); // 提交之前就看得出来

  s.run(); // 验证在 T09:00 失败，引导停表
  assert.equal(s.game.timeMs, T(9));
  assert.equal(s.stoppedBy.reason, 'trouble');
  assert.equal(s.game.getSnapshot().validations[0].passed, false);

  let g = s.guide();
  assert.equal(g.key, 'plan:netcfg');
  assert.ok(g.item.hint.startsWith('上一次交付验证没有通过'), g.item.hint);
  assert.ok(g.item.hint.includes('底部“验证”标签'), g.item.hint);
  assert.deepEqual(g.step.items.map((it) => it.done), [true, false, false]);

  s.act(g.item.auto); // 建议的配置：重新分配网段并宣告，加上两条规则
  g = s.guide();
  assert.equal(g.key, 'plan:validate');
  assert.ok(g.item.hint.includes('再点一次“交付验证”'), g.item.hint);
  s.act(g.item.auto);

  assert.equal(s.guide().key, 'commit:preview');
  s.preview();
  assert.equal(s.guide().key, 'commit:commit');
  s.commit();
  assert.equal(s.guide().key, 'run:run');
  s.run();
  // 配置 2 分钟 + 验证 1 分钟：T12:00 交付，仍在期限内
  assert.equal(s.game.getSnapshot().objectives.delivery.atMs, T(12));
  assert.equal(s.guide().key, 'maint:schedule');
});

test('只安排维护不调整备份：预演之后提示让备份让路，并引用内核给出的原因', () => {
  const s = session();
  deliver(s.game, ALL_C);
  s.game.advanceTo(T(9));
  s.put(...suggestedCommands(level, s.game.getSnapshot()).schedule);

  let g = s.guide();
  assert.equal(g.key, 'maint:check');
  assert.ok(g.item.hint.includes('Spine-1 停掉的 10 分钟里会发生什么'), g.item.hint);
  assert.equal(g.willPass, false);

  s.preview();
  g = s.guide();
  assert.equal(g.key, 'maint:fix');
  assert.equal(g.target, 'act-rate');
  // 设计文档 8.2：B 仅剩的一条上联要承载 60G + 25G + 40G = 125G
  assert.ok(g.item.hint.includes('瓶颈 Spine-2 → Leaf-B（l-b-s2）：需求 125G / 容量 100G'), g.item.hint);
  assert.ok(g.item.hint.includes('累计受影响 10 分钟，超过 5 秒的上限'), g.item.hint);
  assert.ok(g.item.hint.includes('T20:00 降到 10G，T30:00 恢复 40G'), g.item.hint);

  s.act(g.item.auto);
  g = s.guide();
  assert.equal(g.key, 'maint:check'); // 草案变了，上一次预演已经过期
  assert.equal(g.willPass, true);
  assert.ok(g.item.hint.includes('再预演一次'), g.item.hint);
  s.preview();
  g = s.guide();
  assert.equal(g.key, 'go:commit');
  assert.ok(g.item.hint.includes('提交 3 项'), g.item.hint);
});

test('手动一条一条加限速：加完第一条接着提示第二条，全部改好才回去预演确认', () => {
  const s = session();
  deliver(s.game, ALL_C);
  s.game.advanceTo(T(9));
  const suggest = suggestedCommands(level, s.game.getSnapshot());
  s.put(...suggest.schedule);
  s.preview();

  let g = s.guide();
  assert.equal(g.key, 'maint:fix');
  assert.equal(g.item.modal, 'rate');
  assert.deepEqual(g.item.auto.commands, suggest.throttle);

  // 只加了“T20:00 降到 10G”：在线业务不再受影响，但备份一直不恢复就传不完
  s.put(suggest.throttle[0]);
  g = s.guide();
  assert.equal(g.key, 'maint:fix');
  assert.deepEqual(g.step.items.map((it) => it.done), [true, true, false]);
  assert.equal(g.target, 'act-rate');
  assert.equal(g.item.modal, 'rate');
  assert.ok(g.item.hint.includes('限速还差一半'), g.item.hint);
  assert.ok(g.item.hint.includes('T30:00（维护结束）恢复 40G'), g.item.hint);
  assert.deepEqual(g.item.auto.commands, [suggest.throttle[1]]);

  s.put(suggest.throttle[1]);
  g = s.guide();
  assert.equal(g.key, 'maint:check');
  assert.equal(g.willPass, true);
  assert.ok(g.item.hint.includes('再预演一次'), g.item.hint);
  s.preview();
  assert.equal(s.guide().key, 'go:commit');

  s.commit();
  s.run();
  const snap = s.game.getSnapshot();
  assert.equal(snap.settled.passed, true);
  assert.equal(snap.objectives.backup.doneAtMs, T(47.5));
});

test('没预演过就自己把限速加全了：仍然建议提交前预演一次', () => {
  const s = session();
  deliver(s.game, ALL_C);
  s.game.advanceTo(T(9));
  const suggest = suggestedCommands(level, s.game.getSnapshot());
  s.put(...suggest.schedule, ...suggest.throttle);
  const g = s.guide();
  assert.equal(g.key, 'maint:check');
  assert.equal(g.willPass, true);
});

test('备份压得太低又恢复得太晚：没有现成的建议，只说明原因', () => {
  const s = session();
  deliver(s.game, ALL_C);
  s.game.advanceTo(T(9));
  const suggest = suggestedCommands(level, s.game.getSnapshot());
  const backupId = level.objectives.backup.jobId;
  s.put(
    ...suggest.schedule,
    { type: 'SetBackupRate', jobId: backupId, gbps: 0, executeAtMs: T(12) },
    suggest.throttle[1],
  );
  s.preview();
  const g = s.guide();
  assert.equal(g.key, 'maint:fix');
  assert.equal(g.item.auto, null);
  assert.ok(g.item.hint.includes('限速压得太低，或者恢复得太晚'), g.item.hint);
});

test('已经提交了会出问题的维护：草案空着也照样提示修正', () => {
  const s = session();
  deliver(s.game, ALL_C);
  s.game.advanceTo(T(9));
  maintain(s.game);
  let g = s.guide();
  assert.equal(g.key, 'maint:fix');
  assert.deepEqual(g.step.items.map((it) => it.done), [true, true, false]);

  // 维护已经提交，没什么“提交前先看看”可言：改到每一项都能达成为止，再预演确认
  const [down, restore] = g.item.auto.commands;
  s.put(down);
  g = s.guide();
  assert.equal(g.key, 'maint:fix');
  assert.deepEqual(g.item.auto.commands, [restore]);
  s.put(restore);
  assert.equal(s.guide().key, 'maint:check');
  s.commit();
  assert.equal(s.guide().key, 'go:run');
});

test('新服务器全放 B：维护期间不需要额外调整，引导不要求修正', () => {
  const s = session();
  deliver(s.game, ALL_B);
  s.game.advanceTo(T(9));
  s.put(...suggestedCommands(level, s.game.getSnapshot()).schedule);
  assert.equal(s.guide().key, 'maint:check');
  s.preview();
  const g = s.guide();
  assert.equal(g.key, 'go:commit');
  assert.equal(g.willPass, true);
  s.commit();
  s.run();
  assert.equal(s.game.getSnapshot().settled.passed, true);
});

test('错过维护窗口：提醒这一局过不了关，步骤照常走到结算', () => {
  const s = session();
  deliver(s.game, ALL_C);
  s.game.advanceTo(T(20));
  let g = s.guide();
  assert.equal(g.warning.kind, 'lost');
  assert.deepEqual(g.warning.lost, ['maintenance']);
  assert.ok(g.warning.text.includes('“Spine-1 维护”已经没法达成'), g.warning.text);
  assert.equal(g.key, 'go:run'); // 已经无法挽回的条件不再要求修正

  s.run();
  g = s.guide();
  assert.equal(g.key, 'finish:');
  assert.equal(g.step.title, '这一局没过');
  assert.ok(g.step.body.includes('回到维护前检查点'), g.step.body);
  assert.equal(g.warning, null);
});

test('没有检查点时的未通关说法：只建议整关重试', () => {
  const s = session();
  s.game.advanceTo(T(50));
  const g = guideState({ ...s.ctx(), hasCheckpoint: false });
  assert.equal(g.step.title, '这一局没过');
  assert.ok(!g.step.body.includes('检查点'), g.step.body);
  assert.ok(g.step.body.includes('整关重试'), g.step.body);
});

test('时钟拦截点：交付的最晚提交时刻前一分钟、维护窗口前一分钟', () => {
  const game = newGame();
  // 4 台 × 1 分钟安装 + 启动 2 + 配置 2 + 验证 1 = 9 分钟；期限 T15:00 → 最晚 T06:00 提交
  assert.deepEqual(guideGuards(level, game.state).map((g) => [g.id, g.atMs]), [['delivery', T(5)], ['maintenance', T(19)]]);
  const [delivery, maintenance] = guideGuards(level, game.state);
  assert.ok(delivery.text.includes('一共要 9 分钟，最晚 T06:00 就得提交'), delivery.text);
  assert.ok(maintenance.text.includes('T20:00 的维护窗口马上就到'), maintenance.text);

  // 开始动工之后不再拦交付；安排了维护之后不再拦维护
  place(game, ALL_C);
  assert.deepEqual(guideGuards(level, game.state).map((g) => g.id), ['maintenance']);
  maintain(game);
  assert.deepEqual(guideGuards(level, game.state), []);

  // 什么都不做时，时钟会先后停在这两个时刻
  const s = session();
  s.run();
  assert.equal(s.game.timeMs, T(5));
  assert.equal(s.stoppedBy.id, 'delivery');
  s.run();
  assert.equal(s.game.timeMs, T(15)); // 交付期限一过就算出状况
  assert.equal(s.stoppedBy.reason, 'trouble');
  assert.equal(s.guide().warning.kind, 'lost');
  s.run();
  assert.equal(s.game.timeMs, T(19));
  assert.equal(s.stoppedBy.id, 'maintenance');
});

test('草案里会被拒绝的命令不算完成，并给出提醒', () => {
  const s = session();
  s.seen = { goals: true, look: true };
  // 机柜 A 的接入口已经全部占用
  s.put({ type: 'PlaceServers', placements: [{ serverId: 'srv-n1', rackId: 'rack-a' }] });
  const g = s.guide();
  assert.equal(g.key, 'plan:place');
  assert.equal(g.warning.kind, 'rejected');
  assert.ok(g.warning.text.startsWith('草案里的“放置 1 台服务器”会被拒绝：'), g.warning.text);
});

test('跳过一步：后面的步骤照常推导', () => {
  const s = session();
  s.seen = { goals: true, look: true };
  s.skipped = { plan: true, commit: true, run: true };
  let g = s.guide();
  assert.equal(g.key, 'maint:schedule');
  assert.deepEqual(g.steps.filter((x) => x.skipped).map((x) => x.id), ['plan', 'commit', 'run']);
  assert.ok(!g.item.hint.startsWith('新客户已经交付'), g.item.hint);

  s.skipped.maint = true;
  g = s.guide();
  assert.equal(g.key, 'go:run');
});

test('引导不修改传入的任何东西', () => {
  const s = session();
  s.put(...suggestedCommands(level, s.game.getSnapshot()).place);
  const ctx = s.ctx();
  const before = JSON.stringify({ draft: ctx.draft, results: ctx.results, seen: ctx.seen, skipped: ctx.skipped });
  // 快照是深度冻结的：任何误改都会抛错
  guideState(ctx);
  guideGuards(level, ctx.snap);
  suggestedCommands(level, ctx.snap, ctx.world);
  assert.equal(JSON.stringify({ draft: ctx.draft, results: ctx.results, seen: ctx.seen, skipped: ctx.skipped }), before);
});

test('时钟已经在走：不再指着时钟按钮，也不提供代做，步骤不变', () => {
  const s = session();
  deliver(s.game, ALL_C);
  const paused = s.guide();
  assert.equal(paused.key, 'run:run');
  assert.equal(paused.target, 'clock');
  assert.deepEqual(paused.item.auto, { kind: 'run' });
  assert.ok(paused.item.hint.startsWith('点顶栏的 2× 或 4×'), paused.item.hint);

  s.running = true;
  const running = s.guide();
  assert.equal(running.key, paused.key);
  assert.equal(running.target, null);
  assert.equal(running.item.auto, null);
  assert.equal(running.item.clock, true);
  assert.ok(running.item.hint.startsWith('时钟在走了'), running.item.hint);
  assert.ok(running.item.hint.includes('预计 T09:00 交付'), running.item.hint);

  // 最后一段同理
  s.running = false;
  s.game.advanceTo(T(9));
  maintain(s.game);
  for (const cmd of suggestedCommands(level, s.game.getSnapshot()).throttle) must(s.game.dispatch(cmd));
  assert.equal(s.guide().key, 'go:run');
  assert.equal(s.guide().target, 'clock');
  s.running = true;
  const last = s.guide();
  assert.equal(last.key, 'go:run');
  assert.equal(last.target, null);
  assert.ok(last.item.hint.startsWith('时钟在走了，到 T50:00 结算'), last.item.hint);
});

test('停表规则：出状况必停；换到需要动手的一步才停；下一步是走时钟就不停', () => {
  const step = (id, item) => ({ key: `${id}:${item?.id ?? ''}`, step: { id, title: '标题' }, item: item ?? null });
  const todo = step('maint', { id: 'schedule', label: '安排维护', auto: { kind: 'draft' } });
  const go = step('go', { id: 'run', label: '运行到结算', clock: true });

  assert.equal(guidePause('run:run', step('run', { id: 'run', clock: true })), null); // 没有变化
  assert.equal(guidePause(null, todo), null); // 第一次看到，不算“换了一步”
  assert.deepEqual(guidePause('run:run', todo), { reason: 'step', text: '时钟已暂停。下一步：标题 · 安排维护' });
  assert.equal(guidePause('run:run', go), null);
  assert.equal(guidePause('go:run', step('finish')), null); // 结算自己会停
  assert.equal(guidePause('go:run', go, [{ kind: 'job', tone: 'good' }, { kind: 'obj', tone: 'warn' }]), null);
  assert.equal(guidePause('go:run', go, [{ kind: 'impact', tone: 'bad' }]).reason, 'trouble');
  assert.equal(guidePause('go:run', go, [{ kind: 'cmd', tone: 'bad' }]), null); // 玩家自己的命令被拒，不算状况
});
