// 本地存档（设计文档 11.3）：优先 IndexedDB，退到 localStorage，再退到仅本次会话的内存。
// 嵌入式或隐私模式下浏览器可能禁止本地存储，这里保证不抛错，只是如实告诉界面当前用的是哪一种。

const DB_NAME = 'dc-game';
const STORE = 'saves';
const LS_KEY = 'dc-game:saves';

let backend = 'memory';
let db = null;
const memory = new Map();

function openDb() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (!settled) {
        settled = true;
        fn(value);
      }
    };
    // 某些沙箱里 open() 既不成功也不报错，所以加一个超时
    setTimeout(() => finish(reject, new Error('timeout')), 1500);
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
      req.onsuccess = () => finish(resolve, req.result);
      req.onerror = () => finish(reject, req.error);
      req.onblocked = () => finish(reject, new Error('blocked'));
    } catch (err) {
      finish(reject, err);
    }
  });
}

function tx(mode, run) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = run(t.objectStore(STORE));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function lsRead() {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) ?? '{}');
  } catch {
    return {};
  }
}

function lsWrite(all) {
  localStorage.setItem(LS_KEY, JSON.stringify(all));
}

/** 探测可用的存储方式。返回 'idb' | 'local' | 'memory'。 */
export async function init() {
  try {
    db = await openDb();
    backend = 'idb';
    return backend;
  } catch {
    db = null;
  }
  try {
    const probe = `${LS_KEY}:probe`;
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    backend = 'local';
  } catch {
    backend = 'memory';
  }
  return backend;
}

export function backendName() {
  return backend;
}

/** 写入一条存档记录：{ id, name, kind, savedAt, timeMs, data }。失败时退到内存，不抛错。 */
export async function put(record) {
  try {
    if (backend === 'idb') {
      await tx('readwrite', (s) => s.put(record));
      return;
    }
    if (backend === 'local') {
      const all = lsRead();
      all[record.id] = record;
      lsWrite(all);
      return;
    }
  } catch {
    backend = 'memory';
  }
  memory.set(record.id, record);
}

export async function get(id) {
  try {
    if (backend === 'idb') return (await tx('readonly', (s) => s.get(id))) ?? null;
    if (backend === 'local') return lsRead()[id] ?? null;
  } catch {
    backend = 'memory';
  }
  return memory.get(id) ?? null;
}

export async function remove(id) {
  try {
    if (backend === 'idb') {
      await tx('readwrite', (s) => s.delete(id));
      return;
    }
    if (backend === 'local') {
      const all = lsRead();
      delete all[id];
      lsWrite(all);
      return;
    }
  } catch {
    backend = 'memory';
  }
  memory.delete(id);
}

/** 全部存档的概要（不含存档正文），最新的在前。 */
export async function list() {
  let records;
  try {
    if (backend === 'idb') records = await tx('readonly', (s) => s.getAll());
    else if (backend === 'local') records = Object.values(lsRead());
    else records = [...memory.values()];
  } catch {
    backend = 'memory';
    records = [...memory.values()];
  }
  return records
    .map(({ data, ...meta }) => meta)
    .sort((a, b) => b.savedAt - a.savedAt);
}
