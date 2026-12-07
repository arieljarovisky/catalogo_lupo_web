/**
 * Pedido en armado de cada usuario, guardado en el servidor.
 *
 * Así, si el mismo usuario está abierto en dos compus, las dos ven el mismo pedido y los cambios
 * de una aparecen en la otra a los pocos segundos (el navegador consulta cada tanto).
 *
 * Con Postgres se guarda en la tabla `carts` (una fila por usuario y modo). Sin Postgres
 * (desarrollo local) se guarda en carts.json.
 */
const fs = require('fs');

const MODES = new Set(['brasil', 'mayorista']);
const MAX_LINES = 3000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_NOTES = 800;

let pg = null;
let schemaReady = null;
let localPath = '';
let local = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS carts (
  user_id text NOT NULL,
  mode text NOT NULL,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text NOT NULL DEFAULT '',
  version bigint NOT NULL DEFAULT 0,
  client_id text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, mode)
);
CREATE TABLE IF NOT EXISTS saved_carts (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  mode text NOT NULL,
  name text NOT NULL DEFAULT '',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saved_carts_user_mode ON saved_carts (user_id, mode, created_at DESC);
`;

function configure({ getPool, filePath }) {
  pg = getPool || null;
  localPath = filePath || '';
}

function ensureSchema() {
  if (!schemaReady) {
    schemaReady = pg().query(SCHEMA).catch(err => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function loadLocal() {
  if (local) return local;
  try {
    local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    if (!local || typeof local !== 'object' || Array.isArray(local)) local = {};
  } catch {
    local = {};
  }
  return local;
}

function saveLocal() {
  if (!localPath) return;
  try { fs.writeFileSync(localPath, JSON.stringify(local)); } catch (err) { console.warn('carts.json:', err.message); }
}

function cleanMode(raw) {
  const mode = String(raw || '').trim();
  return MODES.has(mode) ? mode : '';
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** Deja solo líneas con código y cantidad positiva. */
function cleanItems(raw) {
  if (!Array.isArray(raw)) throw badRequest('El pedido no es válido.');
  const items = raw.filter(item => item && typeof item === 'object' && !Array.isArray(item)
    && String(item.code || '').trim() && Number(item.qty) > 0);
  if (items.length > MAX_LINES) throw badRequest(`El pedido puede tener hasta ${MAX_LINES} líneas.`);
  if (Buffer.byteLength(JSON.stringify(items)) > MAX_BYTES) throw badRequest('El pedido es demasiado grande.');
  return items;
}

function cleanClientId(raw) {
  return String(raw || '').replace(/[^\w-]/g, '').slice(0, 64);
}

function emptyCart() {
  return { items: [], notes: '', version: 0, clientId: '', updatedAt: null };
}

async function get(userId, mode) {
  if (!userId || !mode) return emptyCart();
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query(
      'SELECT items, notes, version, client_id, updated_at FROM carts WHERE user_id = $1 AND mode = $2',
      [userId, mode]
    );
    const row = rows[0];
    if (!row) return emptyCart();
    return {
      items: Array.isArray(row.items) ? row.items : [],
      notes: row.notes || '',
      version: Number(row.version) || 0,
      clientId: row.client_id || '',
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
  }
  const saved = loadLocal()[`${userId}:${mode}`];
  return saved ? { ...emptyCart(), ...saved } : emptyCart();
}

/** Solo la versión, para que las consultas frecuentes sean livianas. */
async function getVersion(userId, mode) {
  if (!userId || !mode) return 0;
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query('SELECT version FROM carts WHERE user_id = $1 AND mode = $2', [userId, mode]);
    return Number(rows[0]?.version) || 0;
  }
  return Number(loadLocal()[`${userId}:${mode}`]?.version) || 0;
}

/** Reemplaza el pedido completo. Devuelve la nueva versión. */
async function save(userId, mode, { items, notes, clientId }) {
  if (!userId || !mode) throw badRequest('Modo de pedido no válido.');
  const cleanList = cleanItems(items);
  const cleanNotes = String(notes || '').slice(0, MAX_NOTES);
  const cid = cleanClientId(clientId);
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query(
      `INSERT INTO carts (user_id, mode, items, notes, version, client_id, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, 1, $5, now())
       ON CONFLICT (user_id, mode) DO UPDATE
         SET items = EXCLUDED.items, notes = EXCLUDED.notes, client_id = EXCLUDED.client_id,
             version = carts.version + 1, updated_at = now()
       RETURNING version, updated_at`,
      [userId, mode, JSON.stringify(cleanList), cleanNotes, cid]
    );
    return { version: Number(rows[0].version), updatedAt: new Date(rows[0].updated_at).toISOString() };
  }
  const data = loadLocal();
  const key = `${userId}:${mode}`;
  const version = (Number(data[key]?.version) || 0) + 1;
  const updatedAt = new Date().toISOString();
  data[key] = { items: cleanList, notes: cleanNotes, version, clientId: cid, updatedAt };
  saveLocal();
  return { version, updatedAt };
}

/* ---------- Pedidos guardados (para retomarlos después) ---------- */

const MAX_SAVED = 50;

function savedSummary(row) {
  const items = Array.isArray(row.items) ? row.items : [];
  return {
    id: row.id,
    name: row.name || '',
    lines: items.length,
    units: items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : (row.createdAt || null)
  };
}

function localSaved(userId, mode) {
  const data = loadLocal();
  const key = `saved:${userId}:${mode}`;
  if (!Array.isArray(data[key])) data[key] = [];
  return data[key];
}

/** Lista de pedidos guardados, del más nuevo al más viejo (sin las líneas, solo el resumen). */
async function listSaved(userId, mode) {
  if (!userId || !mode) return [];
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query(
      'SELECT id, name, items, created_at FROM saved_carts WHERE user_id = $1 AND mode = $2 ORDER BY created_at DESC LIMIT $3',
      [userId, mode, MAX_SAVED]
    );
    return rows.map(savedSummary);
  }
  return localSaved(userId, mode).slice().reverse().map(savedSummary);
}

/** Guarda un pedido con nombre. Devuelve su resumen. */
async function addSaved(userId, mode, { name, items, notes }) {
  if (!userId || !mode) throw badRequest('Modo de pedido no válido.');
  const cleanList = cleanItems(items);
  if (!cleanList.length) throw badRequest('El pedido está vacío.');
  const cleanName = String(name || '').trim().slice(0, 80);
  const cleanNotes = String(notes || '').slice(0, MAX_NOTES);
  const id = require('crypto').randomUUID();
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query('SELECT count(*)::int AS n FROM saved_carts WHERE user_id = $1 AND mode = $2', [userId, mode]);
    if ((rows[0]?.n || 0) >= MAX_SAVED) throw badRequest(`Podés tener hasta ${MAX_SAVED} pedidos guardados. Borrá alguno.`);
    const res = await pg().query(
      `INSERT INTO saved_carts (id, user_id, mode, name, items, notes) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING id, name, items, created_at`,
      [id, userId, mode, cleanName, JSON.stringify(cleanList), cleanNotes]
    );
    return savedSummary(res.rows[0]);
  }
  const list = localSaved(userId, mode);
  if (list.length >= MAX_SAVED) throw badRequest(`Podés tener hasta ${MAX_SAVED} pedidos guardados. Borrá alguno.`);
  const row = { id, name: cleanName, items: cleanList, notes: cleanNotes, createdAt: new Date().toISOString() };
  list.push(row);
  saveLocal();
  return savedSummary(row);
}

/** Saca un pedido guardado de la lista y lo devuelve completo (para abrirlo). */
async function takeSaved(userId, mode, id) {
  const sid = String(id || '');
  if (!userId || !mode || !sid) return null;
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query(
      'DELETE FROM saved_carts WHERE id = $1 AND user_id = $2 AND mode = $3 RETURNING name, items, notes',
      [sid, userId, mode]
    );
    const row = rows[0];
    return row ? { name: row.name || '', items: Array.isArray(row.items) ? row.items : [], notes: row.notes || '' } : null;
  }
  const list = localSaved(userId, mode);
  const index = list.findIndex(x => x.id === sid);
  if (index < 0) return null;
  const [row] = list.splice(index, 1);
  saveLocal();
  return { name: row.name || '', items: row.items || [], notes: row.notes || '' };
}

async function removeUser(userId) {
  if (!userId) return;
  try {
    if (pg) {
      await ensureSchema();
      await pg().query('DELETE FROM carts WHERE user_id = $1', [userId]);
      await pg().query('DELETE FROM saved_carts WHERE user_id = $1', [userId]);
      return;
    }
    const data = loadLocal();
    let changed = false;
    for (const key of Object.keys(data)) {
      if (key.startsWith(`${userId}:`) || key.startsWith(`saved:${userId}:`)) { delete data[key]; changed = true; }
    }
    if (changed) saveLocal();
  } catch (err) {
    console.warn('No se pudo borrar el pedido guardado:', err.message);
  }
}

module.exports = { configure, cleanMode, get, getVersion, save, listSaved, addSaved, takeSaved, removeUser };
