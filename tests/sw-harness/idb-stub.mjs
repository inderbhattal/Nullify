/**
 * Minimal in-memory IndexedDB fake covering exactly the surface RulesDB
 * (src/shared/db.js) touches: open (upgradeneeded/success/error), transaction
 * with oncomplete/onerror/onabort, object stores with put/get/getAll/
 * getAllKeys/delete/clear/count, and a multiEntry index with getAll(key) and
 * count(key).
 *
 * Request callbacks fire on a microtask; transaction oncomplete fires on a
 * macrotask, so requests issued from other requests' onsuccess handlers (as
 * RulesDB.prunePageBundles does) still land before completion.
 *
 * `_setFailure(err)` makes every subsequent transaction() call throw — used
 * to simulate a persistently broken IndexedDB (REVIEW §5.6).
 *
 * `_transactions` logs every transaction() call as one `{ store, mode }` entry
 * per store in its scope (REVIEW-2026-09 §5.8), so `t.store === name` finds a
 * multi-store transaction too. The mode is recorded, not enforced: a put()
 * inside a `readonly` transaction still lands here, where real IndexedDB
 * throws ReadOnlyError — assert on the rows as well as on the mode.
 *
 * `_rowsRead(store)` is how many rows reads of that store have handed back
 * since `_resetRowsRead()`: one per `get` that found a row, every row of a
 * `getAll`. A `count()` or a `getAllKeys()` reads none. It is what tells a
 * lookup that fetched one row from one that read the whole store back
 * (tests/perf-budget.test.mjs).
 */

/**
 * IndexedDB's own order of keys: numbers, then dates, then strings, then
 * arrays; numbers and dates by value, strings by code unit, arrays element by
 * element and the shorter first. (The default sort of an array compares
 * everything as text, and puts 10 before 9.)
 */
function compareKeys(a, b) {
  const rank = (key) => {
    if (typeof key === 'number') return 0;
    if (key instanceof Date) return 1;
    if (typeof key === 'string') return 2;
    return 3; // an array: the only other kind of key these stores are given
  };
  const byRank = rank(a) - rank(b);
  if (byRank !== 0) return byRank;
  if (Array.isArray(a)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const byItem = compareKeys(a[i], b[i]);
      if (byItem !== 0) return byItem;
    }
    return a.length - b.length;
  }
  const [x, y] = a instanceof Date ? [a.getTime(), b.getTime()] : [a, b];
  if (x < y) return -1;
  return x > y ? 1 : 0;
}

class StoreData {
  constructor(opts) {
    this.keyPath = opts?.keyPath ?? null;
    this.autoIncrement = !!opts?.autoIncrement;
    this.records = new Map();
    this.nextKey = 1;
    this.indexes = new Map(); // name -> { keyPath, multiEntry }
    this.rowsRead = 0;
  }
}

