'use strict';

(function exposeDatabase(global) {
  // Nombres propios de esta copia: en github.io comparte origen con la página original.
  // No lleve estos nombres al repositorio original: sus usuarios perderían de vista sus datos locales.
  const DB_NAME = 'ofertanalisis_correcciones_db';
  const DB_VERSION = 3;
  const STORE_TESTS = 'tests';
  const STORE_CENTERS = 'centers';
  const STORE_META = 'meta';
  const STORE_AUDIT = 'audit';
  const DEFAULT_PIN = '1234';
  const MAX_AUDIT_ENTRIES = 2000;
  const PIN_ITERATIONS = 120000;
  const SYNC_CHANNEL = 'ofertanalisis-correcciones-sync';

  let dbPromise = null;
  let channel = null;
  const changeListeners = new Set();

  function requestToPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Error de IndexedDB.'));
    });
  }

  function openDB() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        const tx = event.target.transaction;

        if (!db.objectStoreNames.contains(STORE_TESTS)) {
          db.createObjectStore(STORE_TESTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_CENTERS)) {
          db.createObjectStore(STORE_CENTERS, { keyPath: 'codigo' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_AUDIT)) {
          const audit = db.createObjectStore(STORE_AUDIT, { keyPath: 'id' });
          audit.createIndex('createdAt', 'createdAt');
          audit.createIndex('action', 'action');
        } else if (tx) {
          const audit = tx.objectStore(STORE_AUDIT);
          if (!audit.indexNames.contains('createdAt')) audit.createIndex('createdAt', 'createdAt');
          if (!audit.indexNames.contains('action')) audit.createIndex('action', 'action');
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        reject(request.error || new Error('No se pudo abrir la base local.'));
      };
      request.onblocked = () => {
        dbPromise = null;
        reject(new Error('Cierre otras pestañas de la aplicación para actualizar la base local.'));
      };
    });

    return dbPromise;
  }

  async function runTransaction(storeNames, mode, work) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, mode);
      const stores = Object.fromEntries(storeNames.map((name) => [name, tx.objectStore(name)]));
      let result;

      try {
        result = work(stores, tx);
      } catch (error) {
        tx.abort();
        reject(error);
        return;
      }

      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('La operación local no pudo completarse.'));
      tx.onabort = () => reject(tx.error || new Error('La operación local fue cancelada.'));
    });
  }

  async function getAllTests() {
    const db = await openDB();
    const tx = db.transaction(STORE_TESTS, 'readonly');
    return requestToPromise(tx.objectStore(STORE_TESTS).getAll());
  }

  async function countTests() {
    const db = await openDB();
    const tx = db.transaction(STORE_TESTS, 'readonly');
    return requestToPromise(tx.objectStore(STORE_TESTS).count());
  }

  async function getAllCenters() {
    const db = await openDB();
    const tx = db.transaction(STORE_CENTERS, 'readonly');
    return requestToPromise(tx.objectStore(STORE_CENTERS).getAll());
  }

  async function getMeta(key) {
    const db = await openDB();
    const tx = db.transaction(STORE_META, 'readonly');
    const record = await requestToPromise(tx.objectStore(STORE_META).get(key));
    return record?.value ?? null;
  }

  function setMeta(key, value) {
    return runTransaction([STORE_META], 'readwrite', ({ meta }) => {
      meta.put({ key, value });
      return true;
    });
  }

  function createAudit(action, summary, details = null) {
    return {
      id: global.crypto?.randomUUID?.() || `audit-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      action: String(action || 'cambio'),
      summary: String(summary || ''),
      details,
      createdAt: new Date().toISOString()
    };
  }

  async function upsertTest(test, action = 'actualización') {
    const auditRecord = createAudit(action, `${action === 'creación' ? 'Creada' : 'Actualizada'}: ${test.nombre || 'Prueba sin nombre'}`, { testId: test.id });
    await runTransaction([STORE_TESTS, STORE_AUDIT], 'readwrite', ({ tests, audit }) => {
      tests.put(test);
      audit.put(auditRecord);
    });
    notifyChange('tests');
    return test;
  }

  async function deleteTest(id, name = '') {
    const auditRecord = createAudit('eliminación', `Eliminada: ${name || String(id)}`, { testId: id });
    await runTransaction([STORE_TESTS, STORE_AUDIT], 'readwrite', ({ tests, audit }) => {
      tests.delete(id);
      audit.put(auditRecord);
    });
    notifyChange('tests');
  }

  async function upsertCenter(center, action = 'actualización de directorio') {
    const auditRecord = createAudit(action, `${action.startsWith('creación') ? 'Agregado' : 'Actualizado'}: ${center.nombre}`, { centerCode: center.codigo });
    await runTransaction([STORE_CENTERS, STORE_AUDIT], 'readwrite', ({ centers, audit }) => {
      centers.put(center);
      audit.put(auditRecord);
    });
    notifyChange('centers');
    return center;
  }

  async function deleteCenter(code, name = '') {
    const auditRecord = createAudit('eliminación de directorio', `Eliminado: ${name || code}`, { centerCode: code });
    await runTransaction([STORE_CENTERS, STORE_AUDIT], 'readwrite', ({ centers, audit }) => {
      centers.delete(code);
      audit.put(auditRecord);
    });
    notifyChange('centers');
  }

  async function replaceTests(tests, options = {}) {
    const list = Array.isArray(tests) ? tests : [];
    const action = options.action || 'restauración';
    const summary = options.summary || `Base reemplazada con ${list.length} registros.`;
    const auditRecord = createAudit(action, summary, { count: list.length, source: options.source || '' });

    await runTransaction([STORE_TESTS, STORE_META, STORE_AUDIT], 'readwrite', ({ tests: store, meta, audit }) => {
      store.clear();
      for (const item of list) store.put(item);
      if (options.meta && typeof options.meta === 'object') {
        for (const [key, value] of Object.entries(options.meta)) meta.put({ key, value });
      }
      audit.put(auditRecord);
    });
    notifyChange('tests');
    return list;
  }

  // Recorre el índice createdAt de más reciente a más antiguo y lee solo los
  // registros pedidos, en lugar de cargar todo el historial en memoria.
  async function getAudit(limit = 250) {
    const wanted = Math.max(1, Number(limit) || 250);
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIT, 'readonly');
      const rows = [];
      const request = tx.objectStore(STORE_AUDIT).index('createdAt').openCursor(null, 'prev');
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || rows.length >= wanted) return resolve(rows);
        rows.push(cursor.value);
        cursor.continue();
      };
      request.onerror = () => reject(request.error || new Error('No se pudo leer el historial local.'));
    });
  }

  // El historial crece con cada cambio: conserva los más recientes y borra el resto.
  async function pruneAudit(max = MAX_AUDIT_ENTRIES) {
    const keep = Math.max(100, Number(max) || MAX_AUDIT_ENTRIES);
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIT, 'readwrite');
      const store = tx.objectStore(STORE_AUDIT);
      const request = store.index('createdAt').openCursor(null, 'prev');
      let seen = 0;
      let removed = 0;
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        seen += 1;
        if (seen > keep) { cursor.delete(); removed += 1; }
        cursor.continue();
      };
      request.onerror = () => reject(request.error || new Error('No se pudo depurar el historial local.'));
      tx.oncomplete = () => resolve(removed);
      tx.onabort = () => reject(tx.error || new Error('No se pudo depurar el historial local.'));
    });
  }

  async function exportBackup() {
    const [tests, centers, audit, sourceVersion, sourceLabel] = await Promise.all([
      getAllTests(),
      getAllCenters(),
      getAudit(5000),
      getMeta('catalog_source_version'),
      getMeta('catalog_source_label')
    ]);
    return {
      schema: 'preanalitica-backup',
      version: 3,
      exportedAt: new Date().toISOString(),
      sourceVersion: sourceVersion || '',
      sourceLabel: sourceLabel || '',
      tests,
      centers,
      audit
    };
  }

  async function importBackup(payload, normalizedTests) {
    const auditList = Array.isArray(payload?.audit) ? payload.audit : [];
    const centerList = Array.isArray(payload?.centers) ? payload.centers : [];
    const restoreAudit = createAudit('importación', `Importado respaldo con ${normalizedTests.length} registros.`, { count: normalizedTests.length });

    await runTransaction([STORE_TESTS, STORE_CENTERS, STORE_META, STORE_AUDIT], 'readwrite', ({ tests, centers, meta, audit }) => {
      tests.clear();
      centers.clear();
      audit.clear();
      for (const item of normalizedTests) tests.put(item);
      for (const center of centerList) centers.put(center);
      for (const entry of auditList) audit.put(entry);
      audit.put(restoreAudit);
      meta.put({ key: 'last_restore', value: new Date().toISOString() });
      meta.put({ key: 'catalog_source_label', value: payload?.sourceLabel || 'Respaldo importado' });
      if (payload?.sourceVersion) meta.put({ key: 'catalog_source_version', value: payload.sourceVersion });
    });
    notifyChange('tests');
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  async function derivePinHash(pin, saltBase64) {
    if (!global.crypto?.subtle) return `legacy:${String(pin)}`;
    const encoder = new TextEncoder();
    const salt = Uint8Array.from(atob(saltBase64), (char) => char.charCodeAt(0));
    const key = await crypto.subtle.importKey('raw', encoder.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: PIN_ITERATIONS, hash: 'SHA-256' }, key, 256);
    return bytesToBase64(new Uint8Array(bits));
  }

  async function setPin(pin) {
    const clean = String(pin || '');
    if (clean.length < 4 || clean.length > 24) throw new Error('El PIN debe contener entre 4 y 24 caracteres.');
    const salt = new Uint8Array(16);
    global.crypto?.getRandomValues?.(salt);
    const saltBase64 = bytesToBase64(salt);
    const hash = await derivePinHash(clean, saltBase64);

    await runTransaction([STORE_META, STORE_AUDIT], 'readwrite', ({ meta, audit }) => {
      meta.put({ key: 'pin_salt', value: saltBase64 });
      meta.put({ key: 'pin_hash', value: hash });
      meta.put({ key: 'pin_is_default', value: clean === DEFAULT_PIN });
      meta.delete('pin');
      audit.put(createAudit('PIN', 'PIN administrativo actualizado.'));
    });
  }

  // true mientras el dispositivo siga usando el PIN inicial de fábrica.
  async function isDefaultPin() {
    const [flag, hash, salt] = await Promise.all([getMeta('pin_is_default'), getMeta('pin_hash'), getMeta('pin_salt')]);
    if (flag !== null) return Boolean(flag);
    if (hash && salt) return (await derivePinHash(DEFAULT_PIN, salt)) === hash;
    const legacyPin = await getMeta('pin');
    return String(legacyPin || DEFAULT_PIN) === DEFAULT_PIN;
  }

  async function verifyPin(pin) {
    const [hash, salt, legacyPin] = await Promise.all([getMeta('pin_hash'), getMeta('pin_salt'), getMeta('pin')]);
    if (hash && salt) {
      return (await derivePinHash(pin, salt)) === hash;
    }

    const expected = legacyPin || DEFAULT_PIN;
    const valid = String(pin) === String(expected);
    if (valid) {
      try { await setPin(String(pin)); } catch (_) { /* La verificación sigue siendo válida. */ }
    }
    return valid;
  }

  async function recordBackup() {
    const timestamp = new Date().toISOString();
    await setMeta('last_backup', timestamp);
    return timestamp;
  }

  function setupSync() {
    if ('BroadcastChannel' in global) {
      channel = new BroadcastChannel(SYNC_CHANNEL);
      channel.onmessage = () => emitChange('external');
    }
    global.addEventListener?.('storage', (event) => {
      if (event.key === SYNC_CHANNEL) emitChange('external');
    });
  }

  function notifyChange(reason) {
    try { channel?.postMessage({ reason, at: Date.now() }); } catch (_) {}
    try { localStorage.setItem(SYNC_CHANNEL, String(Date.now())); } catch (_) {}
    emitChange(reason);
  }

  function emitChange(reason) {
    for (const listener of changeListeners) {
      try { listener(reason); } catch (_) {}
    }
  }

  function onChange(listener) {
    if (typeof listener === 'function') changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  }

  setupSync();

  global.PreanalyticsDB = Object.freeze({
    DB_NAME,
    openDB,
    getAllTests,
    countTests,
    getAllCenters,
    getMeta,
    setMeta,
    upsertTest,
    deleteTest,
    upsertCenter,
    deleteCenter,
    replaceTests,
    getAudit,
    pruneAudit,
    exportBackup,
    importBackup,
    verifyPin,
    setPin,
    isDefaultPin,
    recordBackup,
    onChange
  });
})(window);
