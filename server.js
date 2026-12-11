require('dotenv').config();
const express = require('express');
const crypto  = require('crypto');
const path    = require('path');
const fs      = require('fs');
const multer  = require('multer');
const AdmZip  = require('adm-zip');
const db = require('./db');
const sharedAuth = require('./shared-auth');
const { readReleaseInfo } = require('./lib/release-info');

const deployInfo = readReleaseInfo(__dirname);

const app = express();
app.use(express.json());

// --- Uploads directory ---
const uploadsDir = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

// --- Multer: pattern image upload (memory storage — file written manually in the route handler) ---
const uploadPattern = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Images only'));
    cb(null, true);
  }
});

// --- Multer: gallery image upload — same constraints, larger limit for multiple files ---
const uploadGallery = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Images only'));
    cb(null, true);
  }
});

// Gallery directory (per-filament subdirs created on first upload).
const galleryDir = path.join(uploadsDir, 'filaments');
fs.mkdirSync(galleryDir, { recursive: true });

// --- Multer: ZIP backup import ---
const uploadZip = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

// --- Session store ---
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days in ms

function parseCookieToken(req) {
  const raw = req.headers.cookie ?? '';
  const match = raw.match(/(?:^|;\s*)fm_session=([^;]+)/);
  return match ? match[1] : null;
}

function isValidSession(token) {
  const row = db.prepare('SELECT expiresAt FROM sessions WHERE token=?').get(token);
  if (!row) return false;
  if (Date.now() > row.expiresAt) { db.prepare('DELETE FROM sessions WHERE token=?').run(token); return false; }
  return true;
}

// --- DB health probe (no auth, no session). Runs SELECT 1 on the real DB
// connection, so a broken native module (better-sqlite3 built for another Node)
// shows up here. Never leaks error details.
app.get('/health', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  } catch (_e) {
    res.status(503).json({ ok: false, error: 'db' });
  }
});

// --- Auth routes (bypass middleware) ---
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', (req, res) => {
  const { username, password } = req.body ?? {};
  if (username === process.env.ADMIN_USER && password === process.env.ADMIN_PASS) {
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions (token, expiresAt) VALUES (?,?)').run(token, Date.now() + SESSION_TTL);
    const cookies = [`fm_session=${token}; HttpOnly; Path=/; Max-Age=604800`];
    const sharedCookie = sharedAuth.createSharedCookie(username);
    if (sharedCookie) cookies.push(sharedCookie);
    res.setHeader('Set-Cookie', cookies);
    return res.json({ ok: true });
  }
  res.status(401).json({ ok: false });
});

app.get('/logout', (req, res) => {
  const token = parseCookieToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(token);
  const cookies = ['fm_session=; HttpOnly; Path=/; Max-Age=0'];
  const clearShared = sharedAuth.clearSharedCookie();
  if (clearShared) cookies.push(clearShared);
  res.setHeader('Set-Cookie', cookies);
  res.redirect('/login');
});

// Lightweight auth probe so public pages can detect whether they should
// show admin affordances (upload buttons, edit, etc.). Always returns 200.
// Mirrors the auth middleware: a valid local session OR a valid shared SSO
// token both count as logged-in.
app.get('/api/whoami', (req, res) => {
  const token = parseCookieToken(req);
  const localOk = token && isValidSession(token);
  const sharedOk = sharedAuth.validateSharedToken(req);
  res.json({ loggedIn: !!(localOk || sharedOk) });
});

// --- Public routes (no auth required) ---
app.get('/swatches', (req, res) => {
  res.sendFile('swatches.html', { root: path.join(__dirname, 'public') });
});

// Filament detail page — same shell for both private (auth via cookie) and
// public (anonymous, only available if public view is enabled). The page's
// JS picks the right API endpoint based on /api/config.
app.get(/^\/filament\/(\d+)$/, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'filament.html'));
});

// Customer-specific public page — anonymous, slug-based.
app.get(/^\/c\/([a-z0-9-]+)$/, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'customer-page.html'));
});