export function makeIndexedDBStub() {
  const databases = new Map(); // name -> { version, stores: Map }
  const transactions = []; // { store, mode } per store per transaction() call
  let failure = null;

  function fireSuccess(request, result) {
    queueMicrotask(() => {
      request.result = result;
      request.onsuccess?.({ target: request });
    });
  }

  function makeRequest() {
    return { onsuccess: null, onerror: null, result: undefined, error: null };
  }

  function makeStoreHandle(storeData) {
    return {
      put(value) {
        if (failure) throw failure;
        let key = storeData.keyPath != null ? value?.[storeData.keyPath] : undefined;
        if (key === undefined) {
          if (!storeData.autoIncrement) throw new Error('No key for put()');
          key = storeData.nextKey++;
          if (storeData.keyPath != null) value = { ...value, [storeData.keyPath]: key };
        }
        storeData.records.set(key, structuredClone(value));
        storeData.version = (storeData.version || 0) + 1;
        const request = makeRequest();
        fireSuccess(request, key);
        return request;
      },
      get(key) {
        if (failure) throw failure;
        const record = storeData.records.get(key);
        if (record !== undefined) storeData.rowsRead += 1;
        const request = makeRequest();
        fireSuccess(request, record === undefined ? undefined : structuredClone(record));
        return request;
      },
      getAll() {
        if (failure) throw failure;
        storeData.rowsRead += storeData.records.size;
        const request = makeRequest();
        fireSuccess(request, [...storeData.records.values()].map((r) => structuredClone(r)));
        return request;
      },
      getAllKeys() {
        if (failure) throw failure;
        // In key order, as IndexedDB hands them back; no row is read.
        const request = makeRequest();
        fireSuccess(request, [...storeData.records.keys()].sort(compareKeys));
        return request;
      },
      delete(key) {
        if (failure) throw failure;
        storeData.records.delete(key);
        storeData.version = (storeData.version || 0) + 1;
        const request = makeRequest();
        fireSuccess(request, undefined);
        return request;
      },
      clear() {
        if (failure) throw failure;
        storeData.records.clear();
        storeData.version = (storeData.version || 0) + 1;
        const request = makeRequest();
        fireSuccess(request, undefined);
        return request;
      },
      count() {
        if (failure) throw failure;
        const request = makeRequest();
        fireSuccess(request, storeData.records.size);
        return request;
      },
      createIndex(name, keyPath, opts = {}) {
        storeData.indexes.set(name, { keyPath, multiEntry: !!opts.multiEntry });
        return { name };
      },
      index(name) {
        const def = storeData.indexes.get(name);
        if (!def) throw new Error(`No index ${name}`);
        // The records grouped by index key, rebuilt only when the store has
        // changed. A scan per query made one lookup cost 0.6 ms with the
        // shipped scriptlet index loaded, which put the table parity test
        // (tens of thousands of lookups) out of reach.
        const recordsUnder = (key) => {
          if (storeData.indexCache?.records !== storeData.records || storeData.indexCache.size !== storeData.records.size
            || storeData.indexCache.version !== storeData.version) {
            storeData.indexCache = { records: storeData.records, size: storeData.records.size, version: storeData.version, byIndex: new Map() };
          }
          let grouped = storeData.indexCache.byIndex.get(name);
          if (!grouped) {
            grouped = new Map();
            for (const record of storeData.records.values()) {
              const indexed = record?.[def.keyPath];
              const keys = def.multiEntry && Array.isArray(indexed) ? new Set(indexed) : [indexed];
              for (const indexKey of keys) {
                if (!grouped.has(indexKey)) grouped.set(indexKey, []);
                grouped.get(indexKey).push(record);
              }
            }
            storeData.indexCache.byIndex.set(name, grouped);
          }
          return grouped.get(key) || [];
        };
        return {
          getAll(key) {
            if (failure) throw failure;
            const matches = recordsUnder(key).map((record) => structuredClone(record));
            storeData.rowsRead += matches.length;
            const request = makeRequest();
            fireSuccess(request, matches);
            return request;
          },
          // How many records are filed under a key. Reads none of them.
          count(key) {
            if (failure) throw failure;
            const request = makeRequest();
            fireSuccess(request, recordsUnder(key).length);
            return request;
          },
        };
      },
    };
  }

  function makeConnection(dbData) {
    return {
      onversionchange: null,
      close() {},
      transaction(names, mode = 'readonly') {
        if (failure) throw failure;
        for (const store of Array.isArray(names) ? names : [names]) {
          transactions.push({ store, mode });
        }
        const tx = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          error: null,
          objectStore(name) {
            const list = Array.isArray(names) ? names : [names];
            if (!list.includes(name)) throw new Error(`Store ${name} not in transaction scope`);
            const storeData = dbData.stores.get(name);
            if (!storeData) throw new Error(`No object store ${name}`);
            return makeStoreHandle(storeData);
          },
        };
        // Fire oncomplete on a macrotask: after every sync-issued request's
        // microtask AND any requests those handlers issued.
        setTimeout(() => tx.oncomplete?.({ target: tx }), 0);
        return tx;
      },
    };
  }

  return {
    open(name, version = 1) {
      const request = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        result: null,
        error: null,
      };
      queueMicrotask(() => {
        if (failure) {
          request.error = failure;
          request.onerror?.({ target: request });
          return;
        }
        let dbData = databases.get(name);
        const oldVersion = dbData?.version || 0;
        if (!dbData) {
          dbData = { name, version, stores: new Map() };
          databases.set(name, dbData);
        }
        if (version > oldVersion) {
          dbData.version = version;
          const upgradeDb = {
            objectStoreNames: {
              contains: (storeName) => dbData.stores.has(storeName),
            },
            createObjectStore: (storeName, opts) => {
              const storeData = new StoreData(opts);
              dbData.stores.set(storeName, storeData);
              return makeStoreHandle(storeData);
            },
            deleteObjectStore: (storeName) => dbData.stores.delete(storeName),
          };
          request.onupgradeneeded?.({ target: { result: upgradeDb }, oldVersion });
        }
        const connection = makeConnection(dbData);
        request.result = connection;
        request.onsuccess?.({ target: { result: connection } });
      });
      return request;
    },
    deleteDatabase(name) {
      databases.delete(name);
      const request = makeRequest();
      fireSuccess(request, undefined);
      return request;
    },
    // Test-only handles:
    _setFailure(err) { failure = err || null; },
    _rowsRead(storeName) {
      let rows = 0;
      for (const dbData of databases.values()) rows += dbData.stores.get(storeName)?.rowsRead || 0;
      return rows;
    },
    _resetRowsRead() {
      for (const dbData of databases.values()) {
        for (const storeData of dbData.stores.values()) storeData.rowsRead = 0;
      }
    },
    _databases: databases,
    _transactions: transactions,
  };
}
