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

async function removeUser(userId) {
  if (!userId) return;
  try {
    if (pg) {
      await ensureSchema();
      await pg().query('DELETE FROM carts WHERE user_id = $1', [userId]);
      return;
    }
    const data = loadLocal();
    let changed = false;
    for (const key of Object.keys(data)) {
      if (key.startsWith(`${userId}:`)) { delete data[key]; changed = true; }
    }
    if (changed) saveLocal();
  } catch (err) {
    console.warn('No se pudo borrar el pedido guardado:', err.message);
  }
}

module.exports = { configure, cleanMode, get, getVersion, save, removeUser };
