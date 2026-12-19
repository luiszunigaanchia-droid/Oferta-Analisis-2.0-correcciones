'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const data = JSON.parse(read('data.json'));

function loadCatalog(fetchImpl, options = {}) {
  const window = { crypto: webcrypto };
  const context = {
    window, TextEncoder, console: { warn() {} }, fetch: fetchImpl,
    AbortController,
    setTimeout: options.immediateTimers ? (callback) => { callback(); return 0; } : setTimeout,
    clearTimeout: options.immediateTimers ? () => {} : clearTimeout
  };
  vm.runInNewContext(read('js/textos-incompletos.js'), context);
  vm.runInNewContext(read('js/textos-completados.js'), context);
  vm.runInNewContext(read('js/catalog.js'), context);
  return {
    Catalog: window.PreanalyticsCatalog,
    incomplete: window.PreanalyticsIncompleteTexts,
    completed: window.PreanalyticsCompletedTexts
  };
}

test('bold markers are balanced on every line and absent from reference and critical values', () => {
  for (const record of data) {
    for (const [key, value] of Object.entries(record)) {
      if (typeof value !== 'string') continue;
      for (const line of value.split('\n')) assert.equal(line.split('**').length % 2, 1, `${record.id} ${key}`);
    }
    assert.ok(!`${record.valores_referencia || ''}${record.valores_criticos || ''}`.includes('**'), `${record.id}`);
  }
});

test('keeps decimals and case-sensitive notation restored from the source file', () => {
  const byId = new Map(data.map((record) => [record.id, record]));
  assert.ok(byId.get(14).valores_referencia.includes('3,7-5,3'));
  for (const id of [311, 448]) assert.ok(!/0\. (25|5)/.test(byId.get(id).valores_referencia));
  assert.ok(byId.get(273).valores_referencia.includes('pH:'));
  assert.ok(byId.get(215).nombre.startsWith('del1p'));
  for (let id = 570; id <= 578; id += 1) assert.ok(byId.get(id).nombre.startsWith('t('), `${id}`);
  assert.ok(byId.get(554).valores_referencia.includes('mg/L'));
});

test('every cut field is either still marked incomplete or recorded as completed, never both', () => {
  const { Catalog, incomplete, completed } = loadCatalog();
  const tests = new Map(Catalog.normalizeCatalog(data).map((record) => [String(record.id), record]));
  const listed = Object.values(incomplete).reduce((sum, entries) => sum + entries.length, 0);
  assert.equal(listed, 254);
  assert.equal(Object.keys(incomplete).length, 188);
  let pending = 0;
  let done = 0;
  for (const [id, entries] of Object.entries(incomplete)) {
    const record = tests.get(id);
    const stillCut = new Set(Catalog.incompleteFields(record).map((field) => field.key));
    const doneKeys = new Set((completed[id] || []).map(([key]) => key));
    for (const [key] of entries) {
      assert.ok(stillCut.has(key) !== doneKeys.has(key), `${id} ${key}`);
      if (stillCut.has(key)) pending += 1; else done += 1;
    }
  }
  assert.equal(pending + done, listed);
  assert.equal(done, 247);
  let corrections = 0;
  for (const [id, entries] of Object.entries(completed)) {
    for (const [key, level] of entries) {
      assert.ok(['fuente', 'ficha', 'redaccion', 'correccion'].includes(level), `${id} ${key}`);
      if (level === 'correccion') { corrections += 1; continue; }
      assert.ok((incomplete[id] || []).some(([cut]) => cut === key), `${id} ${key} no estaba cortado`);
    }
  }
  assert.equal(corrections, 1);
});

test('copied text hides the origin of a completed field outside admin mode', () => {
  const { Catalog } = loadCatalog();
  const record = Catalog.normalizeCatalog(data).find((item) => item.id === 21);
  const plain = Catalog.formatTestText(record);
  assert.match(plain, /\[pendiente de validación\]/);
  assert.ok(!/completado/.test(plain));
  assert.match(Catalog.formatTestText(record, { admin: true }), /\[final completado; validar con el laboratorio\]/);
});

test('updates an untouched catalog from either published v2.3', async () => {
  const sources = ['correcciones-c838e82.json', 'correcciones-4f72662.json'];
  for (const file of sources) {
    const previousPath = path.join(__dirname, 'fixtures', file);
    if (!fs.existsSync(previousPath)) continue;
    const previous = JSON.parse(fs.readFileSync(previousPath, 'utf8'));
    const { Catalog } = loadCatalog(async () => ({ ok: true, json: async () => data }));
    const db = fakeDatabase(Catalog.normalizeCatalog(previous), 'ago2026-v2.3');
    const result = await Catalog.seedIfEmpty(db);
    assert.equal(result.autoUpdated, true, file);
    assert.deepEqual(db.calls, [data.length]);
  }
});

