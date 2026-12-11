// Scans that could not reach the server, kept in IndexedDB until they are synced.
// Records: { client_id, user_id, event_id, code, scanned_at, station_id }.
// Every function rejects (never throws synchronously) when IndexedDB is unavailable, e.g. in a
// private window; callers fall back to the plain OFFLINE result.

const DB_NAME = 'tessera';
const DB_VERSION = 1;
const STORE = 'queue';
const BY_OWNER = 'user_event';

let opening = null;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb) return reject(new Error('IndexedDB unavailable'));
    let req;
    try {
      req = idb.open(DB_NAME, DB_VERSION);
    } catch (err) {
      return reject(err);
    }
    req.onupgradeneeded = () => {
      // only add what is missing, so a later version can append its own steps to this handler
      const db = req.result;
      const store = db.objectStoreNames.contains(STORE)
        ? req.transaction.objectStore(STORE)
        : db.createObjectStore(STORE, { keyPath: 'client_id' });
      if (!store.indexNames.contains(BY_OWNER)) store.createIndex(BY_OWNER, ['user_id', 'event_id']);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opening = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  opening.catch(() => { opening = null; });
  return opening;
}

/** Runs `work(store)` in one transaction; resolves with what work's request produced once it commits. */
async function inStore(mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let result;
    const req = work(tx.objectStore(STORE));
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Resolves true when the queue can be used on this device. */
export function queueAvailable() {
  return open().then(() => true, () => false);
}

export const addEntry = record => inStore('readwrite', store => store.add(record));

export const listFor = (userId, eventId) =>
  inStore('readonly', store => store.index(BY_OWNER).getAll([userId, eventId]));

export const removeEntries = ids =>
  inStore('readwrite', store => { for (const id of ids) store.delete(id); });

export const countFor = (userId, eventId) =>
  inStore('readonly', store => store.index(BY_OWNER).count([userId, eventId]));

/** All of one user's entries, whatever the event: arrays sort after numbers, so [id, []] bounds them. */
export const countForUser = userId =>
  inStore('readonly', store => store.index(BY_OWNER).count(IDBKeyRange.bound([userId], [userId, []])));
