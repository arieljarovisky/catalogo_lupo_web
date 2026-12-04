/**
 * Registro de actividad de los usuarios (qué hace cada cliente en el catálogo).
 *
 * Con Postgres se guarda en la tabla `activity`. Sin Postgres (desarrollo local) se guarda en
 * activity.json, con un máximo de MAX_LOCAL eventos.
 *
 * Tipos de evento:
 *   alta        se creó la cuenta desde el formulario mayorista
 *   login       entró con usuario y contraseña
 *   acceso      entró con el link directo
 *   visita      abrió el catálogo (una vez por sesión del navegador)
 *   catalogo    eligió un catálogo / pestaña
 *   busqueda    buscó un texto
 *   producto    abrió la ficha de un producto
 *   carrito     agregó un producto al pedido
 *   quitar      sacó un producto del pedido / vació el pedido
 *   favorito    marcó un producto como favorito
 *   pdf         descargó un catálogo en PDF
 *   excel       descargó el Excel del pedido
 *   pedido      envió el pedido por WhatsApp
 */
const fs = require('fs');
const path = require('path');

const TYPES = ['alta', 'login', 'acceso', 'visita', 'catalogo', 'busqueda', 'producto', 'carrito', 'quitar', 'favorito', 'pdf', 'excel', 'pedido'];
const CLIENT_TYPES = new Set(['visita', 'catalogo', 'busqueda', 'producto', 'carrito', 'quitar', 'favorito']);
const KEEP_DAYS = 365;
const MAX_LOCAL = 20000;

let pg = null;
let schemaReady = null;
let localPath = '';
let local = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS activity (
  id bigserial PRIMARY KEY,
  user_id text NOT NULL,
  username text,
  type text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip text,
  device text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_user_time ON activity (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS activity_time ON activity (created_at DESC);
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
    if (!Array.isArray(local)) local = [];
  } catch {
    local = [];
  }
  return local;
}

let localTimer = null;
function saveLocalSoon() {
  if (!localPath || localTimer) return;
  localTimer = setTimeout(() => {
    localTimer = null;
    try { fs.writeFileSync(localPath, JSON.stringify(local)); } catch (err) { console.warn('activity.json:', err.message); }
  }, 500);
}

function deviceFrom(ua) {
  const s = String(ua || '');
  if (!s) return '';
  if (/iPad|Tablet/i.test(s)) return 'Tablet';
  if (/Mobi|Android|iPhone/i.test(s)) return 'Celular';
  return 'Computadora';
}

function clean(value, max = 120) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

/** Deja solo los campos conocidos del detalle, recortados. */
function cleanDetail(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of ['productId', 'code', 'name', 'catalog', 'query', 'size', 'color', 'source']) {
    if (d[key] != null && d[key] !== '') out[key] = clean(d[key]);
  }
  for (const key of ['qty', 'lines', 'units', 'total', 'results']) {
    const n = Number(d[key]);
    if (Number.isFinite(n)) out[key] = Math.round(n * 100) / 100;
  }
  return out;
}

/**
 * Guarda uno o varios eventos de un usuario. Nunca tira error: si falla, solo avisa en el log.
 * events: [{ type, detail, at }]
 */
async function record(user, events, req) {
  if (!user || !user.id) return;
  const list = (Array.isArray(events) ? events : [events])
    .filter(e => e && TYPES.includes(e.type))
    .slice(0, 50)
    .map(e => {
      const at = Date.parse(e.at);
      // Los eventos del navegador traen su hora; se acepta si es de las últimas 24 h.
      const ok = Number.isFinite(at) && at <= Date.now() + 60000 && Date.now() - at < 24 * 3600 * 1000;
      return { type: e.type, detail: cleanDetail(e.detail), at: ok ? new Date(at) : new Date() };
    });
  if (!list.length) return;
  const ip = clean(req?.ip, 60);
  const device = deviceFrom(req?.get?.('user-agent'));
  try {
    if (pg) {
      await ensureSchema();
      await pg().query(
        `INSERT INTO activity (user_id, username, type, detail, ip, device, created_at)
         SELECT $1, $2, x.type, x.detail, $3, $4, x.at
         FROM jsonb_to_recordset($5::jsonb) AS x(type text, detail jsonb, at timestamptz)`,
        [user.id, user.username || null, ip, device, JSON.stringify(list)]
      );
    } else {
      const rows = loadLocal();
      let nextId = rows.length ? rows[rows.length - 1].id + 1 : 1;
      for (const e of list) {
        rows.push({ id: nextId++, userId: user.id, username: user.username || null, type: e.type, detail: e.detail, ip, device, at: e.at.toISOString() });
      }
      if (rows.length > MAX_LOCAL) rows.splice(0, rows.length - MAX_LOCAL);
      saveLocalSoon();
    }
  } catch (err) {
    console.warn('No se pudo guardar la actividad:', err.message);
  }
}