test('completes only the fields whose continuation exists elsewhere in the source file', () => {
  const { Catalog } = loadCatalog();
  const tests = new Map(Catalog.normalizeCatalog(data).map((item) => [item.id, item]));
  const endings = {
    97: ['indic_paciente', 'La orina debe mantenerse en refrigeración.'],
    111: ['indic_paciente', 'La orina debe mantenerse en refrigeración.'],
    140: ['indic_paciente', 'La orina debe mantenerse en refrigeración.'],
    145: ['indic_paciente', 'La orina debe mantenerse en refrigeración.'],
    190: ['obs_toma', 'en las muestras de fluidos.'],
    191: ['obs_toma', 'en las muestras de fluidos.'],
    199: ['obs_toma', 'garantizando la cadena de frío en todo momento.'],
    552: ['proc_toma', 'realizar la misma toma.']
  };
  for (const [id, [key, ending]] of Object.entries(endings)) {
    const record = tests.get(Number(id));
    assert.ok(record[key].replace(/\*\*/g, '').endsWith(ending), id);
    assert.ok(!Catalog.incompleteFields(record).some((field) => field.key === key), id);
  }
});

test('keeps unit and character notation consistent', () => {
  const skipped = new Set(['codigo_digitacion', 'contacto', 'revisado_por', 'equipo_automatizado', 'nombre', 'perfil', 'control_interno', 'control_externo']);
  for (const record of data) {
    for (const [key, value] of Object.entries(record)) {
      if (typeof value !== 'string') continue;
      assert.equal(value, value.normalize('NFC'), `${record.id} ${key}`);
      assert.ok(!/[\u02c2\u02c3\u2011\u00aa]/.test(value), `${record.id} ${key}`);
      if (skipped.has(key)) continue;
      assert.ok(!/(?<![A-Za-zµ])(ml|dl|ul|ug|hrs)(?![A-Za-z])/.test(value), `${record.id} ${key}`);
      assert.ok(!/\dº ?C|\d°C|\d ?C(?![A-Za-zÁÉÍÓÚáéíóúñ0-9])/.test(value), `${record.id} ${key}`);
    }
  }
});

test('marks incomplete fields in copied text, strips bold markers and drops the mark once the field is completed', () => {
  const { Catalog } = loadCatalog();
  const record = Catalog.normalizeCatalog(data).find((item) => item.id === 299);
  const text = Catalog.formatTestText(record);
  assert.match(text, /\[texto incompleto en la fuente\]/);
  assert.ok(!text.includes('**'));
  const completed = { ...record };
  for (const { key } of Catalog.incompleteFields(record)) completed[key] = `${record[key]} y texto completado.`;
  assert.equal(Catalog.incompleteFields(completed).length, 0);
});

function fakeDatabase(tests, version) {
  const calls = [];
  return {
    calls,
    countTests: async () => tests.length,
    getMeta: async () => version,
    getAllTests: async () => tests,
    replaceTests: async (list) => { calls.push(list.length); }
  };
}

test('never replaces a local catalog that differs from the previous official one', async () => {
  let fetched = false;
  const { Catalog } = loadCatalog(async () => { fetched = true; return { ok: true, json: async () => data }; });
  const edited = Catalog.normalizeCatalog(data);
  edited[0].obs_toma = 'Edición local';
  for (const version of ['ago2026-v2.1', 'ago2026-v2.2', 'respaldo-desconocido']) {
    const db = fakeDatabase(edited, version);
    const result = await Catalog.seedIfEmpty(db);
    assert.equal(result.updateAvailable, true);
    assert.deepEqual(db.calls, []);
  }
  assert.equal(fetched, false);
});

test('does nothing when the device already has the current version', async () => {
  const { Catalog } = loadCatalog();
  const db = fakeDatabase(Catalog.normalizeCatalog(data), Catalog.OFFICIAL_SOURCE_VERSION);
  const result = await Catalog.seedIfEmpty(db);
  assert.equal(result.updateAvailable, false);
  assert.deepEqual(db.calls, []);
});

test('OFFICIAL_FINGERPRINT matches data.json (cambiar data.json exige subir la versión)', async () => {
  const { Catalog } = loadCatalog();
  assert.equal(await Catalog.catalogFingerprint(Catalog.normalizeCatalog(data)), Catalog.OFFICIAL_FINGERPRINT);
});

test('search ranks code and name matches before matches in other fields', () => {
  const { Catalog } = loadCatalog();
  const tests = Catalog.normalizeCatalog(data);
  const rank = (query) => tests
    .map((record) => [Catalog.searchScore(record, query), record])
    .filter(([score]) => score >= 0)
    .sort((a, b) => b[0] - a[0])
    .map(([, record]) => record);
  assert.equal(rank('glucosa')[0].nombre, 'Glucosa');
  assert.equal(rank('PT')[0].codigo_digitacion, 'PT');
  assert.ok(rank('hemo')[0].nombre.toLowerCase().startsWith('hemo'));
  // Una o dos letras solo buscan en nombre y código.
  assert.ok(rank('pt').every((record) => /pt/i.test(`${record.nombre} ${record.codigo_digitacion}`)));
});

test('a download that never answers is aborted instead of hanging', async () => {
  // El reloj del contexto dispara de inmediato: comprueba que la descarga
  // recibe la señal de aborto y que el error llega traducido al usuario.
  const neverAnswers = (url, options) => new Promise((resolve, reject) => {
    const signal = options && options.signal;
    assert.ok(signal, 'la descarga debe enviar una señal de aborto');
    const fail = () => {
      const error = new Error('The operation was aborted.');
      error.name = 'AbortError';
      reject(error);
    };
    if (signal.aborted) fail(); else signal.addEventListener('abort', fail);
  });
  const { Catalog } = loadCatalog(neverAnswers, { immediateTimers: true });
  await assert.rejects(Catalog.seedIfEmpty(fakeDatabase([], null)), /tardó demasiado/);
});
