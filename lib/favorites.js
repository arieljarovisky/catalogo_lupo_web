/**
 * Favoritos de cada usuario (productos que marcó con el corazón).
 *
 * Con Postgres se guardan en la tabla `favorites`, una fila por usuario y producto, así dos
 * instancias de Vercel nunca se pisan. Sin Postgres (desarrollo local) se guardan en favorites.json.
 */
const fs = require('fs');

const MAX_PER_USER = 500;

let pg = null;
let schemaReady = null;
let localPath = '';
let local = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS favorites (
  user_id text NOT NULL,
  product_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);
`;

/** getPool: función que devuelve el pool de pg, o null para usar el archivo local. */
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
  try { fs.writeFileSync(localPath, JSON.stringify(local)); } catch (err) { console.warn('favorites.json:', err.message); }
}

/** Deja solo ids de producto con forma válida, sin repetir. */
function cleanIds(raw) {
  const out = [];
  const seen = new Set();
  for (const v of Array.isArray(raw) ? raw : [raw]) {
    const id = String(v == null ? '' : v).trim();
    if (!id || id.length > 120 || !/^[\w.\-]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Ids de los favoritos del usuario, del más nuevo al más viejo. */
async function list(userId) {
  if (!userId) return [];
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query(
      'SELECT product_id FROM favorites WHERE user_id = $1 ORDER BY created_at DESC, product_id LIMIT $2',
      [userId, MAX_PER_USER]
    );
    return rows.map(r => r.product_id);
  }
  return [...(loadLocal()[userId] || [])].reverse();
}

/** Agrega uno o varios productos (los que ya estaban quedan igual). */
async function add(userId, productIds) {
  const ids = cleanIds(productIds);
  if (!userId || !ids.length) return;
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query('SELECT count(*)::int AS n FROM favorites WHERE user_id = $1', [userId]);
    const room = MAX_PER_USER - (rows[0]?.n || 0);
    if (room <= 0) throw Object.assign(new Error(`Podés guardar hasta ${MAX_PER_USER} favoritos.`), { status: 400 });
    await pg().query(
      `INSERT INTO favorites (user_id, product_id)
       SELECT $1, x FROM unnest($2::text[]) AS x
       ON CONFLICT DO NOTHING`,
      [userId, ids.slice(0, room)]
    );
    return;
  }
  const data = loadLocal();
  const current = data[userId] || (data[userId] = []);
  for (const id of ids) {
    if (current.length >= MAX_PER_USER) break;
    if (!current.includes(id)) current.push(id);
  }
  saveLocal();
}

async function remove(userId, productId) {
  const [id] = cleanIds(productId);
  if (!userId || !id) return;
  if (pg) {
    await ensureSchema();
    await pg().query('DELETE FROM favorites WHERE user_id = $1 AND product_id = $2', [userId, id]);
    return;
  }
  const data = loadLocal();
  if (!data[userId]) return;
  data[userId] = data[userId].filter(x => x !== id);
  if (!data[userId].length) delete data[userId];
  saveLocal();
}

/** Al borrar un usuario se borran sus favoritos. */
async function removeUser(userId) {
  if (!userId) return;
  try {
    if (pg) {
      await ensureSchema();
      await pg().query('DELETE FROM favorites WHERE user_id = $1', [userId]);
      return;
    }
    const data = loadLocal();
    if (data[userId]) {
      delete data[userId];
      saveLocal();
    }
  } catch (err) {
    console.warn('No se pudieron borrar los favoritos:', err.message);
  }
}

module.exports = { MAX_PER_USER, configure, cleanIds, list, add, remove, removeUser };