function rowView(r) {
  return {
    id: Number(r.id),
    userId: r.user_id ?? r.userId,
    type: r.type,
    detail: r.detail || {},
    device: r.device || '',
    at: new Date(r.created_at ?? r.at).toISOString()
  };
}

/** Resumen por usuario de los últimos `days` días. */
async function summary(days = 30) {
  const since = new Date(Date.now() - days * 24 * 3600 * 1000);
  if (pg) {
    await ensureSchema();
    const { rows } = await pg().query(
      `SELECT user_id,
         max(created_at) AS last_at,
         count(*) FILTER (WHERE type = 'visita') AS visitas,
         count(*) FILTER (WHERE type = 'producto') AS productos,
         count(*) FILTER (WHERE type = 'carrito') AS carrito,
         count(*) FILTER (WHERE type = 'pdf') AS pdfs,
         count(*) FILTER (WHERE type = 'pedido') AS pedidos,
         count(DISTINCT (created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date) AS dias
       FROM activity WHERE created_at >= $1 GROUP BY user_id`,
      [since]
    );
    const last = await pg().query('SELECT user_id, max(created_at) AS last_at FROM activity GROUP BY user_id');
    const lastByUser = new Map(last.rows.map(r => [r.user_id, r.last_at]));
    const out = {};
    for (const r of rows) {
      out[r.user_id] = {
        visitas: Number(r.visitas), productos: Number(r.productos), carrito: Number(r.carrito),
        pdfs: Number(r.pdfs), pedidos: Number(r.pedidos), dias: Number(r.dias)
      };
    }
    for (const [id, at] of lastByUser) {
      out[id] = { visitas: 0, productos: 0, carrito: 0, pdfs: 0, pedidos: 0, dias: 0, ...(out[id] || {}), lastAt: new Date(at).toISOString() };
    }
    return out;
  }
  const out = {};
  const dayKey = iso => new Date(Date.parse(iso) - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const daysByUser = {};
  for (const r of loadLocal()) {
    const s = out[r.userId] || (out[r.userId] = { visitas: 0, productos: 0, carrito: 0, pdfs: 0, pedidos: 0, dias: 0 });
    if (!s.lastAt || r.at > s.lastAt) s.lastAt = r.at;
    if (Date.parse(r.at) < since.getTime()) continue;
    if (r.type === 'visita') s.visitas++;
    if (r.type === 'producto') s.productos++;
    if (r.type === 'carrito') s.carrito++;
    if (r.type === 'pdf') s.pdfs++;
    if (r.type === 'pedido') s.pedidos++;
    (daysByUser[r.userId] || (daysByUser[r.userId] = new Set())).add(dayKey(r.at));
  }
  for (const [id, set] of Object.entries(daysByUser)) out[id].dias = set.size;
  return out;
}

/** Eventos (más nuevos primero). Filtra por usuario si se pasa userId. `before` = id para paginar. */
async function list({ userId = '', limit = 200, before = 0 } = {}) {
  limit = Math.min(Math.max(Number(limit) || 200, 1), 500);
  if (pg) {
    await ensureSchema();
    const params = [];
    const where = [];
    if (userId) { params.push(userId); where.push(`user_id = $${params.length}`); }
    if (before) { params.push(before); where.push(`id < $${params.length}`); }
    params.push(limit);
    const { rows } = await pg().query(
      `SELECT id, user_id, type, detail, device, created_at FROM activity
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC LIMIT $${params.length}`,
      params
    );
    return rows.map(rowView);
  }
  return loadLocal()
    .filter(r => (!userId || r.userId === userId) && (!before || r.id < before))
    .slice(-limit)
    .reverse()
    .map(rowView);
}

/** Borra los eventos más viejos que KEEP_DAYS (se llama desde el cron diario). */
async function prune() {
  try {
    if (pg) {
      await ensureSchema();
      await pg().query(`DELETE FROM activity WHERE created_at < now() - interval '${KEEP_DAYS} days'`);
    }
  } catch (err) {
    console.warn('No se pudo limpiar la actividad:', err.message);
  }
}

module.exports = { TYPES, CLIENT_TYPES, configure, record, summary, list, prune };
