const request = require('supertest');
const AdmZip = require('adm-zip');
const Database = require('better-sqlite3');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filament-options-'));
const dbPath = path.join(tempDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.ADMIN_USER = 'testadmin';
process.env.ADMIN_PASS = 'testpass';
process.env.SHARED_AUTH_SECRET = '';
process.env.SHARED_AUTH_DOMAIN = '';

const { app, db } = require('../server');
const endpoint = '/api/filament-options';
const defaults = {
  types: ['PLA', 'PETG', 'ABS', 'ASA', 'TPU'],
  variants: ['Basic', 'Mat', 'Metal', 'Glow', 'Marble'],
};
const names = lists => ({
  types: lists.types.map(row => row.name),
  variants: lists.variants.map(row => row.name),
});

let admin;
let server;
let seed;

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  admin = request.agent(server);
  await admin.post('/login').send({ username: 'testadmin', password: 'testpass' }).expect(200);
  seed = db.prepare('SELECT * FROM filament_options').all();
});

beforeEach(() => {
  db.prepare("DELETE FROM settings WHERE key='publicViewEnabled'").run();
  db.prepare('DELETE FROM filaments').run();
  db.prepare('DELETE FROM filament_options').run();
  const insert = db.prepare('INSERT INTO filament_options (id, kind, name, sortOrder) VALUES (@id, @kind, @name, @sortOrder)');
  for (const row of seed) insert.run(row);
});

