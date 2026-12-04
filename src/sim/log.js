// 事件记录。每条记录带游戏时间和稳定序号，复盘时可以按发生顺序还原。

/**
 * @param {object} state
 * @param {'cmd'|'job'|'net'|'obj'|'impact'|'verify'} kind 类别
 * @param {'info'|'good'|'warn'|'bad'} tone 语气：一般 / 好消息 / 需要注意 / 出问题
 * @param {string} msg
 * @param {string|null} [ref] 相关对象（设备、链路、作业或业务的 ID）
 */
export function logEvent(state, kind, tone, msg, ref = null) {
  state.log.push({ t: state.timeMs, seq: ++state.seq, kind, tone, msg, ref });
}

/** 设备状态的中文名（设计文档 10.6）。 */
export const DEVICE_STATE_NAME = {
  stock: '待领用',
  reserved: '已预留',
  installing: '安装中',
  booting: '启动中',
  ready: '就绪',
  running: '运行',
  maintenance: '维护',
  fault: '故障',
};

/** 链路状态的中文名（设计文档 10.6）。 */
export const LINK_STATE_NAME = {
  planned: '已规划',
  cabled: '已接线',
  configured: '已配置',
  forwarding: '可转发',
  drained: '退出承载',
};

/** 作业状态的中文名。 */
export const JOB_STATE_NAME = {
  waiting: '排队中',
  running: '进行中',
  done: '已完成',
  failed: '未通过',
  cancelled: '已取消',
};
