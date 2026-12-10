// Two-tier translation cache:
//   L1: In-memory Map (instant hit, bounded LRU)
//   L2: IndexedDB (persists across browser restarts & SW sleep)

const DB_NAME = 'swift_translate_cache_v1';
const STORE_NAME = 'translations';
const DB_VERSION = 1;
const L1_LIMIT = 4000;

const l1 = new Map(); // key -> { v: string, t: number }
let dbPromise = null;

/** 64-bit FNV-1a fingerprint in base36. */
export function fingerprint(input) {
  const str = String(input ?? '');
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
  }
  return `${a.toString(36)}.${b.toString(36)}`;
}

/** Build a version-salted cache key so prompt/model/target edits never serve stale translations. */
export function makeCacheKey({ engineId = '', model = '', target = '', source = 'auto', salt = '', text = '' }) {
  const scope = fingerprint(`${engineId}\0${model}\0${salt}`);
  return `${target}|${source}|${scope}|${fingerprint(text)}`;
}

function hasIdb() {
  try {
    return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
  } catch {
    return false;
  }
}

function openDb() {
  if (!hasIdb()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'k' });
          store.createIndex('byTime', 't', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function l1Touch(key, entry) {
  l1.delete(key);
  l1.set(key, entry);
  while (l1.size > L1_LIMIT) {
    const oldest = l1.keys().next().value;
    l1.delete(oldest);
  }
}

async function idbGetMany(keys) {
  if (!keys.length) return new Map();
  const db = await openDb();
  if (!db) return new Map();
  return new Promise(resolve => {
    const result = new Map();
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      let pending = keys.length;
      for (const key of keys) {
        const req = store.get(key);
        req.onsuccess = () => {
          if (req.result && typeof req.result.v === 'string') {
            result.set(key, { v: req.result.v, t: Number(req.result.t) || 0 });
          }
          if (--pending === 0) resolve(result);
        };
        req.onerror = () => {
          if (--pending === 0) resolve(result);
        };
      }
    } catch {
      resolve(result);
    }
  });
}

async function idbPutMany(entries, maxEntries) {
  if (!entries.length) return;
  const db = await openDb();
  if (!db) return;
  await new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const [k, v, t] of entries) {
        store.put({ k, v, t });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  await pruneIdb(db, maxEntries);
}

async function pruneIdb(db, maxEntries) {
  if (!db || !maxEntries || maxEntries <= 0) return;
  await new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.count();
      countReq.onsuccess = () => {
        const total = countReq.result || 0;
        const overflow = total - maxEntries;
        if (overflow <= 0) {
          resolve();
          return;
        }
        const index = store.index('byTime');
        let removed = 0;
        const cursorReq = index.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || removed >= overflow) return;
          cursor.delete();
          removed += 1;
          cursor.continue();
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Look up keys in L1 then L2 IndexedDB, returning Map<key, translation>. */
export async function readCache(keys, ttlMs = 72 * 3600 * 1000) {
  const hits = new Map();
  if (!Array.isArray(keys) || !keys.length) return hits;
  const now = Date.now();
  const misses = [];

  for (const key of keys) {
    const entry = l1.get(key);
    if (entry) {
      if (now - entry.t <= ttlMs) {
        l1Touch(key, entry);
        hits.set(key, entry.v);
        continue;
      }
      l1.delete(key);
    }
    misses.push(key);
  }

  if (misses.length) {
    const l2Hits = await idbGetMany(misses);
    for (const [key, entry] of l2Hits) {
      if (now - entry.t <= ttlMs) {
        l1Touch(key, entry);
        hits.set(key, entry.v);
      }
    }
  }

  return hits;
}

/** Store an array of [key, translation] pairs in L1 and L2 IndexedDB. */
export async function writeCache(entries, maxEntries = 10000) {
  if (!Array.isArray(entries) || !entries.length) return;
  const now = Date.now();
  const rows = [];
  for (const [key, value] of entries) {
    if (!key || typeof value !== 'string' || !value) continue;
    l1Touch(key, { v: value, t: now });
    rows.push([key, value, now]);
  }
  if (rows.length) {
    await idbPutMany(rows, maxEntries);
  }
}

export async function clearCache() {
  l1.clear();
  const db = await openDb();
  if (!db) return;
  await new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function cacheStats() {
  const db = await openDb();
  if (!db) return { l1Count: l1.size, persistentCount: l1.size, backend: 'memory' };
  const persistentCount = await new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).count();
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
  return { l1Count: l1.size, persistentCount, backend: 'indexeddb' };
}