afterAll(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('seeds the old options in order', async () => {
  const { body } = await admin.get(endpoint).expect(200);
  expect(names(body)).toEqual(defaults);
});

test('exposes managed option names only while Public View is enabled', async () => {
  const guest = request(server);
  await admin.post(endpoint + '/types').send({ name: 'PC' }).expect(201);
  await admin.post(endpoint + '/variants').send({ name: 'Silk+' }).expect(201);
  await guest.get('/swatches').expect('Content-Type', /html/).expect(200);
  const disabled = { error: 'Public view disabled' };
  await guest.get('/api/public/settings').expect(403, disabled);
  await admin.put('/api/settings/publicViewEnabled').send({ value: true }).expect(200);
  await guest.get('/api/public/settings').expect(200, {
    rows: 3, types: [...defaults.types, 'PC'], variants: [...defaults.variants, 'Silk+'],
  });
  await admin.put('/api/settings/publicViewEnabled').send({ value: false }).expect(200);
  await guest.get('/api/public/settings').expect(403, disabled);
});

test('migrates an existing DB once, preserving filaments and saved options', () => {
  const oldPath = path.join(tempDir, 'old.db');
  const oldDb = new Database(oldPath);
  oldDb.exec(`
    CREATE TABLE filaments (id INTEGER PRIMARY KEY, type TEXT, variant TEXT);
    INSERT INTO filaments VALUES (1, 'PLA', 'HF');
  `);
  oldDb.close();
  process.env.DB_PATH = oldPath;
  try {
    jest.isolateModules(() => {
      const migrated = require('../db');
      expect(migrated.prepare('SELECT type, variant FROM filaments').get()).toEqual({ type: 'PLA', variant: 'HF' });
      const namesByKind = migrated.prepare('SELECT name FROM filament_options WHERE kind=? ORDER BY sortOrder').pluck();
      expect(namesByKind.all('type')).toEqual(defaults.types);
      expect(namesByKind.all('variant')).toEqual(defaults.variants);
      migrated.exec("DELETE FROM filament_options WHERE kind='type'; UPDATE filament_options SET name='Silk+' WHERE name='Metal'");
      migrated.close();
    });
    jest.isolateModules(() => {
      const reopened = require('../db');
      const namesByKind = reopened.prepare('SELECT name FROM filament_options WHERE kind=? ORDER BY sortOrder').pluck();
      expect(namesByKind.all('type')).toEqual([]);
      expect(namesByKind.all('variant')).toEqual(['Basic', 'Mat', 'Silk+', 'Glow', 'Marble']);
      reopened.close();
    });
  } finally {
    process.env.DB_PATH = dbPath;
  }
});

test('requires authentication for every management route', async () => {
  const guest = request(server);
  await guest.get(endpoint).expect(401);
  await guest.post(endpoint + '/variants').send({ name: 'Silk+' }).expect(401);
  await guest.patch(endpoint + '/variants/1').send({ name: 'Silk+' }).expect(401);
  await guest.patch(endpoint + '/variants/1').send({ direction: 'up' }).expect(401);
  await guest.delete(endpoint + '/variants/1').expect(401);
  await guest.post('/api/public/settings').send({ variants: [] }).expect(401);
});

test('adds, validates, reorders, renames and deletes options', async () => {
  await admin.post(endpoint + '/types').send({ name: '  ' }).expect(400);
  await admin.post(endpoint + '/types').send({ name: 'pla' }).expect(409);
  await admin.post(endpoint + '/brands').send({ name: 'Bambu Lab' }).expect(404);
  const addedType = await admin.post(endpoint + '/types').send({ name: ' pc ' }).expect(201);
  expect(names(addedType.body).types).toEqual([...defaults.types, 'PC']);
  const addedVariant = await admin.post(endpoint + '/variants').send({ name: ' Silk+ ' }).expect(201);
  const { id } = addedVariant.body.variants.at(-1);
  expect(names(addedVariant.body).variants).toEqual([...defaults.variants, 'Silk+']);

  const url = endpoint + '/variants/' + id;
  await admin.patch(url).send({ name: 'basic' }).expect(409);
  const moved = await admin.patch(url).send({ direction: 'up' }).expect(200);
  expect(names(moved.body).variants).toEqual(['Basic', 'Mat', 'Metal', 'Glow', 'Silk+', 'Marble']);
  const renamed = await admin.patch(url).send({ name: 'Silk Plus' }).expect(200);
  expect(names(renamed.body).variants).toEqual(['Basic', 'Mat', 'Metal', 'Glow', 'Silk Plus', 'Marble']);
  const removed = await admin.delete(url).expect(200);
  expect(names(removed.body).variants).toEqual(defaults.variants);
  await admin.delete(url).expect(404);
});

test('propagates both renames and refuses deletion with the filament count', async () => {
  await admin.post('/api/filaments').send({ brand: 'Bambu Lab', type: 'PLA', variant: 'Basic' }).expect(201);
  await admin.post('/api/filaments').send({ brand: 'Bambu Lab', type: 'PLA', variant: 'basic' }).expect(201);
  const { body } = await admin.get(endpoint).expect(200);
  const typeUrl = endpoint + '/types/' + body.types[0].id;
  const variantUrl = endpoint + '/variants/' + body.variants[0].id;
  await admin.patch(typeUrl).send({ name: 'PLA+' }).expect(200);
  await admin.patch(variantUrl).send({ name: 'Silk+' }).expect(200);
  await admin.delete(typeUrl).expect(409, { error: '"PLA+" is used by 2 filaments.' });
  await admin.delete(variantUrl).expect(409, { error: '"Silk+" is used by 2 filaments.' });
  const filaments = await admin.get('/api/filaments').expect(200);
  expect(filaments.body.map(({ type, variant }) => ({ type, variant })))
    .toEqual(Array(2).fill({ type: 'PLA+', variant: 'Silk+' }));
});

test.each([
  ['type', 'types', 'PC', 'PC Plus'],
  ['variant', 'variants', 'Silk+', 'Silk Plus'],
])('rejects stale %s on edit after rename and on add after deletion', async (kind, list, original, renamed) => {
  const { body: options } = await admin.post(`${endpoint}/${list}`).send({ name: original }).expect(201);
  const { id, name } = options[list].at(-1);
  const optionUrl = `${endpoint}/${list}/${id}`;
  const stale = { brand: 'Bambu Lab', [kind]: name };
  const { body: filament } = await admin.post('/api/filaments').send(stale).expect(201);
  const filamentUrl = `/api/filaments/${filament.id}`;
  const { body: renamedOptions } = await admin.patch(optionUrl).send({ name: renamed }).expect(200);
  const currentName = renamedOptions[list].at(-1).name;
  await admin.put(filamentUrl).send({ ...stale, colorName: 'Black' }).expect(400);
  const { body: rows } = await admin.get('/api/filaments').expect(200);
  expect(rows).toEqual([expect.objectContaining({ [kind]: currentName, colorName: '' })]);

  await admin.delete(filamentUrl).expect(204);
  await admin.delete(optionUrl).expect(200);
  await admin.post('/api/filaments').send({ ...stale, [kind]: currentName }).expect(400);
  await admin.get('/api/filaments').expect(200, []);
});

test('preserves unchanged legacy options and validates changed options independently', async () => {
  const legacy = { brand: 'Bambu Lab', type: ' old  type ', variant: 'HF  Matte' };
  const { lastInsertRowid: id } = db.prepare(`
    INSERT INTO filaments (brand, colorName, type, variant, inStock, colorR, colorG, colorB, colorHex)
    VALUES (@brand, '', @type, @variant, 1, 255, 255, 255, '#ffffff')
  `).run(legacy);
  const url = `/api/filaments/${id}`;
  const { body: unchanged } = await admin.put(url).send({ ...legacy, colorName: 'Black' }).expect(200);
  expect(unchanged).toEqual(expect.objectContaining({ ...legacy, colorName: 'Black' }));
  await admin.put(url).send({ ...legacy, type: ' old type ' }).expect(400);
  await admin.put(url).send({ ...legacy, variant: 'HF Matte' }).expect(400);
  const { body: updated } = await admin.put(url).send({ ...legacy, variant: 'mat' }).expect(200);
  expect(updated).toEqual(expect.objectContaining({ type: legacy.type, variant: 'Mat' }));
});

test('preserves internal whitespace when storing, renaming and deleting managed options', async () => {
  const { body: added } = await admin.post(endpoint + '/variants').send({ name: ' Silk  Matte ' }).expect(201);
  const { id, name } = added.variants.at(-1);
  expect(name).toBe('Silk  Matte');
  await admin.post('/api/filaments').send({ variant: 'Silk Matte' }).expect(400);
  const { body: filament } = await admin.post('/api/filaments').send({ variant: name }).expect(201);
  expect(filament.variant).toBe(name);
  const url = `${endpoint}/variants/${id}`;
  await admin.delete(url).expect(409, { error: '"Silk  Matte" is used by 1 filament.' });
  await admin.patch(url).send({ name: ' Satin  Matte ' }).expect(200);
  const { body: rows } = await admin.get('/api/filaments').expect(200);
  expect(rows).toEqual([expect.objectContaining({ variant: 'Satin  Matte' })]);
  await admin.delete(url).expect(409, { error: '"Satin  Matte" is used by 1 filament.' });
});

function uploadZip(zip) {
  return admin.post('/api/import').attach('backup', zip.toBuffer(), 'backup.zip');
}

test('round-trips both ordered lists and filaments in a ZIP backup', async () => {
  await admin.post(endpoint + '/types').send({ name: 'PC' }).expect(201);
  const created = await admin.post(endpoint + '/variants').send({ name: 'Silk  Matte' }).expect(201);
  const url = endpoint + '/variants/' + created.body.variants.at(-1).id;
  const moved = await admin.patch(url).send({ direction: 'up' }).expect(200);
  await admin.post('/api/filaments').send({ brand: 'Bambu Lab', type: 'PC', variant: 'Silk  Matte' }).expect(201);
  const result = await admin.get('/api/export').buffer(true)
    .parse((res, callback) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
      res.on('error', callback);
    }).expect(200);
  const zip = new AdmZip(result.body);
  expect(JSON.parse(zip.readAsText('filament-options.json'))).toEqual(names(moved.body));

  await admin.patch(url).send({ name: 'Silk Plus' }).expect(200);
  await admin.post(endpoint + '/types').send({ name: 'PCTG' }).expect(201);
  await uploadZip(zip).expect(200);
  const { body } = await admin.get(endpoint).expect(200);
  expect(names(body)).toEqual(names(moved.body));
  const filaments = await admin.get('/api/filaments').expect(200);
  expect(filaments.body).toEqual([expect.objectContaining({ brand: 'Bambu Lab', type: 'PC', variant: 'Silk  Matte' })]);
});

