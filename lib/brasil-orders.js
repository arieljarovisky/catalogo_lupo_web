/**
 * Historial de pedidos Brasil (FOB) enviados por los administradores.
 *
 * Cada vez que un admin envía un pedido desde /brasil/pedido queda una fila con quién lo hizo,
 * cuándo, las líneas y los totales, para verlo en /admin → Pedidos Brasil. El Excel del pedido
 * sigue guardado aparte (con el mismo token) y se descarga desde /pedido/<token>.
 *
 * Con Postgres se guarda en la tabla `brasil_orders`. Sin Postgres (desarrollo local) en un JSON.
 */
const fs = require('fs');

const MAX_LIST = 500;

let pg = null;
let schemaReady = null;
let localPath = '';
let local = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS brasil_orders (
  token text PRIMARY KEY,
  user_id text NOT NULL DEFAULT '',
  username text NOT NULL DEFAULT '',
  user_name text NOT NULL DEFAULT '',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text NOT NULL DEFAULT '',
  filename text NOT NULL DEFAULT '',
  lines integer NOT NULL DEFAULT 0,
  units integer NOT NULL DEFAULT 0,
  total_usd numeric(14, 2),
  imported boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS brasil_orders_created ON brasil_orders (created_at DESC);
ALTER TABLE brasil_orders ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'enviado';
ALTER TABLE brasil_orders ADD COLUMN IF NOT EXISTS updated_at timestamptz;
`;

// enviado: se mandó por WhatsApp. guardado: se guardó desde el pedido sin enviarlo (se puede volver a guardar).
const STATUSES = new Set(['enviado', 'guardado']);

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
    if (!Array.isArray(local)) local = [];
  } catch {
    local = [];
  }
  return local;
}

function saveLocal() {
  if (!localPath) return;
  try { fs.writeFileSync(localPath, JSON.stringify(local)); } catch (err) { console.warn('brasil-orders.json:', err.message); }
}

function totals(items) {
  let units = 0;
  let money = 0;
  let priced = false;
  for (const item of items) {
    const qty = Number(item.qty) || 0;
    units += qty;
    const fob = Number(item.fobUsd);
    if (item.fobUsd != null && Number.isFinite(fob)) {
      money += fob * qty;
      priced = true;
    }
  }
  return { lines: items.length, units, totalUsd: priced ? Math.round(money * 100) / 100 : null };
}

function toIso(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function fromRow(row, { withItems = false } = {}) {
  const out = {
    token: row.token,
    userId: row.user_id ?? row.userId ?? '',
    username: row.username || '',
    userName: row.user_name ?? row.userName ?? '',
    notes: row.notes || '',
    filename: row.filename || '',
    lines: Number(row.lines) || 0,
    units: Number(row.units) || 0,
    totalUsd: row.total_usd != null ? Number(row.total_usd) : (row.totalUsd != null ? Number(row.totalUsd) : null),
    imported: Boolean(row.imported),
    status: STATUSES.has(row.status) ? row.status : 'enviado',
    createdAt: toIso(row.created_at ?? row.createdAt),
    updatedAt: toIso(row.updated_at ?? row.updatedAt)
  };
  const items = Array.isArray(row.items) ? row.items : [];
  if (withItems) out.items = items;
  // Códigos y productos del pedido, para poder buscarlo desde la lista sin abrirlo.
  else out.search = [...new Set(items.map(i => `${i.code || ''} ${i.name || ''}`.trim()))].join(' · ').slice(0, 4000);
  return out;
}

/**
 * Guarda un pedido. Si ya existe uno con ese token y todavía está "guardado", se actualiza
 * (volver a guardar, o enviarlo); un pedido ya enviado no se pisa. Devuelve true si se escribió.
 * `createdAt` e `imported` solo se usan al importar pedidos viejos.
 */
async function record({ token, user, items, notes, filename, createdAt, imported = false, status = 'enviado' }) {
  if (!token) return false;
  const list = Array.isArray(items) ? items : [];
  const t = totals(list);
  const now = new Date().toISOString();
  const row = {
    token: String(token),
    userId: String(user?.id || ''),
    username: String(user?.username || ''),
    userName: String(user?.name || ''),
    items: list,
    notes: String(notes || '').slice(0, 800),
    filename: String(filename || ''),
    lines: t.lines,
    units: t.units,
    totalUsd: t.totalUsd,
    imported: Boolean(imported),
    status: STATUSES.has(status) ? status : 'enviado',
    createdAt: toIso(createdAt) || now,
    updatedAt: now
  };
  if (pg) {
    await ensureSchema();
    const res = await pg().query(
      `INSERT INTO brasil_orders (token, user_id, username, user_name, items, notes, filename, lines, units, total_usd, imported, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (token) DO UPDATE
         SET user_id = EXCLUDED.user_id, username = EXCLUDED.username, user_name = EXCLUDED.user_name,
             items = EXCLUDED.items, notes = EXCLUDED.notes, filename = EXCLUDED.filename,
             lines = EXCLUDED.lines, units = EXCLUDED.units, total_usd = EXCLUDED.total_usd,
             status = EXCLUDED.status, updated_at = EXCLUDED.updated_at,
             created_at = CASE WHEN EXCLUDED.status = 'enviado' THEN EXCLUDED.updated_at ELSE brasil_orders.created_at END
         WHERE brasil_orders.status = 'guardado'`,
      [row.token, row.userId, row.username, row.userName, JSON.stringify(row.items), row.notes, row.filename,
        row.lines, row.units, row.totalUsd, row.imported, row.status, row.createdAt, row.updatedAt]
    );
    return res.rowCount > 0;
  }
  const data = loadLocal();
  const index = data.findIndex(x => x.token === row.token);
  if (index >= 0) {
    const prev = data[index];
    if ((prev.status || 'enviado') !== 'guardado') return false;
    data[index] = { ...row, createdAt: row.status === 'enviado' ? now : prev.createdAt };
  } else {
    data.push(row);
  }
  saveLocal();
  return true;
}

/** Estado de un pedido ('' si no existe). */
async function statusOf(token) {
  const t = String(token || '');
  if (!t) return '';
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query('SELECT status FROM brasil_orders WHERE token = $1', [t]);
    return rows[0]?.status || '';
  }
  const row = loadLocal().find(x => x.token === t);
  return row ? (row.status || 'enviado') : '';
}

/** Todos los pedidos, del más nuevo al más viejo (sin las líneas). */
async function list({ limit = MAX_LIST } = {}) {
  const max = Math.min(Math.max(Number(limit) || MAX_LIST, 1), MAX_LIST);
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query(
      `SELECT token, user_id, username, user_name, items, notes, filename, lines, units, total_usd, imported, status, created_at, updated_at
       FROM brasil_orders ORDER BY created_at DESC LIMIT $1`,
      [max]
    );
    return rows.map(r => fromRow(r));
  }
  return loadLocal()
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, max)
    .map(r => fromRow(r));
}

/** Un pedido con sus líneas. */
async function get(token) {
  const t = String(token || '');
  if (!t) return null;
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query('SELECT * FROM brasil_orders WHERE token = $1', [t]);
    return rows[0] ? fromRow(rows[0], { withItems: true }) : null;
  }
  const row = loadLocal().find(x => x.token === t);
  return row ? fromRow(row, { withItems: true }) : null;
}

/** Tokens ya guardados (para no importar dos veces los pedidos viejos). */
async function tokens() {
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query('SELECT token FROM brasil_orders');
    return new Set(rows.map(r => r.token));
  }
  return new Set(loadLocal().map(x => x.token));
}

module.exports = { configure, record, statusOf, list, get, tokens, totals };
