import { test } from "node:test";
import assert from "node:assert/strict";
import { loadLoomWeb } from "../ui/web/js_bridge.mjs";

function hasOkpCryptoKey(val) {
  if (!val || typeof val !== "object") return false;
  if (typeof CryptoKey !== "undefined" && val instanceof CryptoKey) {
    const n = val.algorithm?.name;
    return n === "Ed25519" || n === "X25519";
  }
  if (Array.isArray(val)) return val.some(hasOkpCryptoKey);
  if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) return false;
  for (const k of Object.keys(val)) {
    if (hasOkpCryptoKey(val[k])) return true;
  }
  return false;
}

function makeFakeIndexedDB(opts = {}) {
  const dbs = new Map();
  const cloneFn = opts.clone || ((v) => structuredClone(v));
  const failAllWrites = Boolean(opts.failAllWrites);
  const returnNullForOkpOnRead = Boolean(opts.returnNullForOkpOnRead);

  function makeReq() {
    return { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
  }

  return {
    dbs,
    open(name, version = 1) {
      const req = makeReq();
      queueMicrotask(() => {
        let state = dbs.get(name);
        const upgrade = !state;
        if (!state) {
          state = { name, version, stores: new Map() };
          dbs.set(name, state);
        }
        const db = {
          name,
          version,
          onclose: null,
          onversionchange: null,
          createObjectStore(sName) {
            if (!state.stores.has(sName)) state.stores.set(sName, new Map());
            return {};
          },
          close() {},
          transaction(sName) {
            const store = state.stores.get(sName);
            if (!store) throw new DOMException("Missing store " + sName, "NotFoundError");
            const tx = {
              error: null,
              onabort: null,
              oncomplete: null,
              abort() {
                if (tx.onabort) tx.onabort({});
              },
              objectStore() {
                return {
                  put(val, key) {
                    const r = makeReq();
                    if (failAllWrites) {
                      tx.error = new DOMException("QuotaExceededError: disk full", "QuotaExceededError");
                      queueMicrotask(() => tx.onabort && tx.onabort({}));
                      return r;
                    }
                    const cloned = cloneFn(val);
                    store.set(key, cloned);
                    r.result = key;
                    queueMicrotask(() => {
                      if (r.onsuccess) r.onsuccess({});
                      if (tx.oncomplete) tx.oncomplete({});
                    });
                    return r;
                  },
                  get(key) {
                    const r = makeReq();
                    const raw = store.has(key) ? store.get(key) : undefined;
                    if (returnNullForOkpOnRead && hasOkpCryptoKey(raw)) {
                      r.result = null;
                    } else {
                      r.result = raw === undefined ? undefined : cloneFn(raw);
                    }
                    queueMicrotask(() => {
                      if (r.onsuccess) r.onsuccess({});
                      if (tx.oncomplete) tx.oncomplete({});
                    });
                    return r;
                  },
                  delete(key) {
                    store.delete(key);
                    const r = makeReq();
                    queueMicrotask(() => {
                      if (r.onsuccess) r.onsuccess({});
                      if (tx.oncomplete) tx.oncomplete({});
                    });
                    return r;
                  },
                };
              },
            };
            return tx;
          },
        };
        req.result = db;
        if (upgrade && req.onupgradeneeded) req.onupgradeneeded({});
        if (req.onsuccess) req.onsuccess({});
      });
      return req;
    },
  };
}

test("storedKeys direct native path, WebKit Bug 312279 AES-GCM KEK fallback, reload restore & fail-closed storage errors", async () => {
  const realClone = globalThis.structuredClone;
  const origIdb = globalThis.indexedDB;
  const w = await loadLoomWeb();

  try {
    // 1. Normal browser (direct non-extractable Ed25519/X25519 in IndexedDB)
    globalThis.structuredClone = realClone;
    globalThis.indexedDB = makeFakeIndexedDB({ clone: realClone });
    const directKeys = await w.storedKeys();
    assert.equal(directKeys.signing.type, "private");
    assert.equal(directKeys.signing.extractable, false);
    assert.equal(directKeys.decrypt.type, "private");
    assert.equal(directKeys.decrypt.extractable, false);
    assert.equal(directKeys._storeRecord, undefined);
    const directPersist = w.persistableDeviceKeys(directKeys);
    assert.equal(directPersist.signing, directKeys.signing);
    const directRestored = await w.restoreDeviceKeys(directPersist);
    assert.equal(directRestored.ed, directKeys.ed);
    await w.verify(directRestored.ed, "test/v1", await w.sign(directRestored, "test/v1", { v: 1 }));

    // 2. Exact iOS WKWebView / Chrome-for-iOS WebKit Bug 312279:
    //    structuredClone throws `TypeError: Unable to deserialize data.` on Ed25519/X25519 CryptoKeys
    //    while cloning non-extractable AES-GCM-256 CryptoKeys normally.
    const webkitClone = (val) => {
      if (hasOkpCryptoKey(val)) {
        throw new TypeError("Unable to deserialize data.");
      }
      return realClone(val);
    };
    globalThis.structuredClone = webkitClone;
    globalThis.indexedDB = makeFakeIndexedDB({ clone: webkitClone });

    const wrappedKeys = await w.storedKeys();
    assert.equal(wrappedKeys.signing.type, "private");
    assert.equal(wrappedKeys.signing.extractable, false);
    assert.equal(wrappedKeys.decrypt.type, "private");
    assert.equal(wrappedKeys.decrypt.extractable, false);

    // Persisted record MUST NOT contain OKP CryptoKeys (only non-extractable AES-GCM-256 KEK + ciphertexts)
    const persisted = w.persistableDeviceKeys(wrappedKeys);
    assert.equal(persisted.v, 2);
    assert.equal(persisted.storage, "wrapped-aes-gcm");
    assert.equal(persisted.signing, undefined);
    assert.equal(persisted.decrypt, undefined);
    assert.equal(hasOkpCryptoKey(persisted), false);
    assert.equal(persisted.kek.type, "secret");
    assert.equal(persisted.kek.extractable, false);
    assert.equal(persisted.ivEd.byteLength, 12);
    assert.equal(persisted.ivX.byteLength, 12);

    // Persist into LocalStore under the strict WebKit clone hook, then read back and restore
    const db = new w.LocalStore("loom_profiles_v2_test");
    await db.write("keys:ln1_test:ld1_test", persisted);
    const sigBefore = await w.sign(wrappedKeys, "loom/e2e", { msg: "before-reload" });
    const sealedBefore = await w.sealBox(wrappedKeys.x, "loom/e2e", "aad", new TextEncoder().encode("secret-msg"));

    const rawFromDb = await db.read("keys:ln1_test:ld1_test");
    db.close();
    const restored = await w.restoreDeviceKeys(rawFromDb);
    assert.equal(restored.ed, wrappedKeys.ed);
    assert.equal(restored.x, wrappedKeys.x);
    assert.equal(restored.signing.type, "private");
    assert.equal(restored.signing.extractable, false);
    assert.equal(restored.decrypt.type, "private");
    assert.equal(restored.decrypt.extractable, false);

    // Restored non-extractable keys verify pre-reload signatures & decrypt pre-reload boxes
    await w.verify(restored.ed, "loom/e2e", sigBefore);
    const sigAfter = await w.sign(restored, "loom/e2e", { msg: "after-reload" });
    await w.verify(wrappedKeys.ed, "loom/e2e", sigAfter);
    const opened = await w.openBox(restored, "loom/e2e", "aad", sealedBefore.enc, sealedBefore.ct);
    assert.equal(new TextDecoder().decode(opened), "secret-msg");

    // Tampered wrapped ciphertext MUST fail closed (AES-GCM auth tag verification)
    const tampered = realClone(rawFromDb);
    tampered.wrappedEd[0] ^= 0xff;
    await assert.rejects(() => w.restoreDeviceKeys(tampered), /unwrap_ed25519/);

    // 3. WebKit silent null on IDB read of OKP keys (`idb_restore_invalid`) also triggers fallback cleanly
    globalThis.structuredClone = realClone;
    globalThis.indexedDB = makeFakeIndexedDB({ clone: realClone, returnNullForOkpOnRead: true });
    const nullFallbackKeys = await w.storedKeys();
    assert.equal(nullFallbackKeys.signing.extractable, false);
    assert.equal(nullFallbackKeys.decrypt.extractable, false);
    assert.equal(w.persistableDeviceKeys(nullFallbackKeys).storage, "wrapped-aes-gcm");

    // 4. Real IndexedDB write failure MUST still fail closed with PLATFORM error and clean diagnostics
    globalThis.structuredClone = realClone;
    globalThis.indexedDB = makeFakeIndexedDB({ clone: realClone, failAllWrites: true });
    await assert.rejects(
      () => w.storedKeys(),
      (err) => {
        assert.equal(err.code, "PLATFORM");
        assert.match(err.message, /idb_write/);
        assert.match(err.message, /wrap_idb_write/);
        assert.ok(!err.message.includes("Error: idb_write"), "no redundant Error: prefix");
        return true;
      },
    );
  } finally {
    globalThis.structuredClone = realClone;
    if (origIdb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = origIdb;
  }
});