function requirePublicView(_req, res, next) {
  const enabledRow = db.prepare('SELECT value FROM settings WHERE key=?').get('publicViewEnabled');
  let enabled = false;
  try { enabled = JSON.parse(enabledRow?.value); } catch {}
  if (!enabled) return res.status(403).json({ error: 'Public view disabled' });
  next();
}

app.get('/api/public/settings', requirePublicView, (req, res) => {
  const rowsRow = db.prepare('SELECT value FROM settings WHERE key=?').get('rows');
  let rows = 3; // default
  try { const v = JSON.parse(rowsRow?.value); if (Number.isInteger(v) && v >= 1) rows = v; } catch {}
  res.json({ rows, ...optionNames() });
});

app.get('/api/public/filaments', requirePublicView, (req, res) => {
  const stockRow = db.prepare('SELECT value FROM settings WHERE key=?').get('publicViewInStockOnly');
  let inStockOnly = false;
  try { inStockOnly = JSON.parse(stockRow?.value); } catch {}

  const rows = inStockOnly
    ? db.prepare('SELECT * FROM filaments WHERE inStock=1').all()
    : db.prepare('SELECT * FROM filaments').all();
  res.json(rows.map(toClient));
});

// Public detail (anonymous read of one filament + its gallery)
app.get('/api/public/filament/:id', requirePublicView, (req, res) => {
  const row = db.prepare('SELECT * FROM filaments WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json(null);
  const imgs = db.prepare(
    'SELECT id, filamentId, filename, caption, sortOrder, createdAt FROM filament_images WHERE filamentId=? ORDER BY sortOrder ASC, id ASC'
  ).all(req.params.id);
  res.json({ ...toClient(row), images: imgs.map(r => ({ ...r, url: `/uploads/filaments/${r.filamentId}/${r.filename}` })) });
});

// Public read of a single customer page by slug (anonymous).
app.get('/api/public/customer-pages/:slug', requirePublicView, (req, res) => {
  const row = db.prepare('SELECT * FROM customer_pages WHERE slug=?').get(req.params.slug);
  if (!row) return res.status(404).json(null);
  let ids = []; try { ids = JSON.parse(row.filamentIds); } catch {}
  const allFilaments = db.prepare('SELECT * FROM filaments').all().map(toClient);
  const selected = (Array.isArray(ids) ? ids : [])
    .map(id => allFilaments.find(f => f.id === id))
    .filter(Boolean);
  const others = row.showAllOthers
    ? allFilaments.filter(f => !ids.includes(f.id))
    : [];
  res.json({
    id: row.id, slug: row.slug, customerName: row.customerName,
    filamentIds: ids, showAllOthers: !!row.showAllOthers,
    selected, others,
  });
});

// --- Serve uploaded pattern images publicly (needed for /swatches page) ---
app.use('/uploads', express.static(uploadsDir));

// --- Session auth middleware ---
app.use((req, res, next) => {
  if (['/favicon.svg', '/manifest.json', '/sw.js', '/apple-touch-icon.png', '/api/config', '/api/whoami', '/heic2any.min.js'].includes(req.path)) return next();
  const token = parseCookieToken(req);
  if (token && isValidSession(token)) return next();
  if (sharedAuth.validateSharedToken(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  res.redirect('/login');
});

app.use(express.static('public'));

// --- Filaments ---
app.get('/api/filaments', (req, res) => {
  const rows = db.prepare('SELECT * FROM filaments').all();
  res.json(rows.map(toClient));
});

const findFilamentOption = db.prepare('SELECT name FROM filament_options WHERE kind=? AND name=?');
const getFilament = db.prepare('SELECT * FROM filaments WHERE id=?');

function resolveFilamentOptions(filament, existing) {
  for (const kind of ['type', 'variant']) {
    if (filament[kind] === existing?.[kind]) continue;
    const option = findFilamentOption.get(kind, filament[kind]);
    if (!option) return { error: `Unknown filament ${kind}. Select a current ${kind} and try again.` };
    filament[kind] = option.name;
  }
}

const createFilament = db.transaction(body => {
  const f = fromBody(body);
  const error = resolveFilamentOptions(f);
  if (error) return error;
  const result = db.prepare(
    'INSERT INTO filaments (brand, colorName, type, variant, inStock, colorR, colorG, colorB, colorHex) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(f.brand, f.colorName, f.type, f.variant, f.inStock, f.colorR, f.colorG, f.colorB, f.colorHex);
  return { row: { id: result.lastInsertRowid, ...f, patternImage: null } };
});

const updateFilament = db.transaction((id, body) => {
  const existing = getFilament.get(id);
  if (!existing) return {};
  const f = fromBody(body);
  const error = resolveFilamentOptions(f, existing);
  if (error) return error;
  db.prepare(
    'UPDATE filaments SET brand=?, colorName=?, type=?, variant=?, inStock=?, colorR=?, colorG=?, colorB=?, colorHex=? WHERE id=?'
  ).run(f.brand, f.colorName, f.type, f.variant, f.inStock, f.colorR, f.colorG, f.colorB, f.colorHex, id);
  return { row: getFilament.get(id) };
});

app.post('/api/filaments', (req, res) => {
  const { row, error } = createFilament.immediate(req.body);
  if (error) return res.status(400).json({ error });
  res.status(201).json(toClient(row));
});

app.put('/api/filaments/:id', (req, res) => {
  const { row, error } = updateFilament.immediate(req.params.id, req.body);
  if (error) return res.status(400).json({ error });
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(toClient(row));
});

// Narrow stock toggle — flips only the inStock flag. Used by the context-menu
// quick-toggle so a stale frontend cache can't accidentally overwrite other
// fields with a full PUT.
app.patch('/api/filaments/:id/stock', (req, res) => {
  const { inStock } = req.body || {};
  if (typeof inStock !== 'boolean') {
    return res.status(400).json({ error: 'inStock (boolean) is required' });
  }
  const existing = db.prepare('SELECT id FROM filaments WHERE id=?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE filaments SET inStock=? WHERE id=?').run(inStock ? 1 : 0, req.params.id);
  const row = db.prepare('SELECT * FROM filaments WHERE id=?').get(req.params.id);
  res.json(toClient(row));
});

app.delete('/api/filaments/:id', (req, res) => {
  const row = db.prepare('SELECT patternImage FROM filaments WHERE id=?').get(req.params.id);
  if (row?.patternImage) {
    try { fs.unlinkSync(path.join(uploadsDir, row.patternImage)); } catch {}
  }
  db.prepare('DELETE FROM filaments WHERE id=?').run(req.params.id);
  res.status(204).end();
});

// --- Pattern image ---
app.post('/api/filaments/:id/pattern', uploadPattern.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const row = db.prepare('SELECT patternImage FROM filaments WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  // Delete old pattern file if one exists
  if (row.patternImage) {
    try { fs.unlinkSync(path.join(uploadsDir, row.patternImage)); } catch {}
  }
  const ext = path.extname(req.file.originalname).toLowerCase() || '.png';
  const filename = `pattern_${req.params.id}${ext}`;
  fs.writeFileSync(path.join(uploadsDir, filename), req.file.buffer);
  db.prepare('UPDATE filaments SET patternImage=? WHERE id=?').run(filename, req.params.id);
  res.json({ patternImage: filename });
});

app.delete('/api/filaments/:id/pattern', (req, res) => {
  const row = db.prepare('SELECT patternImage FROM filaments WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (row.patternImage) {
    try { fs.unlinkSync(path.join(uploadsDir, row.patternImage)); } catch {}
    db.prepare('UPDATE filaments SET patternImage=NULL WHERE id=?').run(req.params.id);
  }
  res.status(204).end();
});

// --- Per-filament gallery images ---
function imageUrl(row) {
  return `/uploads/filaments/${row.filamentId}/${row.filename}`;
}

app.get('/api/filaments/:id/images', (req, res) => {
  const rows = db.prepare(
    'SELECT id, filamentId, filename, caption, sortOrder, createdAt FROM filament_images WHERE filamentId=? ORDER BY sortOrder ASC, id ASC'
  ).all(req.params.id);
  res.json(rows.map(r => ({ ...r, url: imageUrl(r) })));
});

app.post('/api/filaments/:id/images', uploadGallery.array('images', 12), (req, res) => {
  if (!req.files?.length) return res.status(400).json({ error: 'No files uploaded' });
  const filament = db.prepare('SELECT id FROM filaments WHERE id=?').get(req.params.id);
  if (!filament) return res.status(404).json({ error: 'Filament not found' });

  const dir = path.join(galleryDir, String(req.params.id));
  fs.mkdirSync(dir, { recursive: true });

  const lastSort = db.prepare('SELECT COALESCE(MAX(sortOrder), -1) AS m FROM filament_images WHERE filamentId=?')
    .get(req.params.id).m;

  const insert = db.prepare(
    'INSERT INTO filament_images (filamentId, filename, caption, sortOrder, createdAt) VALUES (?,?,?,?,?)'
  );
  const created = [];
  let order = lastSort + 1;
  for (const file of req.files) {
    // Always store as .jpg — the client converts HEIC/PNG before upload.
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
    const filename = `${crypto.randomBytes(8).toString('hex')}${safeExt}`;
    fs.writeFileSync(path.join(dir, filename), file.buffer);
    const result = insert.run(req.params.id, filename, null, order++, Date.now());
    created.push({
      id: result.lastInsertRowid,
      filamentId: Number(req.params.id),
      filename,
      caption: null,
      sortOrder: order - 1,
      createdAt: Date.now(),
      url: `/uploads/filaments/${req.params.id}/${filename}`,
    });
  }
  res.status(201).json(created);
});

app.patch('/api/filaments/:fid/images/:iid', (req, res) => {
  const { caption, sortOrder } = req.body || {};
  const fields = [];
  const values = [];
  if (caption !== undefined)   { fields.push('caption=?');   values.push(caption); }
  if (sortOrder !== undefined) { fields.push('sortOrder=?'); values.push(sortOrder); }
  if (!fields.length) return res.status(400).json({ error: 'No editable fields' });
  values.push(req.params.iid, req.params.fid);
  db.prepare(`UPDATE filament_images SET ${fields.join(', ')} WHERE id=? AND filamentId=?`).run(...values);
  res.json({ ok: true });
});

app.delete('/api/filaments/:fid/images/:iid', (req, res) => {
  const row = db.prepare('SELECT filename FROM filament_images WHERE id=? AND filamentId=?')
    .get(req.params.iid, req.params.fid);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try { fs.unlinkSync(path.join(galleryDir, String(req.params.fid), row.filename)); } catch {}
  db.prepare('DELETE FROM filament_images WHERE id=? AND filamentId=?').run(req.params.iid, req.params.fid);
  res.status(204).end();
});

// --- Customer pages (admin CRUD — auth-gated; public read-by-slug is below) ---
function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'customer';
}
function uniqueSlug(base) {
  let slug = base;
  let n = 1;
  while (db.prepare('SELECT 1 FROM customer_pages WHERE slug=?').get(slug)) {
    n++;
    slug = `${base}-${n}`;
  }
  return slug;
}
function customerPageToClient(row) {
  if (!row) return null;
  let ids = [];
  try { ids = JSON.parse(row.filamentIds); } catch {}
  return {
    id: row.id,
    slug: row.slug,
    customerName: row.customerName,
    filamentIds: Array.isArray(ids) ? ids : [],
    showAllOthers: !!row.showAllOthers,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    url: `/c/${row.slug}`,
  };
}

app.get('/api/customer-pages', (req, res) => {
  const rows = db.prepare('SELECT * FROM customer_pages ORDER BY updatedAt DESC').all();
  res.json(rows.map(customerPageToClient));
});

app.post('/api/customer-pages', (req, res) => {
  const { customerName, filamentIds, showAllOthers, slug } = req.body || {};
  if (!customerName?.trim()) return res.status(400).json({ error: 'customerName required' });
  const baseSlug = slug?.trim() ? slugify(slug) : slugify(customerName);
  const finalSlug = uniqueSlug(baseSlug);
  const now = Date.now();
  const result = db.prepare(
    'INSERT INTO customer_pages (slug, customerName, filamentIds, showAllOthers, createdAt, updatedAt) VALUES (?,?,?,?,?,?)'
  ).run(finalSlug, customerName.trim(), JSON.stringify(filamentIds || []), showAllOthers ? 1 : 0, now, now);
  res.status(201).json(customerPageToClient(db.prepare('SELECT * FROM customer_pages WHERE id=?').get(result.lastInsertRowid)));
});

app.put('/api/customer-pages/:id', (req, res) => {
  const { customerName, filamentIds, showAllOthers } = req.body || {};
  const existing = db.prepare('SELECT * FROM customer_pages WHERE id=?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  db.prepare(
    'UPDATE customer_pages SET customerName=?, filamentIds=?, showAllOthers=?, updatedAt=? WHERE id=?'
  ).run(
    customerName?.trim() || existing.customerName,
    JSON.stringify(filamentIds || []),
    showAllOthers ? 1 : 0,
    Date.now(),
    req.params.id,
  );
  res.json(customerPageToClient(db.prepare('SELECT * FROM customer_pages WHERE id=?').get(req.params.id)));
});

app.delete('/api/customer-pages/:id', (req, res) => {
  db.prepare('DELETE FROM customer_pages WHERE id=?').run(req.params.id);
  res.status(204).end();
});


// --- Filament types and variants ---
const optionKinds = { types: 'type', variants: 'variant' };
const selectOptions = db.prepare('SELECT id, name, sortOrder FROM filament_options WHERE kind=? ORDER BY sortOrder');
const selectOption = db.prepare('SELECT id, name, sortOrder FROM filament_options WHERE kind=? AND id=?');
const insertOption = db.prepare('INSERT INTO filament_options (kind, name, sortOrder) VALUES (?, ?, ?)');

function optionLists() {
  return { types: selectOptions.all('type'), variants: selectOptions.all('variant') };
}

function optionNames() {
  const { types, variants } = optionLists();
  return { types: types.map(row => row.name), variants: variants.map(row => row.name) };
}

function optionName(kind, value) {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  return kind === 'type' ? value.trim().toUpperCase() : value.trim();
}

function mutateOptions(operation) {
  const mutate = db.transaction(req => {
    const { list, id } = req.params;
    if (!Object.hasOwn(optionKinds, list)) return { status: 404, message: 'List not found.' };
    const kind = optionKinds[list];
    const option = id === undefined ? null : selectOption.get(kind, id);
    if (id !== undefined && !option) return { status: 404, message: 'Option not found.' };
    return operation(kind, req.body, option);
  });
  return (req, res) => {
    try {
      const error = mutate.immediate(req);
      if (error) return res.status(error.status).json({ error: error.message });
      res.status(req.method === 'POST' ? 201 : 200).json(optionLists());
    } catch (error) {
      if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
      res.status(409).json({ error: 'That name already exists.' });
    }
  };
}

app.get('/api/filament-options', (_req, res) => res.json(optionLists()));

app.post('/api/filament-options/:list', mutateOptions((kind, body) => {
  const name = optionName(kind, body?.name);
  if (!name) return { status: 400, message: 'Enter a name.' };
  const last = selectOptions.all(kind).at(-1);
  insertOption.run(kind, name, last ? last.sortOrder + 1 : 0);
}));

app.patch('/api/filament-options/:list/:id', mutateOptions((kind, body, option) => {
  const { name: value, direction } = body || {};
  if (direction === 'up' || direction === 'down') {
    const list = selectOptions.all(kind);
    const index = list.findIndex(row => row.id === option.id);
    const neighbor = list[index + (direction === 'up' ? -1 : 1)];
    if (neighbor) {
      const setOrder = db.prepare('UPDATE filament_options SET sortOrder=? WHERE id=?');
      setOrder.run(neighbor.sortOrder, option.id);
      setOrder.run(option.sortOrder, neighbor.id);
    }
    return;
  }
  const name = optionName(kind, value);
  if (!name) return { status: 400, message: 'Enter a name.' };
  db.prepare('UPDATE filament_options SET name=? WHERE id=?').run(name, option.id);
  db.prepare(`UPDATE filaments SET ${kind}=? WHERE ${kind}=? COLLATE NOCASE`).run(name, option.name);
}));

app.delete('/api/filament-options/:list/:id', mutateOptions((kind, _body, option) => {
  const { count } = db.prepare(`SELECT COUNT(*) AS count FROM filaments WHERE ${kind}=? COLLATE NOCASE`).get(option.name);
  if (count) return { status: 409, message: `"${option.name}" is used by ${count} filament${count === 1 ? '' : 's'}.` };
  db.prepare('DELETE FROM filament_options WHERE id=?').run(option.id);
}));

// --- Settings ---
app.get('/api/settings/:key', (req, res) => {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(req.params.key);
  if (!row) return res.status(404).json(null);
  let value = row.value;
  try { value = JSON.parse(value); } catch {}
  res.json({ key: req.params.key, value });
});

app.put('/api/settings/:key', (req, res) => {
  const { value } = req.body;
  const stored = JSON.stringify(value);
  db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(req.params.key, stored);
  res.json({ key: req.params.key, value });
});

// --- Export (ZIP with filaments.json + pattern images) ---
app.get('/api/export', (req, res) => {
  const rows = db.prepare('SELECT * FROM filaments').all();
  const zip = new AdmZip();
  zip.addFile('filaments.json', Buffer.from(JSON.stringify(rows.map(toClient), null, 2)));
  zip.addFile('filament-options.json', Buffer.from(JSON.stringify(optionNames(), null, 2)));
  for (const row of rows) {
    if (row.patternImage) {
      const filePath = path.join(uploadsDir, row.patternImage);
      if (fs.existsSync(filePath)) zip.addLocalFile(filePath, 'uploads');
    }
  }
  const date = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Disposition', `attachment; filename="filaments-backup-${date}.zip"`);
  res.setHeader('Content-Type', 'application/zip');
  res.send(zip.toBuffer());
});

// --- Import (ZIP with images, or legacy JSON body) ---
app.post('/api/import', uploadZip.single('backup'), (req, res) => {
  let data;
  let options;
  if (req.file) {
    // ZIP import
    let zip;
    try { zip = new AdmZip(req.file.buffer); } catch { return res.status(400).json({ error: 'Invalid ZIP file' }); }
    const jsonEntry = zip.getEntry('filaments.json');
    if (!jsonEntry) return res.status(400).json({ error: 'Missing filaments.json in ZIP' });
    try { data = JSON.parse(jsonEntry.getData().toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid filaments.json' }); }
    if (!Array.isArray(data)) return res.status(400).json({ error: 'Invalid filaments.json' });
    const optionsEntry = zip.getEntry('filament-options.json');
    if (optionsEntry) {
      try {
        const lists = JSON.parse(optionsEntry.getData().toString('utf8'));
        options = Object.entries(optionKinds).map(([key, kind]) => {
          const names = lists[key].map(value => optionName(kind, value));
          // SQLite NOCASE folds ASCII letters.
          const unique = new Set(names.map(name => name.replace(/[A-Z]/g, c => c.toLowerCase())));
          if (names.includes('') || unique.size !== names.length) throw new Error('Invalid list');
          return [kind, names];
        });
      } catch {
        return res.status(400).json({ error: 'Invalid filament-options.json' });
      }
    }
    // Extract images
    for (const entry of zip.getEntries()) {
      if (entry.entryName.startsWith('uploads/') && !entry.isDirectory) {
        const filename = path.basename(entry.entryName);
        fs.writeFileSync(path.join(uploadsDir, filename), entry.getData());
      }
    }
  } else {
    // Legacy JSON body
    data = req.body;
    if (!Array.isArray(data)) return res.status(400).json({ error: 'Expected an array' });
  }
  db.transaction(() => {
    // Delete existing pattern files before clearing DB
    const existing = db.prepare('SELECT patternImage FROM filaments').all();
    for (const row of existing) {
      if (row.patternImage) try { fs.unlinkSync(path.join(uploadsDir, row.patternImage)); } catch {}
    }
    db.prepare('DELETE FROM filaments').run();
    if (options) {
      db.prepare('DELETE FROM filament_options').run();
      for (const [kind, names] of options) {
        names.forEach((name, index) => insertOption.run(kind, name, index));
      }
    }
    for (const item of data) {
      const f = fromBody({ ...item, type: item.type || 'PLA', variant: item.variant || 'Basic' });
      const patternImage = item.patternImage || null;
      db.prepare(
        'INSERT INTO filaments (brand, colorName, type, variant, inStock, colorR, colorG, colorB, colorHex, patternImage) VALUES (?,?,?,?,?,?,?,?,?,?)'
      ).run(f.brand, f.colorName, f.type.toUpperCase(), f.variant, f.inStock, f.colorR, f.colorG, f.colorB, f.colorHex, patternImage);
    }
  })();
  res.json({ ok: true });
});

// --- Helpers ---
function fromBody(body) {
  const colorR = body.colorR ?? body.colorRGB?.r ?? 255;
  const colorG = body.colorG ?? body.colorRGB?.g ?? 255;
  const colorB = body.colorB ?? body.colorRGB?.b ?? 255;
  const colorHex = body.colorHex ?? rgbToHex(colorR, colorG, colorB);
  return {
    brand:     (body.brand     || '').toString(),
    colorName: (body.colorName || '').toString(),
    type:      (body.type      ?? 'PLA').toString(),
    variant:   (body.variant   ?? 'Basic').toString(),
    inStock:   body.inStock ? 1 : 0,
    colorR:    Number(colorR),
    colorG:    Number(colorG),
    colorB:    Number(colorB),
    colorHex,
  };
}

function toClient(row) {
  return {
    id:           row.id,
    brand:        row.brand,
    colorName:    row.colorName,
    type:         row.type,
    variant:      row.variant,
    inStock:      !!row.inStock,
    colorRGB:     { r: row.colorR, g: row.colorG, b: row.colorB },
    colorHex:     row.colorHex,
    patternImage: row.patternImage || null,
  };
}

function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(v => Number(v).toString(16).padStart(2, '0')).join('');
}

// --- Config & discovery ---
app.get('/api/config', (_req, res) => {
  res.json({
    version: require('./package.json').version,
    appName: 'Filament Manager',
    appId: 'filament-manager',
    publicUrl: process.env.PUBLIC_URL || null,
    sharedAuth: sharedAuth.isEnabled(),
    deploy: deployInfo,
  });
});

app.get('/api/discover', async (_req, res) => {
  const apps = {};
  const plannerUrl = process.env.PLANNER_URL || '';
  const calcUrl = process.env.CALCULATOR_URL || '';
  if (plannerUrl) apps.planner = await sharedAuth.discoverApp(plannerUrl);
  if (calcUrl) apps.calculator = await sharedAuth.discoverApp(calcUrl);
  res.json({ sharedAuth: sharedAuth.isEnabled(), apps });
});

if (process.env.NODE_ENV !== 'test') {
  app.listen(process.env.PORT || 3002, () => {
    console.log(`Filament Manager running on port ${process.env.PORT || 3002}`);
  });
}

module.exports = { app, db };
