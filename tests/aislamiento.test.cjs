'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('uses storage names and an install identity different from the original site', () => {
  const db = read('js/db.js');
  assert.match(db, /DB_NAME = 'ofertanalisis_central_db'/);
  assert.match(db, /SYNC_CHANNEL = 'ofertanalisis-central-sync'/);
  const manifest = JSON.parse(read('manifest.json'));
  const identity = new URL(manifest.id, 'https://luiszunigaanchia-droid.github.io').href;
  assert.equal(identity, 'https://luiszunigaanchia-droid.github.io/Oferta-Analisis-HSJD-central/');
});

test('activation only deletes older caches of this copy', async () => {
  const listeners = new Map();
  const deleted = [];
  const self = {
    location: { origin: 'https://example.test' },
    registration: { scope: 'https://example.test/copy/' },
    clients: { claim: async () => {} },
    addEventListener: (type, callback) => listeners.set(type, callback)
  };
  const caches = {
    keys: async () => [
      'oferta-analisis2-preanalitica-v7.0.2', 'oferta-analisis2-preanalitica-v7.0.3',
      'preanalitica-v1', 'oferta-correcciones-preanalitica-v7.6.0', 'oferta-central-preanalitica-v0'
    ],
    delete: async (key) => { deleted.push(key); return true; }
  };
  vm.runInNewContext(read('sw.js'), { self, caches, URL });
  let activation;
  listeners.get('activate')({ waitUntil: (promise) => { activation = promise; } });
  await activation;
  assert.deepEqual(deleted, ['oferta-central-preanalitica-v0']);
});

test('el cierre por fondo ignora las activaciones de teclado', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
  const handler = source.slice(source.indexOf("dialog.addEventListener('click'"));
  assert.match(handler.slice(0, 400), /event\.target !== dialog \|\| event\.detail === 0/);
});

test('no queda rastro del directorio de centros', () => {
  const PROHIBIDO = /centerSelector|centerDialog|directorio_centros|estado_clasificacion|unidades_ejecutoras|getAuthTagInfo|normalizeCenters|STORE_CENTERS|referralPublished/;
  for (const file of ['js/app.js', 'js/catalog.js', 'js/db.js', 'index.html', 'sw.js', 'styles.css']) {
    assert.ok(!PROHIBIDO.test(read(file)), file);
  }
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'config')), 'la carpeta config no debe existir');
});