test.each(['ZIP', 'JSON'])('imports legacy %s backups and keeps seeded lists', async format => {
  const data = [
    { brand: 'Bambu Lab', type: 'PLA', variant: 'HF' },
    { brand: 'Bambu Lab', colorName: 'Empty fields', type: '', variant: '' },
    { brand: 'Bambu Lab', colorName: 'Missing fields' },
  ];
  if (format === 'ZIP') {
    const zip = new AdmZip();
    zip.addFile('filaments.json', Buffer.from(JSON.stringify(data)));
    await uploadZip(zip).expect(200);
  } else {
    await admin.post('/api/import').send(data).expect(200);
  }
  const { body } = await admin.get(endpoint).expect(200);
  expect(names(body)).toEqual(defaults);
  const filaments = await admin.get('/api/filaments').expect(200);
  expect(filaments.body).toEqual([
    expect.objectContaining(data[0]),
    expect.objectContaining({ ...data[1], type: 'PLA', variant: 'Basic' }),
    expect.objectContaining({ ...data[2], type: 'PLA', variant: 'Basic' }),
  ]);
});

test('rejects invalid backup lists before replacing existing data', async () => {
  await admin.post('/api/filaments').send({ brand: 'Bambu Lab' }).expect(201);
  const zip = new AdmZip();
  zip.addFile('filaments.json', Buffer.from('[]'));
  zip.addFile('filament-options.json', Buffer.from(JSON.stringify({ types: ['PLA', 'pla'], variants: [] })));
  await uploadZip(zip).expect(400, { error: 'Invalid filament-options.json' });
  const { body } = await admin.get(endpoint).expect(200);
  expect(names(body)).toEqual(defaults);
  const filaments = await admin.get('/api/filaments').expect(200);
  expect(filaments.body).toHaveLength(1);
});
