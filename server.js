require('dotenv').config();

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');
const {
  USE_REMOTE_DB,
  fetchRemoteDb,
  saveRemoteDb
} = require('./lib/db-remote');
const {
  USE_PG,
  getPool: getPgPool,
  fetchPgDb,
  savePgDb,
  insertPgUser,
  updatePgUser,
  deletePgUser,
  reassignPgUsersList,
  savePgChanges,
  savePgFile,
  readPgFile,
  deletePgFile
} = require('./lib/db-postgres');
const { buildXlsx } = require('./lib/xlsx');
const { readPriceEntries, matchPriceEntries, readXlsxRows } = require('./lib/price-import');
const { buildCatalogPdf, PRODUCTS_PER_PAGE, FIRST_PRODUCT_PAGE } = require('./lib/catalog-pdf');
const { translateProduct, translateColorName } = require('./lib/traducciones');
const seo = require('./lib/seo');
const activity = require('./lib/activity');
const favorites = require('./lib/favorites');
const carts = require('./lib/carts');
const brasilOrders = require('./lib/brasil-orders');
const {
  USE_LUPOHUB,
  getLupohubItems,
  indexItems: indexLupohubItems,
  stockMapFor: lupohubStockMapFor,
  lupohubStatus,
  normSize
} = require('./lib/lupohub-stock');
const { sendOrderToLupohub } = require('./lib/lupohub-orders');
const tiendanube = require('./lib/tiendanube');
// Foto de lupo.ar → copia propia en assets/store: si la foto se cambia en la tienda, acá sigue.
const STORE_COPIES = require('./lib/fotos-tienda.json');
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const ROOT = __dirname;
const IS_VERCEL = Boolean(process.env.VERCEL);
const DB_PATH = path.join(ROOT, 'db.json');
const UPLOADS_DIR = IS_VERCEL ? path.join('/tmp', 'uploads') : path.join(ROOT, 'assets', 'uploads');
const ORDERS_DIR = IS_VERCEL ? path.join('/tmp', 'orders') : path.join(ROOT, 'orders');
const PORT = Number(process.env.PORT) || 3000;
activity.configure({
  getPool: USE_PG ? getPgPool : null,
  filePath: IS_VERCEL ? path.join('/tmp', 'activity.json') : path.join(ROOT, 'activity.json')
});
favorites.configure({
  getPool: USE_PG ? getPgPool : null,
  filePath: IS_VERCEL ? path.join('/tmp', 'favorites.json') : path.join(ROOT, 'favorites.json')
});
carts.configure({
  getPool: USE_PG ? getPgPool : null,
  filePath: IS_VERCEL ? path.join('/tmp', 'carts.json') : path.join(ROOT, 'carts.json')
});
brasilOrders.configure({
  getPool: USE_PG ? getPgPool : null,
  filePath: IS_VERCEL ? path.join('/tmp', 'brasil-orders.json') : path.join(ROOT, 'brasil-orders.json')
});
/** Registra actividad solo de clientes (lo que hace el admin no se guarda). */
function track(req, user, type, detail = {}) {
  if (!user || user.role === 'admin') return Promise.resolve();
  return activity.record(user, [{ type, detail }], req);
}
const LINGERIE_CATALOGS = new Set(['Lencería 2026', 'Lupo Lingerie PV 2026']);
const DEFAULT_LABELS = [
  { id: 'promo', name: 'Promoción', color: '#6b99de', promoTab: true },
  { id: 'last', name: 'Últimas unidades', color: '#111111', promoTab: false },
  { id: 'sale', name: 'Liquidación', color: '#c45c00', promoTab: true }
];

if (IS_VERCEL && !USE_PG && !USE_REMOTE_DB) {
  console.warn('Falta GITHUB_TOKEN: en Vercel el admin no puede guardar usuarios/precios.');
}

function loadProducts() {
  const code = fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8');
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(code, context);
  const list = Array.isArray(context.window.PRODUCTS) ? context.window.PRODUCTS : [];
  // Descripción, tecnología y categoría de los catálogos de Brasil vienen en portugués: se pasan al español.
  return list.map(translateProduct);
}

const PRODUCTS = loadProducts();
const PRODUCT_BY_ID = new Map(PRODUCTS.map(p => [p.id, p]));
const CATALOG_PRODUCT_COUNT = PRODUCTS.length;
/**
 * Artículos subidos desde la Tienda Nube (db.storeProducts): se suman al final de los de data.js,
 * así el resto del sistema (precios, pedidos, PDF, SEO) los trata como a cualquier otro.
 */
function withStoreCopies(p) {
  const copy = src => STORE_COPIES[src] || src;
  return {
    ...p,
    image: copy(p.image),
    images: (p.images || []).map(copy),
    colors: (p.colors || []).map(c => ({ ...c, image: copy(c.image), images: (c.images || []).map(copy) }))
  };
}

function syncStoreProducts(data) {
  const base = PRODUCTS.slice(0, CATALOG_PRODUCT_COUNT);
  const baseIds = new Set(base.map(p => p.id));
  data.storeProducts = (Array.isArray(data.storeProducts) ? data.storeProducts : [])
    .filter(p => p && p.id && p.code && LOCAL_CATALOGS.has(p.catalog) && !baseIds.has(p.id));
  for (const p of PRODUCTS.splice(CATALOG_PRODUCT_COUNT)) PRODUCT_BY_ID.delete(p.id);
  for (const p of data.storeProducts.map(withStoreCopies)) {
    PRODUCTS.push(p);
    PRODUCT_BY_ID.set(p.id, p);
  }
}
// Nombre y muestra de cada código de color, tomados de todos los catálogos (el más usado gana).
// Sirve para colores que un artículo no trae en su PDF pero sí vienen en una cotización.
const COLOR_INFO = (() => {
  const counts = new Map();
  for (const p of PRODUCTS) {
    for (const c of p.colors || []) {
      const code = String(c.code || '').trim();
      if (!/^\d{4}$/.test(code) || !c.name) continue;
      const key = `${code}|${c.name}|${c.hex || ''}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const out = new Map();
  const best = new Map();
  for (const [key, n] of counts) {
    const [code, name, hex] = key.split('|');
    if ((best.get(code) || 0) >= n) continue;
    best.set(code, n);
    out.set(code, { name, hex });
  }
  return out;
})();
const LOCAL_CATALOGS = new Set([
  'Boxers y Slips 2026',
  'Lencería 2026',
  'Medias 2026',
  'Lupo Pijamas Invierno',
  'Lupo Pijamas Verano'
]);

function productOrigin(p) {
  const pdf = String(p?.pdf || '').replace(/\\/g, '/');
  if (pdf.includes('nuevos-catalogos')) return 'local';
  if (LOCAL_CATALOGS.has(p?.catalog)) return 'local';
  return 'brasil';
}

function isLocalProduct(p) {
  return productOrigin(p) === 'local';
}

function parseArgentinaCatalog(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return '';
  return LOCAL_CATALOGS.has(name) ? name : null;
}

function argentinaCatalogOf(p) {
  if (!p) return '';
  if (isLocalProduct(p)) return p.catalog;
  const assigned = String(getMeta(p.id).argentinaCatalog || '').trim();
  return LOCAL_CATALOGS.has(assigned) ? assigned : '';
}

function isArgentinaProduct(p) {
  return Boolean(argentinaCatalogOf(p));
}

// Artículos agregados después del alta inicial: se publican solos la primera vez (ver normalizeDb).
const AUTO_PUBLISH_IDS = PRODUCTS.filter(p => p.autoPublish).map(p => p.id);

function defaultPublishedIds() {
  return PRODUCTS.filter(isLocalProduct).map(p => p.id);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(String(password), salt, 64);
  const storedBuf = Buffer.from(hash, 'hex');
  if (storedBuf.length !== test.length) return false;
  return crypto.timingSafeEqual(storedBuf, test);
}

function uid() {
  return crypto.randomBytes(8).toString('hex');
}

function parseDiscountPercent(raw) {
  if (raw == null || String(raw).trim() === '') return 0;
  const n = Number(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(100, Math.round(n * 100) / 100);
}

function roundMoney(n) {
  return Math.round(n * 100) / 100;
}

function applyDiscount(listPrice, discountPercent) {
  const pct = parseDiscountPercent(discountPercent);
  if (!Number.isFinite(listPrice)) {
    return { priceArs: null, priceArsOriginal: null, discountPercent: pct };
  }
  if (pct <= 0) {
    return { priceArs: listPrice, priceArsOriginal: null, discountPercent: 0 };
  }
  return {
    priceArs: roundMoney(listPrice * (1 - pct / 100)),
    priceArsOriginal: listPrice,
    discountPercent: pct
  };
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    name: user.name || user.username,
    role: user.role,
    priceListId: user.priceListId || null,
    discountPercent: parseDiscountPercent(user.discountPercent),
    showStock: canSeeStock(user),
    brasilAccess: canOrderBrasil(user),
    brasilPriceListId: user.brasilPriceListId || null
  };
}

// Pedidos a Brasil: los admin siempre; un cliente solo con el permiso y una lista de precios para Brasil.
function canOrderBrasil(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return user.brasilAccess === true && Boolean(getListById(user.brasilPriceListId));
}

function requireBrasil(req, res, next) {
  requireAuth(req, res, () => {
    if (!canOrderBrasil(req.user)) return res.status(403).json({ error: 'No autorizado' });
    next();
  });
}

// Stock: solo con sesión. Los admin siempre lo ven; un cliente solo si el admin lo habilitó.
function canSeeStock(user) {
  if (!user) return false;
  return user.role === 'admin' || user.showStock === true;
}

// Cada producto muestra stock salvo que el admin lo oculte (meta.showStock === false).
function productShowsStock(p) {
  return getMeta(p.id).showStock !== false;
}

function seedDb() {
  const mayoristaId = 'lista-mayorista';
  const minoristaId = 'lista-minorista';
  return {
    sessionSecret: crypto.randomBytes(24).toString('hex'),
    publishedIds: defaultPublishedIds(),
    productMeta: {},
    priceLists: [
      { id: mayoristaId, name: 'Agosto 2026 Capital', prices: {} },
      { id: minoristaId, name: 'Minorista', prices: {} }
    ],
    users: [
      {
        id: 'user-admin',
        username: 'admin',
        name: 'Administrador',
        passwordHash: hashPassword('admin123'),
        role: 'admin',
        priceListId: mayoristaId
      },
      {
        id: 'user-cliente',
        username: 'cliente',
        name: 'Cliente demo',
        passwordHash: hashPassword('cliente123'),
        role: 'cliente',
        priceListId: mayoristaId
      }
    ],
    settings: { whatsappNumber: '' },
    customLabels: defaultCustomLabels()
  };
}

function defaultCustomLabels() {
  return DEFAULT_LABELS.map(l => ({ ...l }));
}

function normalizeCustomLabels(raw) {
  if (!Array.isArray(raw) || !raw.length) return defaultCustomLabels();
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = String(item?.id || '').trim().slice(0, 40);
    const name = String(item?.name || '').trim().slice(0, 40);
    const color = parseLabelColor(item?.color);
    if (!id || !name || !color || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name, color, promoTab: Boolean(item?.promoTab) });
  }
  return out.length ? out : defaultCustomLabels();
}

function parseLabelColor(raw) {
  const value = String(raw || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(value)) return value.toLowerCase();
  return null;
}

function slugLabelId(name) {
  const base = String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'etiqueta';
  let id = base;
  let n = 2;
  while ((db.customLabels || []).some(l => l.id === id)) {
    id = `${base}-${n++}`;
  }
  return id;
}

function labelById(id) {
  return (db.customLabels || []).find(l => l.id === id) || null;
}

function catalogSortKey(catalogName) {
  return LINGERIE_CATALOGS.has(catalogName) ? 0 : 1;
}

function sortCatalogSummaries(summaries) {
  return [...summaries].sort((a, b) => {
    const diff = catalogSortKey(a.catalog) - catalogSortKey(b.catalog);
    if (diff) return diff;
    return String(a.catalog || '').localeCompare(String(b.catalog || ''), 'es');
  });
}

function normalizeDb(parsed) {
  const data = parsed && typeof parsed === 'object' ? parsed : seedDb();
  data.publishedIds = Array.isArray(data.publishedIds) ? data.publishedIds : [];
  data.priceLists = Array.isArray(data.priceLists) ? data.priceLists : [];
  data.users = Array.isArray(data.users) ? data.users : [];
  data.productMeta = data.productMeta && typeof data.productMeta === 'object' ? data.productMeta : {};
  data.settings = data.settings && typeof data.settings === 'object' ? data.settings : {};
  if (typeof data.settings.whatsappNumber !== 'string') data.settings.whatsappNumber = '';
  data.customLabels = normalizeCustomLabels(data.customLabels);
  data.customCatalogs = Array.isArray(data.customCatalogs) ? data.customCatalogs : [];
  data.fobLists = data.fobLists && typeof data.fobLists === 'object' && !Array.isArray(data.fobLists) ? data.fobLists : {};
  if (!data.sessionSecret) data.sessionSecret = crypto.randomBytes(24).toString('hex');
  syncStoreProducts(data);
  const validIds = new Set(PRODUCTS.map(p => p.id));
  data.publishedIds = data.publishedIds.filter(id => validIds.has(id));
  for (const id of Object.keys(data.productMeta)) {
    if (!validIds.has(id)) delete data.productMeta[id];
  }
  data.customCatalogs = data.customCatalogs
    .filter(c => c && typeof c === 'object' && c.id)
    .map(c => ({
      ...c,
      productIds: (Array.isArray(c.productIds) ? c.productIds : []).filter(id => validIds.has(id))
    }));
  if (!data.publishedIds.length) data.publishedIds = defaultPublishedIds();
  // Artículos nuevos de los catálogos propios: se publican solos una vez. Si después se ocultan
  // en el admin, quedan ocultos (seededProductIds se guarda junto con publishedIds).
  data.seededProductIds = Array.isArray(data.seededProductIds) ? data.seededProductIds.filter(id => validIds.has(id)) : [];
  const seeded = new Set(data.seededProductIds);
  const toPublish = AUTO_PUBLISH_IDS.filter(id => validIds.has(id) && !seeded.has(id));
  if (toPublish.length) {
    const published = new Set([...data.publishedIds, ...toPublish]);
    data.publishedIds = PRODUCTS.map(p => p.id).filter(id => published.has(id));
    data.seededProductIds.push(...toPublish);
  }
  for (const list of data.priceLists) {
    if (!list.prices || typeof list.prices !== 'object') list.prices = {};
    for (const id of Object.keys(list.prices)) {
      if (!validIds.has(id)) delete list.prices[id];
    }
  }
  const agostoPath = path.join(ROOT, 'agosto-2026-capital-prices.json');
  const seedPath = fs.existsSync(agostoPath) ? agostoPath : path.join(ROOT, 'multilupo-prices.json');
  const mayorista = data.priceLists.find(l => l.id === 'lista-mayorista') || data.priceLists[0];
  if (mayorista && Object.keys(mayorista.prices).length === 0 && fs.existsSync(seedPath)) {
    const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    for (const [id, price] of Object.entries(seed)) {
      if (validIds.has(id) && Number.isFinite(price)) mayorista.prices[id] = price;
    }
    if (fs.existsSync(agostoPath)) mayorista.name = 'Agosto 2026 Capital';
  }
  if (!data.users.length) {
    const seeded = seedDb();
    data.users = seeded.users;
    if (!data.priceLists.length) data.priceLists = seeded.priceLists;
  }
  for (const user of data.users) {
    user.discountPercent = parseDiscountPercent(user.discountPercent);
  }
  return data;
}

function loadDbFromFile() {
  if (!fs.existsSync(DB_PATH)) return normalizeDb(seedDb());
  return normalizeDb(JSON.parse(fs.readFileSync(DB_PATH, 'utf8')));
}

function saveDbToFile(data) {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const tmp = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, DB_PATH);
}

async function loadDbFromPg() {
  const stored = await fetchPgDb();
  if (stored) return normalizeDb(stored);
  // Primera vez: migrar desde el db.json remoto (rama data) o el local.
  let source = null;
  if (USE_REMOTE_DB) {
    try {
      source = await fetchRemoteDb();
    } catch (err) {
      console.warn('No se pudo leer db.json remoto para migrar:', err.message);
    }
  }
  const data = normalizeDb(source || loadDbFromFile());
  await savePgDb(data, { withUsers: true });
  console.log(`Base Postgres inicializada desde ${source ? 'db.json remoto' : 'db.json local'}.`);
  return data;
}

async function loadDb() {
  if (USE_PG) return loadDbFromPg();
  // Una sola base: si hay GITHUB_TOKEN, local y prod usan el mismo db.json remoto.
  if (USE_REMOTE_DB) {
    let remote = null;
    try {
      remote = await fetchRemoteDb();
    } catch (err) {
      // No tumbar la app: si GitHub falla al arrancar, servir el db.json del deploy.
      console.warn('No se pudo leer db remoto, uso db.json local:', err.message);
    }
    const data = normalizeDb(remote || loadDbFromFile());
    if (!remote) {
      try {
        await saveRemoteDb(data);
      } catch (err) {
        console.warn('No se pudo subir db.json inicial a GitHub:', err.message);
      }
    }
    if (!IS_VERCEL) saveDbToFile(data);
    return data;
  }
  if (IS_VERCEL) {
    // Fallback: solo lectura del db.json del deploy (el admin no podrá guardar).
    return loadDbFromFile();
  }
  const data = loadDbFromFile();
  if (!fs.existsSync(DB_PATH)) saveDbToFile(data);
  return data;
}

/**
 * Guarda la base. Con Postgres, `changes` dice qué se modificó (ver savePgChanges) y solo
 * eso se escribe: nunca se reescribe la base entera desde la copia en memoria de esta instancia.
 */
async function saveDb(data, changes) {
  db = data;
  if (changes?.kv?.includes('publishedIds') && !changes.kv.includes('seededProductIds')) {
    changes = { ...changes, kv: [...changes.kv, 'seededProductIds'] };
  }
  try {
    if (USE_PG) {
      if (!changes) throw new Error('saveDb sin cambios indicados: no se guarda la base completa en Postgres.');
      await savePgChanges(data, changes);
      return;
    }
    if (USE_REMOTE_DB) {
      await saveRemoteDb(data);
      if (!IS_VERCEL) saveDbToFile(data);
      return;
    }
    if (IS_VERCEL) {
      throw new Error('En producción falta DATABASE_URL: no se pueden guardar cambios. Configuralo en Vercel.');
    }
    saveDbToFile(data);
  } catch (err) {
    console.warn('No se pudo guardar la base:', err.message);
    throw err;
  }
}

let db = seedDb();
let dbLoadedAt = 0;
let dbLoad = null;
/**
 * Carga la base una vez. Si falla (p. ej. un corte de red con Postgres), el próximo request
 * vuelve a intentar en lugar de dejar la instancia rota para siempre.
 */
function dbReadyPromise() {
  if (!dbLoad) {
    dbLoad = loadDb()
      .then(data => {
        db = data;
        dbLoadedAt = Date.now();
        return db;
      })
      .catch(err => {
        console.error('No se pudo cargar la base:', err.message);
        dbLoad = null;
        throw err;
      });
  }
  return dbLoad;
}
const dbReady = dbReadyPromise();
// Evita que un fallo de la base tire abajo todo el proceso.
dbReady.catch(() => {});

function isStaticAssetPath(urlPath) {
  return /^\/(assets|js|pdfs|orders)\//.test(urlPath)
    || urlPath === '/styles.css'
    || urlPath === '/app.js'
    || urlPath === '/logo.svg'
    || urlPath === '/favicon.ico';
}

function sendGzipJson(req, res, payload) {
  const json = JSON.stringify(payload);
  const accept = String(req.headers['accept-encoding'] || '');
  if (json.length > 1024 && /gzip/i.test(accept)) {
    const body = zlib.gzipSync(json, { level: 6 });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    return res.send(body);
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.send(json);
}

// Con Postgres, cada instancia de Vercel vuelve a leer la base si su copia
// tiene más de unos segundos, así los cambios del admin se ven en todas.
const DB_REFRESH_MS = Number(process.env.DB_REFRESH_MS) || 5000;
let refreshing = null;
async function refreshDbIfStale(force = false) {
  if (!USE_PG) return;
  if (!force && Date.now() - dbLoadedAt < DB_REFRESH_MS) return;
  if (!refreshing) {
    refreshing = fetchPgDb()
      .then(stored => {
        if (stored) db = normalizeDb(stored);
        dbLoadedAt = Date.now();
      })
      .finally(() => { refreshing = null; });
  }
  try {
    await refreshing;
  } catch (err) {
    // Para leer alcanza con la copia que ya tenemos; para escribir no:
    // guardar desde una copia vieja pisaría lo que cambió otra instancia.
    if (force) throw err;
    console.warn('No se pudo refrescar la base:', err.message);
  }
}

/** Requests que modifican datos: siempre trabajan sobre la base recién leída. */
function isWriteRequest(req) {
  return req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
}

async function ensureDb(req, res, next) {
  if (isStaticAssetPath(req.path)) return next();
  try {
    await dbReadyPromise();
    await refreshDbIfStale(isWriteRequest(req));
    next();
  } catch (err) {
    console.error(err);
    if (req.path.startsWith('/api/')) {
      return res.status(503).json({ error: 'Base de datos no disponible.' });
    }
    res.status(503).send('Base de datos no disponible.');
  }
}

function getUserById(id) {
  return db.users.find(u => u.id === id) || null;
}

function getSessionUser(req) {
  const username = req.session?.username;
  if (username) {
    return db.users.find(u => u.username.toLowerCase() === String(username).toLowerCase()) || null;
  }
  return getUserById(req.session?.userId);
}

function getListById(id) {
  return db.priceLists.find(l => l.id === id) || null;
}

/**
 * Listas "basadas en FOB": precio ARS = FOB USD × cotización × coeficiente, redondeado.
 * La configuración se guarda aparte (db.fobLists, por id de lista). Los precios cargados a mano
 * en la lista siempre ganan; si hay lista base, sus precios van antes que el cálculo por FOB.
 */
function normalizeFobConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  // "1.450" en una cotización es mil cuatrocientos cincuenta, no uno coma cuarenta y cinco.
  const num = v => {
    const text = String(v ?? '').trim().replace(/\$/g, '').replace(/\s/g, '');
    const n = typeof v === 'number' ? v : parseArs(/^\d{1,3}(\.\d{3})+$/.test(text) ? text.replace(/\./g, '') : text);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const exchangeRate = num(raw.exchangeRate);
  const coefficient = num(raw.coefficient);
  const rounding = num(raw.rounding);
  return {
    enabled: raw.enabled !== false,
    exchangeRate,
    coefficient: coefficient || 1,
    rounding: rounding || 0,
    baseListId: typeof raw.baseListId === 'string' ? raw.baseListId : '',
    includeBrasil: raw.includeBrasil !== false
  };
}

function fobConfigOf(list) {
  if (!list) return null;
  const config = normalizeFobConfig(db.fobLists?.[list.id]);
  return config && config.enabled && config.exchangeRate ? config : null;
}

function fobPrice(fobUsd, config) {
  if (!config || !Number.isFinite(fobUsd) || fobUsd <= 0) return null;
  const raw = fobUsd * config.exchangeRate * config.coefficient;
  if (config.rounding > 0) return Math.max(config.rounding, Math.round(raw / config.rounding) * config.rounding);
  return Math.round(raw * 100) / 100;
}

/** Precio de lista (sin descuento) de cada producto: manual → lista base → FOB. */
function listPriceGetter(list) {
  const prices = list && list.prices ? list.prices : {};
  const config = fobConfigOf(list);
  const base = config && config.baseListId && config.baseListId !== list.id ? getListById(config.baseListId) : null;
  const basePrices = base && base.prices ? base.prices : {};
  return p => {
    if (!p) return null;
    if (Number.isFinite(prices[p.id])) return prices[p.id];
    if (!config) return null;
    if (Number.isFinite(basePrices[p.id])) return basePrices[p.id];
    return fobPrice(p.fobUsd, config);
  };
}

function parseArs(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  let s = String(raw).trim().replace(/\$/g, '').replace(/\s/g, '');
  if (!s) return null;
  if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
  else if (s.includes(',')) s = s.replace(',', '.');
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function getMeta(id) {
  if (!db.productMeta) db.productMeta = {};
  return db.productMeta[id] || {};
}

function sizesFromValue(value) {
  const raw = String(value || '').trim();
  if (!raw) return ['Único'];
  let parts = raw.split(/\s*[•·|]\s*/).map(x => x.trim()).filter(Boolean);
  if (parts.length === 1 && /[\/,]/.test(parts[0]) && !/\d/.test(parts[0])) {
    parts = parts[0].split(/[\/,]/).map(x => x.trim()).filter(Boolean);
  }
  return parts.length ? parts : ['Único'];
}

function stockKey(size, colorCode) {
  return `${String(size || '').trim()}|${String(colorCode || '').trim()}`;
}

function parseStockMap(raw, product) {
  if (raw == null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sizes = new Set(sizesFromValue(product ? resolvedSizes(product) : ''));
  const colors = product ? resolvedColors(product, { includeHidden: true }).map(c => String(c.code || '').trim()).filter(Boolean) : [];
  const colorSet = new Set(colors.length ? colors : ['-']);
  const cleaned = {};
  for (const [key, value] of Object.entries(raw)) {
    const parts = String(key).split('|');
    if (parts.length < 2) continue;
    const size = parts[0].trim();
    const colorCode = parts.slice(1).join('|').trim();
    if (!sizes.has(size) || !colorSet.has(colorCode)) continue;
    if (value === '' || value == null) continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    cleaned[stockKey(size, colorCode)] = Math.max(0, Math.min(999999, Math.round(n)));
  }
  return cleaned;
}

function setMeta(id, patch) {
  if (!db.productMeta) db.productMeta = {};
  const current = { ...(db.productMeta[id] || {}), ...patch };
  if (!current.image) delete current.image;
  if (!current.name) delete current.name;
  if (!current.badge) delete current.badge;
  if (!current.badgeText) delete current.badgeText;
  if (!Number.isFinite(current.sortOrder)) delete current.sortOrder;
  if (current.showStock !== false) delete current.showStock;
  const product = PRODUCT_BY_ID.get(id);
  // Solo se guarda si difiere de lo que dice el catálogo.
  if (typeof current.discontinued !== 'boolean' || current.discontinued === Boolean(product?.discontinued)) {
    delete current.discontinued;
  }
  if (!product || isLocalProduct(product) || !LOCAL_CATALOGS.has(current.argentinaCatalog)) {
    delete current.argentinaCatalog;
  }
  // Colores agregados a mano (o importados de una cotización): valen para cualquier producto.
  if (!product || !Array.isArray(current.extraColors)) {
    delete current.extraColors;
  } else {
    const cleanedColors = sanitizeExtraColors(current.extraColors, product);
    if (cleanedColors.length) current.extraColors = cleanedColors;
    else delete current.extraColors;
  }
  if (Array.isArray(current.hiddenColors)) {
    const known = new Set(product ? resolvedColors(product, { includeHidden: true }).map(c => String(c.code)) : []);
    const cleaned = [...new Set(current.hiddenColors.map(c => String(c || '').trim()))]
      .filter(code => code && (!product || known.has(code)))
      .slice(0, 200);
    if (cleaned.length) current.hiddenColors = cleaned;
    else delete current.hiddenColors;
  } else {
    delete current.hiddenColors;
  }
  if (current.colorImages && typeof current.colorImages === 'object') {
    const cleaned = {};
    for (const [code, image] of Object.entries(current.colorImages)) {
      if (image) cleaned[code] = image;
    }
    if (Object.keys(cleaned).length) current.colorImages = cleaned;
    else delete current.colorImages;
  } else {
    delete current.colorImages;
  }
  if (current.stock && typeof current.stock === 'object' && !Array.isArray(current.stock)) {
    const cleaned = {};
    for (const [key, value] of Object.entries(current.stock)) {
      const n = Number(value);
      if (!Number.isFinite(n)) continue;
      cleaned[String(key)] = Math.max(0, Math.min(999999, Math.round(n)));
    }
    if (Object.keys(cleaned).length) current.stock = cleaned;
    else delete current.stock;
  } else {
    delete current.stock;
  }
  // Talles cargados a mano: reemplazan a los del catálogo.
  if (Array.isArray(current.sizes)) {
    const cleanedSizes = parseSizesList(current.sizes);
    if (cleanedSizes && cleanedSizes.length) current.sizes = cleanedSizes;
    else delete current.sizes;
  } else {
    delete current.sizes;
  }
  if (!Object.keys(current).length) delete db.productMeta[id];
  else db.productMeta[id] = current;
  return db.productMeta[id] || {};
}

function resolvedName(p) {
  return getMeta(p.id).name || p.name;
}

/**
 * Discontinuado: el artículo ya no viene en el catálogo nuevo (data.js lo marca al cargar el catálogo)
 * o el admin lo marcó a mano. Lo que se marca en el admin (true/false) pisa lo del catálogo.
 */
function isDiscontinued(p) {
  const meta = getMeta(p.id);
  if (typeof meta.discontinued === 'boolean') return meta.discontinued;
  return Boolean(p.discontinued);
}

/** Talles del producto como texto ("P • M • G"): los cargados a mano en el admin o los del catálogo. */
function resolvedSizes(p) {
  const custom = getMeta(p.id).sizes;
  return Array.isArray(custom) && custom.length ? custom.join(' • ') : (p.sizes || '');
}

/** Lista de talles cargada a mano: sin repetidos ni separadores. null si no es una lista. */
function parseSizesList(raw) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const size = String(item ?? '').replace(/[•·|]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 30);
    const key = size.toLowerCase();
    if (!size || seen.has(key)) continue;
    seen.add(key);
    out.push(size);
    if (out.length >= 30) break;
  }
  return out;
}

function parseName(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * Foto elegida a mano, si sigue sirviendo. Si es de la tienda se usa la copia propia; si no hay
 * copia ni está entre las del producto (se reemplazó en lupo.ar), vale la del catálogo.
 */
function currentChoice(p, src) {
  if (!src || !(isStorePhoto(src) || /^https?:\/\/[^/]*\.mitiendanube\.com\//i.test(src))) return src || '';
  if (STORE_COPIES[src]) return STORE_COPIES[src];
  return productPhotoSet(p).has(src) ? src : '';
}

function resolvedImage(p) {
  return currentChoice(p, getMeta(p.id).image) || p.image;
}

function sanitizeExtraColors(raw, product) {
  if (!Array.isArray(raw)) return [];
  const baseCodes = new Set((product?.colors || []).map(c => String(c.code || '').trim()).filter(Boolean));
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const name = String(item?.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const code = String(item?.code || '').trim().slice(0, 16);
    if (!name || !/^[A-Za-z0-9_-]+$/.test(code)) continue;
    if (baseCodes.has(code) || seen.has(code) || code === '-' || code === 'SURTIDO') continue;
    seen.add(code);
    const entry = { code, name };
    if (/^#[0-9a-f]{6}$/i.test(String(item?.hex || ''))) entry.hex = String(item.hex).toLowerCase();
    // Color sumado desde un artículo de Brasil: sus fotos se toman de ese color.
    const srcProduct = String(item?.source?.product || '');
    const srcColor = String(item?.source?.color || '');
    if (srcProduct && srcColor && PRODUCT_BY_ID.has(srcProduct)) entry.source = { product: srcProduct, color: srcColor };
    out.push(entry);
  }
  return out.slice(0, 40);
}

function foldColorName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('es')
    .trim();
}

function colorCodeFromName(name, taken) {
  const base = String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 12) || 'COLOR';
  let code = base;
  let n = 2;
  while (taken.has(code) || code === '-' || code === 'SURTIDO') {
    const suffix = String(n++);
    code = `${base.slice(0, Math.max(1, 12 - suffix.length))}${suffix}`;
  }
  return code;
}

/**
 * Colores del producto. Por defecto solo los disponibles: el admin puede desmarcar colores
 * que no tiene (meta.hiddenColors) y esos no se muestran en el catálogo ni en los PDF.
 * Con includeHidden: true vuelven todos, cada uno con `available`.
 */
function resolvedColors(p, { includeHidden = false } = {}) {
  if (!p) return [];
  const all = allResolvedColors(p);
  const hidden = new Set(Array.isArray(getMeta(p.id).hiddenColors) ? getMeta(p.id).hiddenColors.map(String) : []);
  const marked = all.map(c => ({ ...c, available: !hidden.has(String(c.code)) }));
  if (includeHidden) return marked;
  const visible = marked.filter(c => c.available);
  // Si quedaran todos desmarcados se muestran todos, para no dejar el producto sin colores por error.
  return visible.length ? visible : marked;
}

function allResolvedColors(p) {
  const meta = getMeta(p.id);
  const overrides = meta.colorImages || {};
  const base = (p.colors || []).map(c => {
    const code = String(c.code || '');
    const custom = currentChoice(p, overrides[code]);
    return {
      code: c.code,
      name: c.name,
      sourceName: c.sourceName || '',
      hex: c.hex || '',
      image: custom || c.image || '',
      // Varias fotos del mismo color (galería de la tienda). Si se subió una foto a mano, va sola;
      // si se eligió como principal otra foto de la galería, la galería se mantiene.
      images: galleryWith(c.images, custom),
      originalImage: c.image || '',
      hasCustomImage: Boolean(custom),
      added: false
    };
  });
  const extras = (Array.isArray(meta.extraColors) ? meta.extraColors : []).map(c => {
    const custom = overrides[c.code] || '';
    const src = c.source ? brasilColorOf(c.source.product, c.source.color) : null;
    const srcPhotos = src ? brasilColorPhotos(src.product, src.color) : { image: '', images: [] };
    return {
      code: c.code,
      name: translateColorName(c.name),
      sourceName: c.name,
      hex: src?.color?.hex || c.hex || COLOR_INFO.get(String(c.code))?.hex || '',
      image: custom || srcPhotos.image,
      images: custom ? [custom] : srcPhotos.images,
      originalImage: srcPhotos.image,
      hasCustomImage: Boolean(custom),
      added: true,
      fromBrasil: src ? { product: src.product.id, code: src.product.code, color: String(src.color.code) } : null
    };
  });
  return [...base, ...extras];
}

/** Partes del código de artículo sin ceros a la izquierda: "40351-01" y "40351-001" → ["40351", "1"]. */
function articleParts(code) {
  const [base, suffix = ''] = String(code || '').trim().split('-');
  const norm = v => (/^\d+$/.test(v) ? String(Number(v)) : String(v || '').toUpperCase());
  return [norm(base), norm(suffix)];
}

/**
 * Artículos de los catálogos de Brasil que son el mismo modelo que `p` (mismo número de artículo).
 * Primero los de la misma variante (40351-01 ↔ 40351-001), después el resto de la familia.
 */
function brasilFamilyOf(p) {
  const [base, suffix] = articleParts(p.code);
  if (!base) return [];
  const list = PRODUCTS.filter(q => q.id !== p.id && !isLocalProduct(q) && articleParts(q.code)[0] === base);
  const same = list.filter(q => articleParts(q.code)[1] === suffix);
  const rest = list.filter(q => articleParts(q.code)[1] !== suffix);
  return [...same, ...rest];
}

function brasilColorOf(productId, colorCode) {
  const product = PRODUCT_BY_ID.get(String(productId || ''));
  if (!product || isLocalProduct(product)) return null;
  const color = (product.colors || []).find(c => String(c.code) === String(colorCode));
  return color ? { product, color } : null;
}

/** Fotos de un color de Brasil (la cargada a mano en ese artículo, si hay; los recortes de la grilla del PDF no sirven). */
function brasilColorPhotos(product, color) {
  const custom = (getMeta(product.id).colorImages || {})[String(color.code)];
  if (custom) return { image: custom, images: [custom] };
  const own = String(color.image || '');
  const usable = own && !/(^|\/)assets\/colors\/lupo-/.test(own) ? own : '';
  const gallery = (Array.isArray(color.images) ? color.images : []).filter(Boolean);
  const image = usable || gallery[0] || '';
  return { image, images: image ? [image, ...gallery.filter(x => x !== image)] : [] };
}

/** Color del producto argentino que ya corresponde a un color de Brasil (6140 ↔ 614, o mismo nombre). */
function matchingLocalColor(colors, brColor) {
  const brCode = String(brColor.code || '');
  const brName = foldColorName(translateColorName(brColor.name));
  return colors.find(c => {
    const code = String(c.code || '');
    if (c.fromBrasil && c.fromBrasil.color === brCode) return true;
    if (code === brCode) return true;
    if (/^\d{3}$/.test(code) && /^\d{4}$/.test(brCode) && brCode.startsWith(code)) return true;
    return brName && foldColorName(c.name) === brName;
  }) || null;
}

function brasilColorOptions(p) {
  const colors = resolvedColors(p, { includeHidden: true });
  return brasilFamilyOf(p).map(q => ({
    id: q.id,
    code: q.code,
    name: resolvedName(q),
    catalog: q.catalog,
    colors: (q.colors || []).map(c => {
      const photos = brasilColorPhotos(q, c);
      const match = matchingLocalColor(colors, c);
      return {
        code: String(c.code),
        name: translateColorName(c.name),
        hex: c.hex || '',
        image: photos.image,
        photoCount: photos.images.length,
        localCode: match ? String(match.code) : '',
        localName: match ? match.name : '',
        localHasPhoto: Boolean(match && match.image && !/(^|\/)assets\/colors\/lupo-/.test(String(match.image))),
        linked: Boolean(match && (
          (match.fromBrasil && match.fromBrasil.product === q.id && match.fromBrasil.color === String(c.code)) ||
          (match.hasCustomImage && photos.image && match.image === photos.image)
        ))
      };
    })
  })).filter(q => q.colors.length);
}

function findProductColor(p, code) {
  return resolvedColors(p, { includeHidden: true }).find(c => String(c.code) === String(code)) || null;
}

function setColorImage(id, colorCode, imagePath) {
  const meta = getMeta(id);
  const colorImages = { ...(meta.colorImages || {}) };
  if (imagePath) colorImages[colorCode] = imagePath;
  else delete colorImages[colorCode];
  return setMeta(id, { colorImages });
}

async function saveDataUrl(productId, dataUrl, suffix = '') {
  const match = String(dataUrl || '').match(/^data:(image\/(jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return { error: 'Usá una imagen JPG, PNG o WEBP.' };
  const mimeExt = match[2].toLowerCase();
  const ext = mimeExt === 'jpeg' || mimeExt === 'jpg' ? 'jpg' : mimeExt;
  const contentType = `image/${ext === 'jpg' ? 'jpeg' : ext}`;
  const buf = Buffer.from(match[3].replace(/\s/g, ''), 'base64');
  if (!buf.length) return { error: 'La imagen está vacía.' };
  // Vercel Functions limit request bodies to ~4.5 MB; keep a safe decoded margin.
  const maxBytes = IS_VERCEL ? 3.5 * 1024 * 1024 : 6 * 1024 * 1024;
  if (buf.length > maxBytes) {
    return { error: IS_VERCEL ? 'La imagen no puede superar ~3.5 MB en producción.' : 'La imagen no puede superar 6 MB.' };
  }
  const safeId = String(productId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'producto';
  const safeSuffix = String(suffix || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  return saveImageFile(`${safeId}${safeSuffix ? `-${safeSuffix}` : ''}-${Date.now()}.${ext}`, buf, contentType);
}

async function saveImageFile(filename, buf, contentType) {
  if (USE_PG) {
    // En Vercel el disco es temporal: la foto se guarda en Postgres y se sirve desde ahí.
    try {
      await savePgFile({ name: filename, kind: 'upload', contentType, data: buf });
    } catch (err) {
      return { error: `No se pudo guardar la imagen: ${err.message}` };
    }
    return { path: `/assets/uploads/${filename}` };
  }

  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const abs = path.join(UPLOADS_DIR, filename);
  try {
    fs.writeFileSync(abs, buf);
  } catch (err) {
    return { error: `No se pudo guardar la imagen: ${err.message}` };
  }
  return { path: IS_VERCEL ? `/assets/uploads/${filename}` : `assets/uploads/${filename}` };
}

/** Galería de fotos: la original, o solo la subida a mano si no es una de la galería. */
function galleryWith(images, custom) {
  const list = Array.isArray(images) ? images.filter(Boolean) : [];
  if (!custom) return list;
  return list.includes(custom) ? list : [custom];
}

/** Ruta o URL de una foto tal como la manda el navegador (sin "/" inicial ni "?v="). */
function plainPhotoSrc(src) {
  const value = String(src || '').trim();
  if (/^https?:\/\//i.test(value)) return value;
  return value.replace(/^\//, '').replace(/\?.*$/, '');
}

/** Fotos que ya tiene el producto (originales, de cada color y sus galerías). */
function productPhotoSet(p) {
  const out = new Set();
  const add = v => { if (v) out.add(String(v)); };
  add(p.image);
  (p.images || []).forEach(add);
  (p.colors || []).forEach(c => { add(c.image); (c.images || []).forEach(add); });
  return out;
}

const STORE_PHOTO_PREFIX = 'foto-tienda-';
const isStorePhoto = src => path.basename(String(src || '')).startsWith(STORE_PHOTO_PREFIX);

/**
 * Guarda una copia propia de una foto de la tienda y devuelve su ruta. El nombre sale del link,
 * así la misma foto no se guarda dos veces. Si no se puede copiar, queda el link.
 */
async function copyStorePhoto(src) {
  if (!src || STORE_COPIES[src]) return STORE_COPIES[src] || src;
  const buf = await fetchImageBuffer(src);
  if (!buf?.length) {
    console.warn('No se pudo copiar la foto de la tienda:', src);
    return src;
  }
  const ext = buf.subarray(8, 12).toString('latin1') === 'WEBP' ? 'webp'
    : buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg'
      : buf.subarray(1, 4).toString('latin1') === 'PNG' ? 'png' : '';
  if (!ext) return src;
  const hash = crypto.createHash('sha1').update(src).digest('hex').slice(0, 16);
  const saved = await saveImageFile(`${STORE_PHOTO_PREFIX}${hash}.${ext}`, buf, `image/${ext === 'jpg' ? 'jpeg' : ext}`);
  if (saved.error) console.warn('No se pudo guardar la foto de la tienda:', saved.error);
  return saved.path ? saved.path.replace(/^\//, '') : src;
}

/** El artículo de la tienda con sus fotos copiadas (de a pocas, para no cargar la tienda). */
async function copyStorePhotos(product) {
  const urls = [...productPhotoSet(product)];
  const copies = new Map();
  for (let i = 0; i < urls.length; i += 4) {
    await Promise.all(urls.slice(i, i + 4).map(async src => copies.set(src, await copyStorePhoto(src))));
  }
  const copy = src => copies.get(src) || src;
  return {
    ...product,
    image: copy(product.image),
    images: product.images.map(copy),
    colors: product.colors.map(c => ({ ...c, image: copy(c.image), images: c.images.map(copy) }))
  };
}

/** Borra las copias de un artículo de la tienda que ya no usa ningún otro. */
async function deleteUnusedStorePhotos(product) {
  const used = new Set((db.storeProducts || []).flatMap(p => [...productPhotoSet(p)]));
  for (const src of product ? productPhotoSet(product) : []) {
    if (isStorePhoto(src) && !used.has(src)) await deleteUploadFile(src);
  }
}

/** Borra una foto subida a mano. Las copias de la tienda son de la galería y no se tocan. */
async function deleteUpload(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/');
  if (!rel || isStorePhoto(rel)) return;
  return deleteUploadFile(rel);
}

async function deleteUploadFile(rel) {
  if (/^https?:\/\//i.test(rel)) return;
  const normalized = rel.replace(/^\//, '');
  if (!normalized.startsWith('assets/uploads/')) return;
  const filename = path.basename(normalized);
  if (USE_PG) {
    try { await deletePgFile(filename); } catch (err) { console.warn('No se pudo borrar la imagen:', err.message); }
  }
  const abs = path.join(UPLOADS_DIR, filename);
  if (abs.startsWith(UPLOADS_DIR) && fs.existsSync(abs)) {
    try { fs.unlinkSync(abs); } catch {}
  }
}

async function persistOrder(token, filename, content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const ext = Buffer.isBuffer(content) ? 'xlsx' : 'xls';
  if (USE_PG) {
    await savePgFile({
      name: `order-${token}`,
      kind: 'order',
      contentType: ext === 'xlsx' ? XLSX_MIME : 'application/vnd.ms-excel; charset=utf-8',
      filename: filename || `pedido-lupo.${ext}`,
      data: buffer
    });
    return;
  }
  fs.mkdirSync(ORDERS_DIR, { recursive: true });
  fs.writeFileSync(path.join(ORDERS_DIR, `${token}.${ext}`), buffer);
  fs.writeFileSync(
    path.join(ORDERS_DIR, `${token}.meta.json`),
    JSON.stringify({ filename: filename || `pedido-lupo.${ext}` })
  );
}

async function readOrder(token) {
  if (USE_PG) {
    const file = await readPgFile(`order-${token}`);
    if (file) {
      return { token, filename: file.filename || 'pedido-lupo.xlsx', content: file.data, mime: file.contentType };
    }
  }
  const metaPath = path.join(ORDERS_DIR, `${token}.meta.json`);
  let meta = null;
  if (fs.existsSync(metaPath)) {
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
  }
  const xlsxPath = path.join(ORDERS_DIR, `${token}.xlsx`);
  if (fs.existsSync(xlsxPath)) {
    return {
      token,
      filename: meta?.filename || 'pedido-lupo.xlsx',
      content: fs.readFileSync(xlsxPath),
      mime: XLSX_MIME
    };
  }
  const xlsPath = path.join(ORDERS_DIR, `${token}.xls`);
  if (fs.existsSync(xlsPath)) {
    return {
      token,
      filename: meta?.filename || 'pedido-lupo.xls',
      content: fs.readFileSync(xlsPath),
      mime: 'application/vnd.ms-excel; charset=utf-8'
    };
  }
  return null;
}

function parseBadge(raw) {
  const badge = String(raw || '').trim();
  if (!badge) return '';
  return labelById(badge) ? badge : null;
}

function clearLabelFromProducts(labelId) {
  const touched = [];
  for (const id of Object.keys(db.productMeta || {})) {
    if (db.productMeta[id]?.badge === labelId) {
      setMeta(id, { badge: '', badgeText: '' });
      touched.push(id);
    }
  }
  return touched;
}

function parseBadgeText(raw) {
  return String(raw || '').trim().slice(0, 40);
}

function parseSortOrder(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(0, Math.min(999999, Math.round(n)));
}

function productAdminView(p) {
  const meta = getMeta(p.id);
  const published = new Set(db.publishedIds);
  return {
    id: p.id,
    code: p.code,
    name: resolvedName(p),
    originalName: p.name,
    hasCustomName: Boolean(meta.name),
    category: p.category,
    catalog: p.catalog,
    argentinaCatalog: isLocalProduct(p) ? '' : argentinaCatalogOf(p),
    inArgentina: isArgentinaProduct(p),
    origin: productOrigin(p),
    pdf: p.pdf || null,
    page: p.page || null,
    image: resolvedImage(p),
    originalImage: p.image,
    hasCustomImage: Boolean(currentChoice(p, meta.image)),
    images: galleryWith(p.images, currentChoice(p, meta.image)),
    colors: resolvedColors(p, { includeHidden: true }),
    sizes: resolvedSizes(p),
    originalSizes: p.sizes || '',
    hasCustomSizes: Array.isArray(meta.sizes) && meta.sizes.length > 0,
    // Código de talle del Excel de Brasil para cada talle ('' = no lo conocemos).
    sizeCodes: Object.fromEntries(sizesFromValue(resolvedSizes(p)).map(sz => [sz, brasilSizeCode(sz)])),
    stock: meta.stock && typeof meta.stock === 'object' ? meta.stock : {},
    showStock: meta.showStock !== false,
    discontinued: isDiscontinued(p),
    discontinuedInCatalog: Boolean(p.discontinued),
    badge: meta.badge || '',
    badgeText: meta.badgeText || '',
    sortOrder: Number.isFinite(meta.sortOrder) ? meta.sortOrder : null,
    fobUsd: p.fobUsd ?? null,
    published: published.has(p.id),
    storeUrl: p.store?.url || ''
  };
}

function catalogCover(pdf, image) {
  const raw = String(pdf || '');
  if (raw.startsWith('http')) return image || '';
  const base = path.basename(raw, '.pdf');
  return base ? `assets/pages/${base}-001.jpg` : (image || '');
}

function catalogSummaries(list) {
  const map = new Map();
  for (const p of list) {
    if (!map.has(p.catalog)) {
      map.set(p.catalog, {
        catalog: p.catalog,
        cover: catalogCover(p.pdf, p.image),
        pdf: p.pdf,
        count: 0
      });
    }
    map.get(p.catalog).count += 1;
  }
  return sortCatalogSummaries([...map.values()]);
}

/**
 * Stock que se muestra para un producto: el de LupoHub si lo encuentra por código/color/talle,
 * si no el cargado a mano en el admin. Las claves usan los talles tal como están en el catálogo.
 */
function effectiveStock(p, lupohubIndex) {
  const manual = getMeta(p.id).stock;
  if (lupohubIndex) {
    const raw = lupohubStockMapFor(lupohubIndex, p.code, resolvedColors(p));
    if (raw) {
      const sizes = sizesFromValue(resolvedSizes(p));
      const bySize = new Map(sizes.map(sz => [normSize(sz), sz]));
      const out = {};
      for (const [key, qty] of Object.entries(raw)) {
        const [size, color] = key.split('|');
        const catalogSize = bySize.get(size);
        if (catalogSize) out[stockKey(catalogSize, color)] = qty;
      }
      if (Object.keys(out).length) return out;
    }
  }
  return manual && typeof manual === 'object' ? manual : null;
}

async function loadLupohubIndex() {
  if (!USE_LUPOHUB) return null;
  const items = await getLupohubItems();
  return items ? indexLupohubItems(items) : null;
}

function catalogProduct(p, priceArs, { includeFob = false, priceArsOriginal = null, forArgentina = false, includeStock = true, stock: stockOverride } = {}) {
  const meta = getMeta(p.id);
  const item = {
    id: p.id,
    code: p.code,
    name: resolvedName(p),
    category: p.category,
    catalog: forArgentina ? (argentinaCatalogOf(p) || p.catalog) : p.catalog,
    pdf: p.pdf,
    page: p.page,
    image: resolvedImage(p),
    hasCustomImage: Boolean(currentChoice(p, meta.image)),
    images: galleryWith(p.images, currentChoice(p, meta.image)),
    colors: resolvedColors(p).map(({ code, name, hex, image, images, hasCustomImage }) => ({ code, name, hex, image, images, hasCustomImage })),
    sizes: resolvedSizes(p),
    // null = no se informa stock (sin sesión, cliente sin permiso o producto oculto).
    stock: !includeStock
      ? null
      : (stockOverride !== undefined ? stockOverride : (meta.stock && typeof meta.stock === 'object' ? meta.stock : null)),
    description: p.description || '',
    tech: p.tech || [],
    discontinued: isDiscontinued(p),
    badge: meta.badge || '',
    badgeText: meta.badgeText || '',
    sortOrder: Number.isFinite(meta.sortOrder) ? meta.sortOrder : null,
    priceArs: Number.isFinite(priceArs) ? priceArs : null,
    priceArsOriginal: Number.isFinite(priceArsOriginal) ? priceArsOriginal : null
  };
  if (includeFob) item.fobUsd = Number.isFinite(p.fobUsd) ? p.fobUsd : null;
  return item;
}

function loadCatalogRegistry() {
  const registryPath = path.join(ROOT, 'catalogs.json');
  if (!fs.existsSync(registryPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function adminCatalogSummaries() {
  const counts = new Map();
  const fobCounts = new Map();
  for (const p of PRODUCTS) {
    counts.set(p.catalog, (counts.get(p.catalog) || 0) + 1);
    if (Number.isFinite(p.fobUsd)) fobCounts.set(p.catalog, (fobCounts.get(p.catalog) || 0) + 1);
    if (!isLocalProduct(p)) {
      const assigned = argentinaCatalogOf(p);
      if (assigned) counts.set(assigned, (counts.get(assigned) || 0) + 1);
    }
  }
  return loadCatalogRegistry().map(entry => {
    const abs = path.join(ROOT, entry.pdf || '');
    const exists = Boolean(entry.pdf && fs.existsSync(abs));
    const size = exists ? fs.statSync(abs).size : 0;
    return {
      id: entry.id,
      name: entry.name,
      pdf: entry.pdf,
      origin: entry.origin || 'brasil',
      exists,
      size,
      productCount: counts.get(entry.name) || 0,
      fobCount: fobCounts.get(entry.name) || 0
    };
  });
}

const IVA_RATE = 0.21;
// Pedido mínimo mayorista: subtotal sin IVA. Se puede cambiar con la variable MIN_ORDER_ARS.
const MIN_ORDER_ARS = (() => {
  const n = Number(process.env.MIN_ORDER_ARS);
  return Number.isFinite(n) && n >= 0 && String(process.env.MIN_ORDER_ARS || '').trim() !== '' ? n : 200000;
})();
const IVA_NOTE = 'Los precios no incluyen IVA. Todo se factura siempre (IVA 21% aparte).';

function formatArsServer(n) {
  return Number(n || 0).toLocaleString('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 });
}

function minOrderError(items) {
  if (!MIN_ORDER_ARS) return '';
  const { subtotal } = orderTotalsArs(items);
  if (subtotal >= MIN_ORDER_ARS) return '';
  const missing = MIN_ORDER_ARS - subtotal;
  return `El pedido mínimo es de ${formatArsServer(MIN_ORDER_ARS)} + IVA. Te faltan ${formatArsServer(missing)} para poder enviarlo.`;
}

function orderTotalsArs(items) {
  const subtotal = items.reduce((sum, item) => {
    if (!Number.isFinite(item.priceArs)) return sum;
    return sum + item.priceArs * Number(item.qty || 0);
  }, 0);
  const iva = Math.round(subtotal * IVA_RATE * 100) / 100;
  const total = Math.round((subtotal + iva) * 100) / 100;
  return { subtotal, iva, total };
}

function buildOrderExcelRows({ clientName, username, items, notes, currency = 'ARS', kind = '' }) {
  const isFob = currency === 'USD';
  const priceKey = isFob ? 'fobUsd' : 'priceArs';
  const priceLabel = isFob ? 'Precio FOB USD' : 'Precio ARS';
  const totalLabel = isFob ? 'Total FOB USD' : 'Total ARS';
  const header = ['Codigo', 'Producto', 'Talle', 'Color', 'Cantidad', priceLabel, totalLabel];
  const body = items.map(item => {
    const price = Number.isFinite(item[priceKey]) ? item[priceKey] : null;
    const total = price != null ? price * Number(item.qty || 0) : null;
    const color = item.colorName || item.colorCode || '';
    const qty = Number(item.qty || 0);
    return [
      item.code,
      item.name || '',
      item.size || '',
      color,
      Number.isFinite(qty) ? qty : 0,
      price != null ? Number(price.toFixed(2)) : '',
      total != null ? Number(total.toFixed(2)) : ''
    ];
  });
  const qtyTotal = items.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  const moneyTotal = items.reduce((sum, item) => {
    if (!Number.isFinite(item[priceKey])) return sum;
    return sum + item[priceKey] * Number(item.qty || 0);
  }, 0);
  const info = [
    ['Cliente', clientName],
    ['Usuario', username],
    ['Tipo', kind || (isFob ? 'Pedido Brasil (FOB)' : 'Pedido mayorista')],
    ['Fecha', new Date().toLocaleString('es-AR')],
    ['Unidades', qtyTotal]
  ];
  if (isFob) {
    info.push([totalLabel, Number(moneyTotal.toFixed(2))]);
  } else {
    const { subtotal, iva, total } = orderTotalsArs(items);
    info.push(
      ['Subtotal ARS', Number(subtotal.toFixed(2))],
      ['IVA 21%', Number(iva.toFixed(2))],
      ['Total con IVA', Number(total.toFixed(2))],
      ['Aclaración', IVA_NOTE]
    );
  }
  info.push(['Notas', notes || '']);
  return [...info, [], header, ...body];
}

/** El Excel de un pedido Brasil de un cliente va en pesos (no muestra el FOB); el del admin, en FOB. */
function brasilExcelCurrency(user) {
  return user && user.role !== 'admin' ? { currency: 'ARS', kind: 'Pedido Brasil' } : { currency: 'USD' };
}

function buildOrderExcelXlsx(opts) {
  return buildXlsx(buildOrderExcelRows(opts));
}

/**
 * Código de talle de Lupo Brasil (3 dígitos) que va adelante del color (4 dígitos) en "Talle/color".
 * Ej.: talle P (130) + color 1110 = 1301110.
 */
const BRASIL_SIZE_CODES = {
  P: '130', M: '140', G: '150', GG: '160', XG: '180', XXG: '200', XXXG: '220',
  // Talle único: en el catálogo aparece como "U", "ÚNICO", "ÚNICO (38 a 42)" o "TU".
  U: '170', UNICO: '170', TU: '170', TALLEUNICO: '170',
  // Medias
  '34A39': '170', '37A40': '140', '41A44': '150', '45A48': '160'
};

function brasilSizeKey(raw) {
  return String(raw || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*\)/, '')
    .trim().toUpperCase().replace(/[\s.]+/g, '');
}

/** Código de talle de Brasil ('' si no lo conocemos). */
function brasilSizeCode(raw) {
  return BRASIL_SIZE_CODES[brasilSizeKey(raw)] || '';
}

function brasilTalleColor(item) {
  const size = brasilSizeKey(item.size);
  // Solo los códigos numéricos de Lupo (ej. 0110); un código armado con el nombre (ej. BORDO2) no sirve.
  const rawColor = String(item.colorCode || '').trim();
  const colorDigits = /^\d+$/.test(rawColor) ? rawColor : '';
  const sizeCode = BRASIL_SIZE_CODES[size] || '';
  if (sizeCode && colorDigits) return `${sizeCode}${colorDigits.padStart(4, '0')}`;
  // Sin código conocido: dejamos el talle y el color a la vista para completarlo a mano.
  return [size || '?', colorDigits || item.colorName || item.colorCode || '?'].join(' / ');
}

/**
 * Excel del pedido Brasil con el formato que usa Lupo: ARTICULO | Talle/color | Qtd. Pedido,
 * una fila vacía, las líneas ordenadas por artículo y talle/color, y la suma de cantidades al final.
 */
function buildBrasilOrderXlsx(items) {
  const byKey = new Map();
  for (const item of items) {
    const article = String(item.code || '').trim();
    const talleColor = brasilTalleColor(item);
    const key = `${article}|${talleColor}`;
    const line = byKey.get(key);
    if (line) line.qty += Number(item.qty) || 0;
    else byKey.set(key, { article, talleColor, qty: Number(item.qty) || 0 });
  }
  const lines = [...byKey.values()].sort((a, b) =>
    a.article.localeCompare(b.article, 'es', { numeric: true })
    || a.talleColor.localeCompare(b.talleColor, 'es', { numeric: true }));
  const head = ['ARTICULO', 'Talle/color', 'Qtd. Pedido'].map(v => ({ v, s: 2 }));
  const body = lines.map(l => [{ v: l.article, s: 1 }, { v: l.talleColor, s: 1 }, { v: l.qty, s: 3 }]);
  const firstRow = 3;
  const lastRow = firstRow + body.length - 1;
  const total = body.length ? [null, null, { f: `SUM(C${firstRow}:C${lastRow})`, s: 3 }] : [];
  return buildXlsx([head, [], ...body, total], { cols: [12, 11, 12], freezeRow: 1 });
}

function orderExcelPayload(filename, buffer) {
  return {
    filename,
    mime: XLSX_MIME,
    xlsxBase64: buffer.toString('base64')
  };
}

function publicBaseUrl(req) {
  // En producción: PUBLIC_BASE_URL=https://catalogo.lupo.ar para que los links de pedidos usen el dominio propio.
  const fixed = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (fixed) return fixed;
  const host = req.get('x-forwarded-host') || req.get('host');
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  return `${proto}://${host}`;
}

function normalizeWhatsapp(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return '';
  return digits;
}

function requireAuth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) {
    req.session = {};
    return res.status(401).json({ error: 'No autenticado' });
  }
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'No autorizado' });
    next();
  });
}

function sendHtmlIfAuth(file, role) {
  return (req, res) => {
    const user = getSessionUser(req);
    if (!user) return res.redirect('/login');
    if (role === 'brasil' ? !canOrderBrasil(user) : (role && user.role !== role)) return res.redirect('/');
    res.sendFile(path.join(ROOT, file));
  };
}

function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (IS_VERCEL) return 'lupo-vercel-change-SESSION_SECRET';
  return db.sessionSecret || 'lupo-dev-secret';
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function encodeSession(data) {
  const payload = Buffer.from(JSON.stringify(data || {})).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function decodeSession(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return {};
  const expected = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  const left = crypto.createHash('sha256').update(sig).digest();
  const right = crypto.createHash('sha256').update(expected).digest();
  if (!crypto.timingSafeEqual(left, right)) return {};
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function cookieSession(req, res, next) {
  req.session = decodeSession(parseCookies(req.headers.cookie)['lupo.sid']);
  const writeCookie = () => {
    const secure = IS_VERCEL || req.secure || req.get('x-forwarded-proto') === 'https';
    const flags = `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
    if (!req.session?.username && !req.session?.userId) {
      res.append('Set-Cookie', `lupo.sid=; ${flags}; Max-Age=0`);
      return;
    }
    const payload = {
      username: req.session.username || getUserById(req.session.userId)?.username || null,
      userId: req.session.userId || null
    };
    res.append('Set-Cookie', `lupo.sid=${encodeSession(payload)}; ${flags}; Max-Age=${7 * 24 * 60 * 60}`);
  };
  const origJson = res.json.bind(res);
  const origRedirect = res.redirect.bind(res);
  const origSendFile = res.sendFile.bind(res);
  const origSend = res.send.bind(res);
  let written = false;
  const writeOnce = () => {
    if (written) return;
    written = true;
    writeCookie();
  };
  res.json = (...args) => { writeOnce(); return origJson(...args); };
  res.redirect = (...args) => { writeOnce(); return origRedirect(...args); };
  res.sendFile = (...args) => { writeOnce(); return origSendFile(...args); };
  res.send = (...args) => { writeOnce(); return origSend(...args); };
  next();
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));
// El formulario de lupo.ar envía FormData (multipart) con fetch: solo campos de texto, sin archivos.
app.use('/api/solicitud-mayorista', express.raw({ type: 'multipart/form-data', limit: '50kb' }), (req, res, next) => {
  if (!Buffer.isBuffer(req.body)) return next();
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(req.get('content-type') || '');
  const fields = {};
  if (boundary) {
    for (const part of req.body.toString('utf8').split(`--${boundary[1] || boundary[2]}`)) {
      const sep = part.indexOf('\r\n\r\n');
      if (sep === -1) continue;
      const name = /name="([^"]*)"/i.exec(part.slice(0, sep));
      if (!name || /filename=/i.test(part.slice(0, sep))) continue;
      fields[name[1]] = part.slice(sep + 4).replace(/\r\n$/, '');
    }
  }
  req.body = fields;
  next();
});

app.get('/api/health', async (req, res) => {
  try {
    await dbReadyPromise();
    await activity.prune();
    return res.json({
      ok: true,
      persistencia: USE_PG ? 'postgres' : (USE_REMOTE_DB ? 'db.json-remoto' : 'db.json'),
      puedeGuardar: USE_PG || USE_REMOTE_DB || !IS_VERCEL
    });
  } catch (err) {
    return res.status(503).json({ ok: false, error: err.message || 'Base no disponible' });
  }
});

app.use(ensureDb);
// Admin, login, pedidos y API privada: nunca en Google.
app.use((req, res, next) => {
  if (/^\/(admin|login|brasil|pedido|orders)(\/|$)|^\/api\/(?!catalog$|catalogs\/)/.test(req.path)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
  next();
});
app.use(cookieSession);

const staticImageHeaders = {
  maxAge: '30d',
  etag: true,
  lastModified: true,
  setHeaders(res, filePath) {
    if (/\.(jpe?g|png|webp|gif|svg)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
    }
  }
};
app.use('/orders', express.static(path.join(ROOT, 'orders')));
app.use('/assets/uploads', express.static(UPLOADS_DIR, staticImageHeaders));
if (USE_PG) {
  app.get('/assets/uploads/:name', async (req, res, next) => {
    try {
      const name = path.basename(String(req.params.name || ''));
      const file = await readPgFile(name);
      if (!file || file.kind !== 'upload') return next();
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
      res.send(file.data);
    } catch (err) {
      next(err);
    }
  });
}
app.use('/assets', express.static(path.join(ROOT, 'assets'), staticImageHeaders));
app.use('/pdfs', express.static(path.join(ROOT, 'pdfs'), { maxAge: '7d' }));
app.use('/js', express.static(path.join(ROOT, 'js'), { maxAge: '1d' }));
app.get('/styles.css', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(ROOT, 'styles.css'));
});
app.get('/landing.css', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(ROOT, 'landing.css'));
});
app.get('/app.js', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(ROOT, 'app.js'));
});
app.get('/logo.svg', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(path.join(ROOT, 'logo.svg'));
});

app.get('/favicon.ico', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(path.join(ROOT, 'favicon.ico'));
});

app.get('/login', (req, res) => {
  const user = getSessionUser(req);
  if (user) return res.redirect(user.role === 'admin' ? '/admin' : '/');
  res.sendFile(path.join(ROOT, 'login.html'));
});
// Portada: quien no tiene usuario ve la landing de la marca; los clientes van directo al catálogo.
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  if (seo.isPreviewHost(req)) res.setHeader('X-Robots-Tag', 'noindex');
  const opts = { base: seo.siteBaseUrl(req, IS_VERCEL), noindex: seo.isPreviewHost(req) };
  if (getSessionUser(req)) return res.type('html').send(seo.renderHome(opts));
  res.type('html').send(seo.renderLanding(opts));
});
// El catálogo es público: cualquiera lo ve, pero los precios solo con usuario.
app.get('/catalogo', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  if (seo.isPreviewHost(req)) res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(seo.renderHome({ base: seo.siteBaseUrl(req, IS_VERCEL), noindex: seo.isPreviewHost(req) }));
});

// Página pública de cada producto (para Google y para compartir): abre el catálogo con la ficha del producto.
app.get('/producto/:slug', (req, res) => {
  const index = publicSeoIndex();
  const slug = String(req.params.slug || '').toLowerCase();
  const entry = index.bySlug.get(slug);
  if (!entry) {
    const moved = seo.findMovedProduct(index, slug);
    if (moved) return res.redirect(301, moved.url);
    res.status(404).setHeader('X-Robots-Tag', 'noindex');
    return res.type('html').send(seo.renderHome({ base: seo.siteBaseUrl(req, IS_VERCEL), noindex: true }));
  }
  res.setHeader('Cache-Control', 'no-cache');
  if (seo.isPreviewHost(req)) res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(seo.renderProduct({ base: seo.siteBaseUrl(req, IS_VERCEL), entry, noindex: seo.isPreviewHost(req) }));
});

app.get('/robots.txt', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  if (seo.isPreviewHost(req)) return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  res.type('text/plain').send(seo.renderRobots(seo.siteBaseUrl(req, IS_VERCEL)));
});

app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('application/xml').send(seo.renderSitemap(seo.siteBaseUrl(req, IS_VERCEL), publicSeoIndex()));
});
app.get('/brasil', sendHtmlIfAuth('catalogo-app.html', 'brasil'));
app.get('/brasil/pedido', sendHtmlIfAuth('pedido-brasil.html', 'brasil'));
app.get('/admin', sendHtmlIfAuth('admin.html', 'admin'));

app.post('/api/login', async (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = db.users.find(u => u.username.toLowerCase() === username);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  }
  req.session = { username: user.username, userId: user.id };
  await track(req, user, 'login');
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  req.session = {};
  res.json({ ok: true });
});

const CONTACT_MESSAGE = 'Hola Ariel, quiero acceso al catálogo mayorista de Lupo para ver los precios.';

function publicContact() {
  const phone = normalizeWhatsapp(db.settings?.whatsappNumber);
  return {
    whatsappNumber: phone,
    contactMessage: CONTACT_MESSAGE,
    contactUrl: phone ? `https://wa.me/${phone}?text=${encodeURIComponent(CONTACT_MESSAGE)}` : ''
  };
}

app.get('/api/public-config', (req, res) => {
  res.json(publicContact());
});

app.get('/api/me', (req, res) => {
  const user = getSessionUser(req);
  if (!user) {
    return res.json({
      user: null,
      pricesVisible: false,
      priceListName: null,
      discountPercent: 0,
      ...publicContact()
    });
  }
  req.user = user;
  res.json({
    user: publicUser(req.user),
    pricesVisible: true,
    priceListName: null, // el nombre de la lista no se muestra al cliente
    discountPercent: parseDiscountPercent(req.user.discountPercent),
    minOrderArs: MIN_ORDER_ARS,
    ivaNote: IVA_NOTE,
    whatsappNumber: normalizeWhatsapp(db.settings?.whatsappNumber)
  });
});

// Clave que usa el bot de WhatsApp para crear usuarios mayoristas. Se crea sola la primera vez
// (o se fija con la variable BOT_API_KEY) y se ve en /admin → WhatsApp para pegarla en el bot.
async function botKey() {
  const env = String(process.env.BOT_API_KEY || '').trim();
  if (env) return env;
  db.settings = db.settings || {};
  if (!db.settings.botKey) {
    db.settings.botKey = crypto.randomBytes(24).toString('base64url');
    await saveDb(db, { kv: ['settings'] });
  }
  return db.settings.botKey;
}

// Lista de precios para un mayorista nuevo según su zona: la elegida en /admin o, si no hay,
// la última cuyo nombre diga Capital/AMBA o Interior.
function botListFor(zona) {
  const key = zona === 'interior' ? 'botListInterior' : 'botListAmba';
  const chosen = getListById(db.settings?.[key]);
  if (chosen) return chosen;
  const re = zona === 'interior' ? /interior/i : /capital|amba|caba/i;
  return [...db.priceLists].reverse().find(l => re.test(l.name)) || null;
}

const PASS_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
function newPassword() {
  return Array.from(crypto.randomBytes(8), b => PASS_CHARS[b % PASS_CHARS.length]).join('');
}
function usernameBase(name) {
  const base = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 14);
  return base.length >= 3 ? base : 'mayorista';
}

// Crea un cliente mayorista con un usuario libre a partir del nombre (ej. "sandradelroio", "sandradelroio8553").
async function createWholesaleUser({ name, phone, zona, list, password, createdBy, extra = {} }) {
  const base = usernameBase(name);
  const tail = String(phone || '').slice(-4) || String(Math.floor(1000 + Math.random() * 9000));
  for (let i = 0; i < 8; i++) {
    const username = i === 0 ? base : `${base}${i === 1 ? tail : tail + i}`;
    if (db.users.some(u => u.username.toLowerCase() === username)) continue;
    const candidate = {
      ...extra,
      id: uid(), username, name: name || username, passwordHash: hashPassword(password),
      role: 'cliente', priceListId: list.id, discountPercent: 0, showStock: false,
      phone, zona, createdBy, createdAt: new Date().toISOString()
    };
    try {
      if (USE_PG) await insertPgUser(candidate);
      db.users.push(candidate);
      if (!USE_PG) await saveDb(db);
      return candidate;
    } catch (err) {
      if (!/duplicate|unique/i.test(String(err?.message))) throw err;
    }
  }
  throw new Error('No se pudo crear el usuario');
}

app.post('/api/bot/wholesale-user', async (req, res) => {
  const got = String(req.get('x-bot-key') || '');
  const want = await botKey();
  if (!got || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) {
    return res.status(401).json({ error: 'Clave del bot incorrecta' });
  }
  const phone = String(req.body?.phone || '').replace(/\D/g, '').slice(0, 20);
  const zona = String(req.body?.zona || '').toLowerCase() === 'interior' ? 'interior' : 'amba';
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const list = botListFor(zona);
  if (!list) return res.status(400).json({ error: `No hay lista de precios para ${zona === 'interior' ? 'Interior' : 'AMBA'}. Elegila en /admin → WhatsApp.` });
  const password = newPassword();
  let user = phone ? db.users.find(u => u.phone === phone && u.role !== 'admin') : null;
  let created = false;
  if (user) {
    user.passwordHash = hashPassword(password);
    user.priceListId = list.id;
    user.zona = zona;
    if (USE_PG) await updatePgUser(user);
    else await saveDb(db);
  } else {
    user = await createWholesaleUser({ name, phone, zona, list, password, createdBy: 'bot-whatsapp' });
    created = true;
  }
  res.json({ ok: true, created, username: user.username, password, listName: list.name, zona, url: publicBaseUrl(req) });
});

// ---------- Solicitud mayorista desde el formulario de lupo.ar ----------
// El formulario de lupo.ar/mayorista apunta acá (action="https://catalogo.lupo.ar/api/solicitud-mayorista").
// Crea el usuario cliente con la lista de su zona, lo deja logueado, le muestra usuario y contraseña,
// y (si en /admin → WhatsApp hay un email de avisos) avisa al admin y le manda los datos al cliente por mail.
const PROVINCIAS = ['Buenos Aires', 'CABA', 'Catamarca', 'Chaco', 'Chubut', 'Córdoba', 'Corrientes', 'Entre Ríos',
  'Formosa', 'Jujuy', 'La Pampa', 'La Rioja', 'Mendoza', 'Misiones', 'Neuquén', 'Río Negro', 'Salta', 'San Juan',
  'San Luis', 'Santa Cruz', 'Santa Fe', 'Santiago del Estero', 'Tierra del Fuego', 'Tucumán'];
const SOLICITUD_ORIGINS = ['https://lupo.ar', 'https://www.lupo.ar'];
const solicitudHits = new Map();

function plainKey(text) {
  return String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
}
function provinciaFrom(raw) {
  const key = plainKey(raw);
  if (!key) return '';
  if (['caba', 'capitalfederal', 'ciudadautonomadebuenosaires', 'ciudaddebuenosaires'].includes(key)) return 'CABA';
  return PROVINCIAS.find(p => plainKey(p) === key) || '';
}
// CABA y provincia de Buenos Aires → lista AMBA; el resto → lista Interior (se eligen en /admin → WhatsApp).
function zonaForProvincia(provincia) {
  return provincia === 'CABA' || provincia === 'Buenos Aires' ? 'amba' : 'interior';
}
function phoneKey(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}
// El formulario de lupo.ar usa nombres con espacios ("Nombre y apellido"); FormSubmit los pasaba a guiones bajos.
function field(body, ...names) {
  const norm = k => plainKey(String(k).replace(/[\s_]+/g, ''));
  for (const name of names) {
    const key = Object.keys(body || {}).find(k => norm(k) === norm(name));
    const v = key === undefined ? undefined : body[key];
    if (v != null && String(v).trim()) return String(Array.isArray(v) ? v.join(', ') : v).trim();
  }
  return '';
}
function solicitudRateLimited(ip) {
  const now = Date.now();
  const hits = (solicitudHits.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
  hits.push(now);
  solicitudHits.set(ip, hits);
  if (solicitudHits.size > 5000) solicitudHits.clear();
  return hits.length > 5;
}

async function avisarSolicitud(data) {
  const to = String(db.settings?.solicitudEmail || process.env.SOLICITUD_EMAIL || '').trim();
  if (!to) return;
  const payload = {
    _subject: data.user ? `Nuevo cliente mayorista: ${data.nombre}` : `Solicitud mayorista (no se creó usuario): ${data.nombre}`,
    _template: 'table',
    Nombre_y_apellido: data.nombre,
    Local_o_Instagram: data.local,
    WhatsApp: data.whatsapp,
    email: data.email,
    Provincia: data.provincia,
    'Líneas_de_interés': data.lineas,
    Resultado: data.resultado
  };
  if (data.user) {
    payload.Usuario_creado = data.user.username;
    payload.Lista_de_precios = data.listName;
    payload._autoresponse = [
      `¡Hola ${data.nombre}! Ya tenés acceso al catálogo mayorista de Lupo con precios.`,
      '',
      `Entrá en ${data.url}/login`,
      `Usuario: ${data.user.username}`,
      `Contraseña: ${data.password}`,
      '',
      'Desde el catálogo podés ver los precios y armar tu pedido.',
      `${IVA_NOTE} Pedido mínimo: ${formatArsServer(MIN_ORDER_ARS)} + IVA.`
    ].join('\n');
  }
  try {
    const r = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(to)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: 'https://lupo.ar', Referer: 'https://lupo.ar/mayorista/' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) console.error('Aviso de solicitud: FormSubmit respondió', r.status, await r.text().catch(() => ''));
  } catch (err) {
    console.error('Aviso de solicitud: no se pudo enviar', err.message);
  }
}

function solicitudPage(res, { title, html, status = 200 }) {
  res.status(status).type('html').send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} | Lupo</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/styles.css?v=32">
<style>.cred{display:grid;gap:10px;margin:0 0 22px;padding:16px;border:1px solid var(--line);font-size:15px}.cred b{font-family:ui-monospace,Menlo,monospace;font-size:17px;letter-spacing:.03em}.login-card .btn{display:block;text-align:center;text-decoration:none}</style>
</head><body class="login-page"><main class="login-wrap">
<a class="brand-link" href="/"><img src="/logo.svg?v=2" alt="Lupo" class="logo-img"></a>
<section class="login-card"><h1>${escapeHtml(title)}</h1>${html}</section>
</main></body></html>`);
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function solicitudCors(req, res) {
  const origin = req.get('origin');
  if (SOLICITUD_ORIGINS.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Accept');
  }
}
// Link de ingreso de un solo uso práctico (vale 30 minutos) para entrar logueado después del formulario.
function loginToken(user) {
  const payload = Buffer.from(JSON.stringify({ u: user.id, e: Date.now() + 30 * 60 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(`acceso.${payload}`).digest('base64url');
  return `${payload}.${sig}`;
}
async function sendAcceso(req, res) {
  const [payload, sig] = String(req.params.token || '').split('.');
  const expected = payload ? crypto.createHmac('sha256', sessionSecret()).update(`acceso.${payload}`).digest('base64url') : '';
  let data = null;
  if (sig && sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch {}
  }
  const user = data && data.e > Date.now() ? getUserById(data.u) : null;
  if (!user || user.role === 'admin') return res.redirect('/login');
  req.session = { username: user.username, userId: user.id };
  await track(req, user, 'acceso');
  res.redirect('/');
}
app.get('/acceso/:token', sendAcceso);
app.get('/api/acceso/:token', sendAcceso);

app.options('/api/solicitud-mayorista', (req, res) => { solicitudCors(req, res); res.sendStatus(204); });

app.post('/api/solicitud-mayorista', async (req, res) => {
  solicitudCors(req, res);
  const wantsJson = req.is('application/json') || /application\/json/.test(req.get('accept') || '') && !/text\/html/.test(req.get('accept') || '');
  const contact = publicContact();
  const fail = (status, message) => wantsJson
    ? res.status(status).json({ ok: false, error: message, contactUrl: contact.contactUrl })
    : solicitudPage(res, {
      status,
      title: 'No pudimos crear tu cuenta',
      html: `<p>${escapeHtml(message)}</p>${contact.contactUrl ? `<a class="btn btn-black" href="${escapeHtml(contact.contactUrl)}">Escribinos por WhatsApp</a>` : ''}
        <p class="login-help"><a href="javascript:history.back()">Volver al formulario</a></p>`
    });

  const body = req.body || {};
  // Anti-spam: campos trampa que una persona no completa (quedan ocultos en el formulario).
  if (field(body, '_honey', 'website', 'empresa_web')) {
    return wantsJson ? res.json({ ok: true }) : solicitudPage(res, { title: 'Solicitud enviada', html: '<p>Recibimos tus datos.</p>' });
  }
  const nombre = field(body, 'Nombre_y_apellido', 'nombre', 'name').slice(0, 80);
  const local = field(body, 'Local_o_Instagram', 'local', 'instagram').slice(0, 120);
  const whatsappRaw = field(body, 'WhatsApp', 'whatsapp', 'telefono', 'phone');
  const email = field(body, 'email', 'Email').toLowerCase().slice(0, 120);
  const provincia = provinciaFrom(field(body, 'Provincia', 'provincia'));
  const lineas = field(body, 'Líneas_de_interés', 'Lineas_de_interes', 'lineas').slice(0, 300);
  const digits = whatsappRaw.replace(/\D/g, '');

  if (nombre.length < 3 || /https?:|www\.|<|>/i.test(nombre + local)) return fail(400, 'Revisá tu nombre y el nombre del local.');
  if (digits.length < 10 || digits.length > 15) return fail(400, 'Revisá el número de WhatsApp: tiene que tener código de área (ej. 11 2345 6789).');
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return fail(400, 'Revisá el email.');
  if (!provincia) return fail(400, 'Elegí tu provincia.');
  if (solicitudRateLimited(req.ip || 'x')) return fail(429, 'Recibimos muchas solicitudes desde tu conexión. Probá de nuevo en un rato.');
  const lastHour = db.users.filter(u => u.createdBy === 'web' && Date.now() - Date.parse(u.createdAt || 0) < 60 * 60 * 1000).length;
  if (lastHour >= 30) return fail(429, 'Estamos recibiendo muchas solicitudes. Probá de nuevo en un rato.');

  const base = { nombre, local, whatsapp: whatsappRaw, email, provincia, lineas, url: publicBaseUrl(req) };
  const existing = db.users.find(u => u.role !== 'admin' &&
    ((u.email && String(u.email).toLowerCase() === email) || (u.phone && phoneKey(u.phone) === phoneKey(digits))));
  if (existing) {
    avisarSolicitud({ ...base, resultado: `Ya tenía usuario: ${existing.username}` });
    return fail(409, 'Ya tenés una cuenta con ese WhatsApp o email. Si no recordás tu usuario o contraseña, escribinos y te los pasamos.');
  }

  const zona = zonaForProvincia(provincia);
  const list = botListFor(zona);
  if (!list) {
    avisarSolicitud({ ...base, resultado: 'No se creó usuario: falta elegir la lista de precios en /admin → WhatsApp' });
    return fail(503, 'Recibimos tus datos y te vamos a contactar a la brevedad.');
  }
  const phone = digits.length === 10 ? `549${digits}` : digits;
  const password = newPassword();
  const user = await createWholesaleUser({
    name: nombre, phone, zona, list, password, createdBy: 'web',
    extra: { email, local, provincia, lineas }
  });
  await avisarSolicitud({ ...base, user, password, listName: list.name, resultado: 'Usuario creado automáticamente' });
  await track(req, user, 'alta', { source: provincia });

  if (wantsJson) {
    return res.json({
      ok: true, success: 'true', username: user.username, password, url: `${base.url}/login`,
      loginUrl: `${base.url}/acceso/${loginToken(user)}`
    });
  }
  req.session = { username: user.username, userId: user.id };
  solicitudPage(res, {
    title: '¡Listo! Ya tenés tu cuenta',
    html: `<p>Hola ${escapeHtml(nombre.split(' ')[0])}, ya podés ver los precios mayoristas y armar tu pedido. Guardá estos datos para volver a entrar:</p>
      <div class="cred"><span>Usuario: <b>${escapeHtml(user.username)}</b></span><span>Contraseña: <b>${escapeHtml(password)}</b></span></div>
      <p class="login-help">${escapeHtml(IVA_NOTE)} Pedido mínimo: ${escapeHtml(formatArsServer(MIN_ORDER_ARS))} + IVA.</p>
      <a class="btn btn-black" href="/">Entrar al catálogo</a>
      <p class="login-help">${(db.settings?.solicitudEmail || process.env.SOLICITUD_EMAIL) ? `También te los mandamos a ${escapeHtml(email)}. ` : ''}Para volver a entrar: ${escapeHtml(base.url.replace(/^https?:\/\//, ''))}/login</p>`
  });
});

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  let key = '';
  let botKeyError = '';
  try {
    key = await botKey();
  } catch (err) {
    botKeyError = `No se pudo generar la clave del bot: ${err.message}`;
  }
  res.json({
    whatsappNumber: db.settings?.whatsappNumber || '',
    botListAmba: botListFor('amba')?.id || '',
    botListInterior: botListFor('interior')?.id || '',
    botKey: key,
    botKeyError,
    botKeyFromEnv: Boolean(String(process.env.BOT_API_KEY || '').trim()),
    apiKey: await catalogApiKey().catch(() => ''),
    apiKeyFromEnv: Boolean(String(process.env.CATALOG_API_KEY || '').trim()),
    apiUrl: `${publicBaseUrl(req)}/api/v1/brasil/products`,
    solicitudEmail: db.settings?.solicitudEmail || '',
    solicitudUrl: `${publicBaseUrl(req)}/api/solicitud-mayorista`
  });
});

app.patch('/api/admin/settings', requireAdmin, async (req, res) => {
  const raw = String(req.body?.whatsappNumber || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (raw && !normalizeWhatsapp(digits)) {
    return res.status(400).json({ error: 'Ingresá un número de WhatsApp válido, con código de país. Ej: 54911...' });
  }
  db.settings = db.settings || {};
  if (req.body?.whatsappNumber !== undefined) db.settings.whatsappNumber = digits;
  if (req.body?.solicitudEmail !== undefined) {
    const email = String(req.body.solicitudEmail || '').trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return res.status(400).json({ error: 'Email inválido' });
    db.settings.solicitudEmail = email;
  }
  if (req.body?.apiKey !== undefined) {
    if (String(process.env.CATALOG_API_KEY || '').trim()) {
      return res.status(400).json({ error: 'La clave de la API viene de la variable CATALOG_API_KEY: cambiala ahí.' });
    }
    const apiKey = String(req.body.apiKey || '').trim();
    if (!/^[A-Za-z0-9._~-]{16,128}$/.test(apiKey)) {
      return res.status(400).json({ error: 'La clave de la API tiene que tener al menos 16 caracteres (letras, números, punto, guion o guion bajo).' });
    }
    db.settings.catalogApiKey = apiKey;
  }
  for (const key of ['botListAmba', 'botListInterior']) {
    if (req.body?.[key] === undefined) continue;
    const id = String(req.body[key] || '');
    if (id && !getListById(id)) return res.status(400).json({ error: 'Lista de precios inválida' });
    db.settings[key] = id;
  }
  await saveDb(db, { kv: ['settings'] });
  res.json({ whatsappNumber: db.settings.whatsappNumber, apiKey: db.settings.catalogApiKey || '', solicitudEmail: db.settings.solicitudEmail || '', botListAmba: botListFor('amba')?.id || '', botListInterior: botListFor('interior')?.id || '' });
});

app.get('/api/admin/labels', requireAdmin, (req, res) => {
  res.json({ labels: db.customLabels || [] });
});

app.post('/api/admin/labels', requireAdmin, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 40);
  const color = parseLabelColor(req.body?.color);
  if (!name) return res.status(400).json({ error: 'Ingresá un nombre para la etiqueta.' });
  if (!color) return res.status(400).json({ error: 'Color inválido.' });
  db.customLabels = db.customLabels || defaultCustomLabels();
  const id = slugLabelId(name);
  const label = { id, name, color, promoTab: Boolean(req.body?.promoTab) };
  db.customLabels.push(label);
  await saveDb(db, { kv: ['customLabels'] });
  res.json({ label, labels: db.customLabels });
});

app.patch('/api/admin/labels/:id', requireAdmin, async (req, res) => {
  const label = labelById(req.params.id);
  if (!label) return res.status(404).json({ error: 'Etiqueta no encontrada' });
  if (req.body?.name != null) {
    const name = String(req.body.name || '').trim().slice(0, 40);
    if (!name) return res.status(400).json({ error: 'El nombre no puede quedar vacío.' });
    label.name = name;
  }
  if (req.body?.color != null) {
    const color = parseLabelColor(req.body.color);
    if (!color) return res.status(400).json({ error: 'Color inválido.' });
    label.color = color;
  }
  if (req.body?.promoTab != null) label.promoTab = Boolean(req.body.promoTab);
  await saveDb(db, { kv: ['customLabels'] });
  res.json({ label, labels: db.customLabels });
});

app.delete('/api/admin/labels/:id', requireAdmin, async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!labelById(id)) return res.status(404).json({ error: 'Etiqueta no encontrada' });
  db.customLabels = (db.customLabels || []).filter(l => l.id !== id);
  if (!db.customLabels.length) db.customLabels = defaultCustomLabels();
  const touched = clearLabelFromProducts(id);
  await saveDb(db, { kv: ['customLabels'], meta: touched });
  res.json({ labels: db.customLabels });
});

/** Precio del cliente para un producto, calculado en el servidor (lista + descuento). */
function userPriceResolver(user) {
  const list = user ? getListById(user.priceListId) : null;
  const priceOf = listPriceGetter(list);
  const prices = {};
  for (const p of PRODUCTS) {
    const price = priceOf(p);
    if (Number.isFinite(price)) prices[p.id] = price;
  }
  const discountPercent = user ? parseDiscountPercent(user.discountPercent) : 0;
  const byCode = new Map();
  for (const p of PRODUCTS) {
    if (!Number.isFinite(prices[p.id])) continue;
    const key = String(p.code || '').trim().toUpperCase();
    if (key && !byCode.has(key)) byCode.set(key, p.id);
  }
  return (productId, code) => {
    let id = productId && PRODUCT_BY_ID.has(productId) && Number.isFinite(prices[productId]) ? productId : null;
    if (!id) id = byCode.get(String(code || '').trim().toUpperCase()) || null;
    if (!id) return null;
    const priced = applyDiscount(prices[id], discountPercent);
    return Number.isFinite(priced.priceArs) ? priced.priceArs : null;
  };
}

function parseMayoristaOrderItems(incoming, user) {
  const priceFor = userPriceResolver(user);
  const items = [];
  for (const raw of incoming) {
    const code = String(raw?.code || '').trim().slice(0, 40);
    const qty = Math.max(1, Math.min(9999, parseInt(raw?.qty, 10) || 0));
    if (!code || !qty) continue;
    // El precio no se toma del navegador: se recalcula con la lista del cliente.
    const productId = String(raw?.productId || '').trim().slice(0, 80);
    const price = priceFor(productId, code);
    items.push({
      productId,
      code,
      name: String(raw?.name || '').trim().slice(0, 160),
      size: String(raw?.size || '').trim().slice(0, 40),
      colorCode: String(raw?.colorCode || '').trim().slice(0, 40),
      colorName: String(raw?.colorName || '').trim().slice(0, 80),
      qty,
      priceArs: Number.isFinite(price) ? price : null
    });
  }
  return items;
}

/** Producto de una línea de pedido Brasil: por id, o por código si el id no llegó. */
function productForOrderLine(productId, code) {
  const byId = productId ? PRODUCT_BY_ID.get(productId) : null;
  if (byId) return byId;
  const key = String(code || '').trim().toUpperCase();
  if (!key) return null;
  return PRODUCTS.find(p => !isLocalProduct(p) && String(p.code || '').trim().toUpperCase() === key)
    || PRODUCTS.find(p => String(p.code || '').trim().toUpperCase() === key) || null;
}

/**
 * Líneas de un pedido Brasil. El admin pide en FOB (como viene del navegador). Un cliente con
 * permiso pide en pesos: el precio se recalcula en el servidor con su lista para Brasil, y el
 * FOB se completa desde el catálogo para que el admin lo vea en Pedidos Brasil.
 */
function parseBrasilOrderItems(incoming, user) {
  const items = [];
  const client = Boolean(user && user.role !== 'admin');
  const priceOf = client ? listPriceGetter(getListById(user.brasilPriceListId)) : null;
  const discountPercent = client ? parseDiscountPercent(user.discountPercent) : 0;
  for (const raw of incoming) {
    const code = String(raw?.code || '').trim().slice(0, 40);
    const qty = Math.max(1, Math.min(9999, parseInt(raw?.qty, 10) || 0));
    if (!code || !qty) continue;
    if (client) {
      const productId = String(raw?.productId || '').trim().slice(0, 80);
      const p = productForOrderLine(productId, code);
      const price = p ? applyDiscount(priceOf(p), discountPercent).priceArs : null;
      items.push({
        productId: p ? p.id : productId,
        code,
        name: String(raw?.name || '').trim().slice(0, 160),
        size: String(raw?.size || '').trim().slice(0, 40),
        colorCode: String(raw?.colorCode || '').trim().slice(0, 40),
        colorName: String(raw?.colorName || '').trim().slice(0, 80),
        qty,
        priceArs: Number.isFinite(price) ? price : null,
        fobUsd: p && Number.isFinite(p.fobUsd) ? p.fobUsd : null
      });
      continue;
    }
    const fob = Number(raw?.fobUsd);
    items.push({
      code,
      name: String(raw?.name || '').trim().slice(0, 160),
      size: String(raw?.size || '').trim().slice(0, 40),
      colorCode: String(raw?.colorCode || '').trim().slice(0, 40),
      colorName: String(raw?.colorName || '').trim().slice(0, 80),
      qty,
      fobUsd: Number.isFinite(fob) ? fob : null
    });
  }
  return items;
}

function validateOrderInput(incoming, items) {
  if (!incoming.length) return 'El pedido está vacío.';
  if (incoming.length > 250) return 'El pedido tiene demasiadas líneas.';
  if (!items.length) return 'No hay artículos válidos en el pedido.';
  return '';
}

/** Color del catálogo de un ítem del pedido, para cruzarlo con LupoHub igual que el stock. */
function orderItemColors(item) {
  let p = item.productId ? PRODUCT_BY_ID.get(item.productId) : null;
  if (!p) {
    const code = String(item.code || '').trim().toUpperCase();
    p = PRODUCTS.find(x => String(x.code || '').trim().toUpperCase() === code) || null;
  }
  return p ? resolvedColors(p, { includeHidden: true }) : [];
}

/**
 * Además de WhatsApp, el pedido se carga en LupoHub (en segundo plano, para no demorar el envío).
 * El id del pedido en LupoHub es el token con forma de UUID, así un reintento no lo duplica.
 */
function pushOrderToLupohub(token, user, items, notes) {
  const externalId = token.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  sendOrderToLupohub({ externalId, user, items, notes, colorsFor: orderItemColors })
    .then(result => {
      if (result?.skipped) return;
      const extra = result.unmatched ? ` (${result.unmatched} línea(s) sin variante en LupoHub)` : '';
      console.log(`Pedido ${token.slice(0, 6)} cargado en LupoHub: ${result.id}${extra}`);
      if (result.warnings.length) console.warn('LupoHub:', result.warnings.join(' | '));
    })
    .catch(err => console.error(`No se pudo cargar el pedido ${token.slice(0, 6)} en LupoHub:`, err.message));
}

app.post('/api/orders', requireAuth, async (req, res) => {
  try {
  const incoming = Array.isArray(req.body?.items) ? req.body.items : [];
  const notes = String(req.body?.notes || '').trim().slice(0, 800);
  const items = parseMayoristaOrderItems(incoming, req.user);
  const validationError = validateOrderInput(incoming, items) || minOrderError(items);
  if (validationError) return res.status(400).json({ error: validationError, minOrderArs: MIN_ORDER_ARS });
  const token = crypto.randomBytes(16).toString('hex');
  const filename = `pedido-lupo-${new Date().toISOString().slice(0, 10)}-${token.slice(0, 6)}.xlsx`;
  const xlsx = buildOrderExcelXlsx({
    clientName: req.user.name || req.user.username,
    username: req.user.username,
    items,
    notes
  });
  await persistOrder(token, filename, xlsx);
  const excelUrl = `${publicBaseUrl(req)}/pedido/${token}`;
  const qtyTotal = items.reduce((sum, item) => sum + item.qty, 0);
  const { subtotal, iva, total } = orderTotalsArs(items);
  const phone = normalizeWhatsapp(db.settings?.whatsappNumber);
  const message = [
    'Pedido Lupo',
    `Cliente: ${req.user.name || req.user.username}`,
    `Usuario: ${req.user.username}`,
    `${items.length} línea${items.length === 1 ? '' : 's'} · ${qtyTotal} unidad${qtyTotal === 1 ? '' : 'es'}`,
    subtotal ? `Subtotal: ${subtotal.toLocaleString('es-AR', { style: 'currency', currency: 'ARS' })}` : '',
    subtotal ? `IVA 21%: ${iva.toLocaleString('es-AR', { style: 'currency', currency: 'ARS' })}` : '',
    subtotal ? `Total con IVA: ${total.toLocaleString('es-AR', { style: 'currency', currency: 'ARS' })}` : '',
    IVA_NOTE,
    notes ? `Notas: ${notes}` : '',
    '',
    'Excel del pedido:',
    excelUrl
  ].filter((line, i, arr) => line !== '' || (i > 0 && arr[i - 1] !== '')).join('\n').trim();
  const whatsappUrl = phone
    ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
    : '';
  await track(req, req.user, 'pedido', { lines: items.length, units: qtyTotal, total: subtotal || null });
  pushOrderToLupohub(token, req.user, items, notes);
  res.json({
    token,
    excelUrl,
    whatsappUrl,
    message,
    ...orderExcelPayload(filename, xlsx)
  });
  } catch (err) {
    console.error('POST /api/orders', err);
    res.status(500).json({ error: err.message || 'No se pudo guardar el pedido.' });
  }
});

app.post('/api/orders/export', requireAuth, async (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.items) ? req.body.items : [];
    const notes = String(req.body?.notes || '').trim().slice(0, 800);
    const items = parseMayoristaOrderItems(incoming, req.user);
    const validationError = validateOrderInput(incoming, items);
    if (validationError) return res.status(400).json({ error: validationError });
    const filename = `pedido-lupo-${new Date().toISOString().slice(0, 10)}.xlsx`;
    const xlsx = buildOrderExcelXlsx({
      clientName: req.user.name || req.user.username,
      username: req.user.username,
      items,
      notes
    });
    await track(req, req.user, 'excel', { lines: items.length, units: items.reduce((sum, item) => sum + item.qty, 0) });
    res.json(orderExcelPayload(filename, xlsx));
  } catch (err) {
    console.error('POST /api/orders/export', err);
    res.status(500).json({ error: err.message || 'No se pudo exportar el pedido.' });
  }
});

async function sendOrderExcel(req, res) {
  try {
    const token = String(req.params.token || '').replace(/[^a-f0-9]/gi, '');
    if (token.length < 16) return res.status(404).end();
    const order = await readOrder(token);
    if (!order?.content) return res.status(404).end();
    const filename = order.filename || 'pedido-lupo.xlsx';
    res.setHeader('Content-Type', order.mime || XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(order.content);
  } catch (err) {
    console.error('sendOrderExcel', err);
    res.status(500).end();
  }
}

app.get('/pedido/:token', sendOrderExcel);
app.get('/api/pedido/:token', sendOrderExcel);

/**
 * Productos que ve un visitante sin usuario, con su URL pública (/producto/...).
 * Lista blanca de campos: nunca lleva precios, listas de precios ni stock.
 */
function publicSeoIndex() {
  const published = new Set(db.publishedIds);
  const toSeoItem = (p, catalog) => {
    const v = catalogProduct(p, null, { forArgentina: true, includeStock: false });
    return {
      id: v.id,
      code: v.code,
      name: v.name,
      category: v.category,
      catalog: catalog || v.catalog,
      image: v.image,
      images: v.images,
      colors: (v.colors || []).map(({ code, name, image }) => ({ code, name, image })),
      sizes: v.sizes,
      description: v.description
    };
  };
  const items = PRODUCTS.filter(p => isArgentinaProduct(p) && published.has(p.id)).map(p => toSeoItem(p));
  const seen = new Set(items.map(i => i.id));
  for (const custom of webCustomCatalogs()) {
    for (const id of custom.productIds) {
      const p = PRODUCT_BY_ID.get(id);
      if (!p || seen.has(id)) continue;
      seen.add(id);
      items.push(toSeoItem(p, custom.name));
    }
  }
  return seo.buildPublicIndex(items);
}

app.get('/api/catalog', async (req, res) => {
  const user = getSessionUser(req);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Cookie, Accept-Encoding');
  const published = new Set(db.publishedIds);
  // Sin usuario no se manda ningún precio: ni lista ni descuento.
  const list = user ? getListById(user.priceListId) : null;
  const priceOf = listPriceGetter(list);
  const fobConfig = fobConfigOf(list);
  const discountPercent = user ? parseDiscountPercent(user.discountPercent) : 0;
  const userSeesStock = canSeeStock(user);
  const lupohubIndex = userSeesStock ? await loadLupohubIndex() : null;
  const toItem = p => {
    const listPrice = priceOf(p);
    const priced = applyDiscount(listPrice, discountPercent);
    return catalogProduct(p, priced.priceArs, {
      priceArsOriginal: priced.priceArsOriginal,
      forArgentina: true,
      includeStock: userSeesStock && productShowsStock(p),
      stock: userSeesStock && productShowsStock(p) ? effectiveStock(p, lupohubIndex) : null
    });
  };
  const items = PRODUCTS
    .filter(p => isArgentinaProduct(p) && published.has(p.id))
    .map(toItem);
  // Lista basada en FOB con "todos los artículos": se suman los de Brasil que no están en el
  // surtido argentino (con su catálogo de Brasil como pestaña), si tienen precio y no repiten código.
  if (fobConfig && fobConfig.includeBrasil) {
    const shownIds = new Set(items.map(item => item.id));
    const shownCodes = new Set(items.map(item => String(item.code || '').trim().toUpperCase()).filter(Boolean));
    for (const p of PRODUCTS) {
      if (shownIds.has(p.id) || isArgentinaProduct(p) || isDiscontinued(p)) continue;
      const code = String(p.code || '').trim().toUpperCase();
      if (code && shownCodes.has(code)) continue;
      if (!Number.isFinite(priceOf(p))) continue;
      items.push(toItem(p));
      shownIds.add(p.id);
      if (code) shownCodes.add(code);
    }
  }
  const summaries = catalogSummaries(items);
  // Catálogos propios (armados en /admin → Catálogos PDF): cada uno es una pestaña más.
  // Un producto puede estar en varios; se marca con customCatalogs y su posición en cada uno.
  const byId = new Map(items.map(item => [item.id, item]));
  for (const custom of webCustomCatalogs()) {
    let count = 0;
    custom.productIds.forEach((id, index) => {
      const p = PRODUCT_BY_ID.get(id);
      if (!p) return;
      let item = byId.get(id);
      if (!item) {
        item = { ...toItem(p), catalog: custom.name };
        items.push(item);
        byId.set(id, item);
      }
      item.customCatalogs = { ...(item.customCatalogs || {}), [custom.name]: index };
      // Página donde aparece en el PDF del catálogo (tapa + PRODUCTS_PER_PAGE por hoja).
      item.customCatalogPages = { ...(item.customCatalogPages || {}), [custom.name]: FIRST_PRODUCT_PAGE + Math.floor(count / PRODUCTS_PER_PAGE) };
      count += 1;
    });
    if (count) {
      summaries.push({ catalog: custom.name, cover: '', pdf: `/api/catalogs/${encodeURIComponent(custom.id)}/pdf`, count, custom: true });
    }
  }
  const seoIndex = publicSeoIndex();
  for (const item of items) {
    const entry = seoIndex.byId.get(item.id);
    if (entry) item.url = entry.url;
  }
  sendGzipJson(req, res, {
    products: items,
    catalogs: summaries,
    labels: db.customLabels || [],
    priceListName: null, // el nombre de la lista no se muestra al cliente
    discountPercent,
    pricesVisible: Boolean(user),
    stockVisible: userSeesStock
  });
});

// Estado del cruce con LupoHub: qué productos del catálogo encuentran stock y cuáles no.
app.get('/api/admin/lupohub-stock', requireAdmin, async (req, res) => {
  const index = await loadLupohubIndex();
  const status = lupohubStatus();
  if (!index) return res.json({ ...status, matched: 0, unmatched: [] });
  const sellable = PRODUCTS.filter(isArgentinaProduct);
  const unmatched = [];
  let matched = 0;
  const detail = req.query.detail === '1';
  const items = detail ? (await getLupohubItems()) || [] : [];
  const digits = v => String(v || '').replace(/\D/g, '').replace(/^0+/, '');
  const usedSkus = new Set();
  for (const p of sellable) {
    if (lupohubStockMapFor(index, p.code, resolvedColors(p))) {
      matched += 1;
      if (detail) {
        const base = digits(String(p.code).split(/[-\s/]/)[0]);
        items.forEach(it => { if (digits(it.sku) === base || digits(it.sku) === digits(p.code)) usedSkus.add(it.sku); });
      }
      continue;
    }
    const row = { id: p.id, code: p.code, name: resolvedName(p) };
    if (detail) {
      const base = digits(String(p.code).split(/[-\s/]/)[0]);
      const near = items.filter(it => {
        const d = digits(it.sku);
        return d && base && (d === base || d.startsWith(base) || base.startsWith(d) || d.includes(base));
      });
      row.catalogColors = resolvedColors(p).map(c => `${c.code}:${c.name}`);
      row.catalogSizes = sizesFromValue(resolvedSizes(p));
      row.lupohub = [...new Set(near.map(it => `${it.sku}|${it.colorCode}:${it.colorName}|${it.size}`))].slice(0, 25);
    }
    unmatched.push(row);
  }
  const out = { ...status, matched, total: sellable.length, unmatched };
  if (detail) {
    const skus = new Map();
    for (const it of items) {
      if (usedSkus.has(it.sku)) continue;
      const e = skus.get(it.sku) || { sku: it.sku, colors: new Set(), stock: 0 };
      e.colors.add(`${it.colorCode}:${it.colorName}`);
      e.stock += Number(it.stock) || 0;
      skus.set(it.sku, e);
    }
    out.lupohubUnused = [...skus.values()].map(e => ({ sku: e.sku, stock: e.stock, colors: [...e.colors].slice(0, 8) }));
  }
  res.json(out);
});

app.get('/api/admin/catalog-brasil', requireBrasil, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  // Stock de LupoHub (solo informativo en el pedido FOB). Sin LupoHub queda el stock cargado a mano.
  const lupohubIndex = await loadLupohubIndex();
  const admin = req.user.role === 'admin';
  // Un cliente con permiso ve precios en pesos de su lista para Brasil, nunca el FOB.
  const priceOf = admin ? null : listPriceGetter(getListById(req.user.brasilPriceListId));
  const discountPercent = admin ? 0 : parseDiscountPercent(req.user.discountPercent);
  const seesStock = admin || canSeeStock(req.user);
  // Solo los artículos de los catálogos de Brasil: los catálogos argentinos repiten los mismos códigos.
  const items = PRODUCTS.filter(p => !isLocalProduct(p)).map(p => {
    if (admin) return catalogProduct(p, null, { includeFob: true, stock: effectiveStock(p, lupohubIndex) });
    const priced = applyDiscount(priceOf(p), discountPercent);
    const showStock = seesStock && productShowsStock(p);
    return catalogProduct(p, priced.priceArs, {
      priceArsOriginal: priced.priceArsOriginal,
      includeStock: showStock,
      stock: showStock ? effectiveStock(p, lupohubIndex) : null
    });
  });
  sendGzipJson(req, res, {
    products: items,
    catalogs: catalogSummaries(items),
    labels: db.customLabels || [],
    mode: 'brasil',
    currency: admin ? 'USD' : 'ARS'
  });
});

// ---------- API de solo lectura del catálogo Brasil ----------
// Para consultar desde otros sistemas los mismos productos que se ven en /brasil (con FOB y stock).
// Se autentica con la clave de /admin → WhatsApp → "Clave de la API" (o la variable CATALOG_API_KEY),
// en el header "x-api-key" o "Authorization: Bearer <clave>".
async function catalogApiKey() {
  const env = String(process.env.CATALOG_API_KEY || '').trim();
  if (env) return env;
  db.settings = db.settings || {};
  if (!db.settings.catalogApiKey) {
    db.settings.catalogApiKey = crypto.randomBytes(24).toString('base64url');
    await saveDb(db, { kv: ['settings'] });
  }
  return db.settings.catalogApiKey;
}

async function requireApiKey(req, res, next) {
  const bearer = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  const got = String(req.get('x-api-key') || (bearer ? bearer[1] : '')).trim();
  let want = '';
  try { want = await catalogApiKey(); } catch { return res.status(503).json({ error: 'API no disponible' }); }
  if (!got || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) {
    return res.status(401).json({ error: 'Clave de API incorrecta' });
  }
  next();
}

function absoluteUrl(base, value) {
  const v = String(value || '');
  if (!v || /^https?:\/\//i.test(v)) return v;
  return `${base}/${v.replace(/^\/+/, '')}`;
}

app.get('/api/v1/brasil/products', requireApiKey, async (req, res) => {
  const base = publicBaseUrl(req);
  const norm = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const catalog = norm(req.query.catalog);
  const code = norm(req.query.code);
  const q = norm(req.query.q);
  const origin = norm(req.query.origin);
  const lupohubIndex = await loadLupohubIndex();
  const products = [];
  for (const p of PRODUCTS) {
    const item = catalogProduct(p, null, { includeFob: true, stock: effectiveStock(p, lupohubIndex) });
    item.origin = productOrigin(p);
    if (catalog && norm(item.catalog) !== catalog) continue;
    if (code && !norm(item.code).startsWith(code)) continue;
    if (origin && item.origin !== origin) continue;
    if (q && !norm(`${item.code} ${item.name} ${item.category} ${item.catalog}`).includes(q)) continue;
    delete item.priceArs;
    delete item.priceArsOriginal;
    delete item.hasCustomImage;
    item.pdf = absoluteUrl(base, item.pdf);
    item.image = absoluteUrl(base, item.image);
    item.images = (item.images || []).map(u => absoluteUrl(base, u));
    item.colors = (item.colors || []).map(c => ({
      code: c.code, name: c.name, hex: c.hex,
      image: absoluteUrl(base, c.image),
      images: (c.images || []).map(u => absoluteUrl(base, u))
    }));
    products.push(item);
  }
  res.setHeader('Cache-Control', 'no-store');
  sendGzipJson(req, res, {
    total: products.length,
    generatedAt: new Date().toISOString(),
    catalogs: catalogSummaries(products).map(c => ({ catalog: c.catalog, count: c.count })),
    products
  });
});

/** Token de un pedido Brasil guardado (sin enviar) que se puede volver a guardar o enviar. */
async function reusableDraftToken(raw) {
  const token = String(raw || '').replace(/[^a-f0-9]/gi, '').slice(0, 64);
  if (token.length < 16) return '';
  try {
    return (await brasilOrders.statusOf(token)) === 'guardado' ? token : '';
  } catch {
    return '';
  }
}

// "Guardar pedido": queda en /admin → Pedidos Brasil como guardado, sin enviarlo ni vaciar el pedido.
// Volver a guardar el mismo pedido actualiza ese registro (el navegador manda el token que recibió).
app.post('/api/admin/orders-brasil/save', requireBrasil, async (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.items) ? req.body.items : [];
    const notes = String(req.body?.notes || '').trim().slice(0, 800);
    const items = parseBrasilOrderItems(incoming, req.user);
    const validationError = validateOrderInput(incoming, items);
    if (validationError) return res.status(400).json({ error: validationError });
    const previous = await reusableDraftToken(req.body?.draftToken);
    const token = previous || crypto.randomBytes(16).toString('hex');
    const filename = `pedido-brasil-${new Date().toISOString().slice(0, 10)}-${token.slice(0, 6)}.xlsx`;
    const xlsx = buildOrderExcelXlsx({
      clientName: req.user.name || req.user.username,
      username: req.user.username,
      items,
      notes,
      ...brasilExcelCurrency(req.user)
    });
    await persistOrder(token, filename, xlsx);
    await brasilOrders.record({ token, user: req.user, items, notes, filename, status: 'guardado' });
    res.json({ token, updated: Boolean(previous), savedAt: new Date().toISOString() });
  } catch (err) {
    console.error('POST /api/admin/orders-brasil/save', err);
    res.status(500).json({ error: err.message || 'No se pudo guardar el pedido.' });
  }
});

app.post('/api/admin/orders-brasil', requireBrasil, async (req, res) => {
  try {
  const incoming = Array.isArray(req.body?.items) ? req.body.items : [];
  const notes = String(req.body?.notes || '').trim().slice(0, 800);
  const items = parseBrasilOrderItems(incoming, req.user);
  const validationError = validateOrderInput(incoming, items);
  if (validationError) return res.status(400).json({ error: validationError });
  // Si el pedido se había guardado antes ("Guardar pedido"), se envía ese mismo: pasa de guardado a enviado.
  const token = (await reusableDraftToken(req.body?.draftToken)) || crypto.randomBytes(16).toString('hex');
  const filename = `pedido-brasil-${new Date().toISOString().slice(0, 10)}-${token.slice(0, 6)}.xlsx`;
  const xlsx = buildOrderExcelXlsx({
    clientName: req.user.name || req.user.username,
    username: req.user.username,
    items,
    notes,
    ...brasilExcelCurrency(req.user)
  });
  await persistOrder(token, filename, xlsx);
  // Historial de pedidos Brasil (/admin → Pedidos Brasil). Si falla, el pedido igual sale.
  try {
    await brasilOrders.record({ token, user: req.user, items, notes, filename });
  } catch (err) {
    console.error('No se pudo guardar el pedido Brasil en el historial:', err.message);
  }
  const excelUrl = `${publicBaseUrl(req)}/pedido/${token}`;
  const qtyTotal = items.reduce((sum, item) => sum + item.qty, 0);
  const clientOrder = req.user.role !== 'admin';
  const moneyTotal = clientOrder
    ? orderTotalsArs(items).subtotal
    : items.reduce((sum, item) => sum + (Number.isFinite(item.fobUsd) ? item.fobUsd * item.qty : 0), 0);
  const phone = normalizeWhatsapp(db.settings?.whatsappNumber);
  const message = [
    clientOrder ? 'Pedido Lupo Brasil' : 'Pedido Lupo Brasil (FOB)',
    `Cliente: ${req.user.name || req.user.username}`,
    `Usuario: ${req.user.username}`,
    `${items.length} línea${items.length === 1 ? '' : 's'} · ${qtyTotal} unidad${qtyTotal === 1 ? '' : 'es'}`,
    moneyTotal ? (clientOrder ? `Total: ${formatArsServer(moneyTotal)} + IVA` : `Total FOB: USD ${moneyTotal.toFixed(2)}`) : '',
    notes ? `Notas: ${notes}` : '',
    '',
    'Excel del pedido:',
    excelUrl
  ].filter((line, i, arr) => line !== '' || (i > 0 && arr[i - 1] !== '')).join('\n').trim();
  const whatsappUrl = phone
    ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
    : '';
  res.json({
    token,
    excelUrl,
    whatsappUrl,
    message,
    ...orderExcelPayload(filename, xlsx)
  });
  } catch (err) {
    console.error('POST /api/admin/orders-brasil', err);
    res.status(500).json({ error: err.message || 'No se pudo guardar el pedido.' });
  }
});

/**
 * Pedidos Brasil enviados antes de que existiera el historial: solo quedó su Excel. La primera vez
 * que se abre la lista se leen esos Excel (cliente, usuario, notas y líneas) y se suman al historial.
 */
function parseLegacyBrasilOrderExcel(buffer) {
  const rows = readXlsxRows(buffer);
  const info = {};
  let headerAt = -1;
  for (let i = 0; i < rows.length; i++) {
    const [key, value] = rows[i];
    if (String(key).trim().toLowerCase() === 'codigo') { headerAt = i; break; }
    if (key) info[String(key).trim()] = String(value ?? '').trim();
  }
  if (headerAt < 0 || !/brasil/i.test(info.Tipo || '')) return null;
  const num = v => {
    const n = Number(String(v ?? '').replace(',', '.'));
    return String(v ?? '').trim() !== '' && Number.isFinite(n) ? n : null;
  };
  const items = [];
  for (const row of rows.slice(headerAt + 1)) {
    const code = String(row[0] || '').trim();
    const qty = num(row[4]);
    if (!code || !qty) continue;
    items.push({
      code,
      name: String(row[1] || '').trim(),
      size: String(row[2] || '').trim(),
      colorCode: '',
      colorName: String(row[3] || '').trim(),
      qty,
      fobUsd: num(row[5])
    });
  }
  return { clientName: info.Cliente || '', username: info.Usuario || '', notes: info.Notas || '', items };
}

async function legacyBrasilOrderFiles() {
  if (USE_PG) {
    const { rows } = await getPgPool().query(
      "SELECT name, filename, created_at FROM files WHERE kind = 'order' AND filename LIKE 'pedido-brasil-%' ORDER BY created_at"
    );
    return rows.map(r => ({
      token: String(r.name).replace(/^order-/, ''),
      filename: r.filename,
      createdAt: r.created_at,
      read: async () => (await readPgFile(r.name))?.data
    }));
  }
  if (!fs.existsSync(ORDERS_DIR)) return [];
  const out = [];
  for (const file of fs.readdirSync(ORDERS_DIR)) {
    if (!file.endsWith('.meta.json')) continue;
    const token = file.slice(0, -'.meta.json'.length);
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(ORDERS_DIR, file), 'utf8')); } catch {}
    const xlsxPath = path.join(ORDERS_DIR, `${token}.xlsx`);
    if (!/^pedido-brasil-/.test(meta?.filename || '') || !fs.existsSync(xlsxPath)) continue;
    out.push({
      token,
      filename: meta.filename,
      createdAt: fs.statSync(xlsxPath).mtime,
      read: async () => fs.readFileSync(xlsxPath)
    });
  }
  return out;
}

let legacyBrasilImport = null;
function importLegacyBrasilOrders() {
  if (!legacyBrasilImport) {
    legacyBrasilImport = (async () => {
      const known = await brasilOrders.tokens();
      let imported = 0;
      for (const file of await legacyBrasilOrderFiles()) {
        if (known.has(file.token)) continue;
        try {
          const buffer = await file.read();
          const parsed = buffer && parseLegacyBrasilOrderExcel(buffer);
          if (!parsed) continue;
          const uname = parsed.username.toLowerCase();
          const user = uname ? db.users.find(u => String(u.username).toLowerCase() === uname) : null;
          await brasilOrders.record({
            token: file.token,
            user: user
              ? { id: user.id, username: user.username, name: user.name }
              : { id: '', username: parsed.username, name: parsed.clientName },
            items: parsed.items,
            notes: parsed.notes,
            filename: file.filename,
            createdAt: file.createdAt,
            imported: true
          });
          imported++;
        } catch (err) {
          console.warn(`No se pudo importar el pedido Brasil ${file.token.slice(0, 6)}:`, err.message);
        }
      }
      if (imported) console.log(`Historial de pedidos Brasil: ${imported} pedidos viejos importados.`);
    })().catch(err => {
      legacyBrasilImport = null;
      throw err;
    });
  }
  return legacyBrasilImport;
}

// Pedidos Brasil de todos los administradores (para /admin → Pedidos Brasil).
app.get('/api/admin/orders-brasil', requireAdmin, async (req, res) => {
  try {
    try { await importLegacyBrasilOrders(); } catch (err) { console.warn('Importar pedidos Brasil viejos:', err.message); }
    const orders = await brasilOrders.list({ limit: req.query.limit });
    res.set('Cache-Control', 'no-store');
    res.json({ orders });
  } catch (err) {
    console.error('GET /api/admin/orders-brasil', err);
    res.status(500).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});

/**
 * Foto de cada línea de un pedido Brasil: la del color pedido (de cualquier catálogo que traiga
 * ese artículo) y, si ese color no tiene foto, la principal del artículo. Mismo criterio que
 * la vista del pedido con fotos (/brasil/pedido).
 */
function brasilOrderLineImages(items) {
  const codeKey = v => String(v || '').trim().toUpperCase().replace(/^0+/, '').replace(/[^A-Z0-9]/g, '');
  const nameKey = v => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  // Los recortes de la grilla de muestras de los PDF no son fotos del producto.
  const isSwatch = src => /(^|\/)assets\/colors\/(?!white\/)[^/]+$/i.test(String(src || '').split('?')[0]);
  const byCode = new Map();
  for (const p of PRODUCTS) {
    const key = codeKey(p.code);
    if (!key) continue;
    if (!byCode.has(key)) byCode.set(key, []);
    byCode.get(key).push(p);
  }
  return items.map(item => {
    const candidates = (item.productId && PRODUCT_BY_ID.get(item.productId) ? [PRODUCT_BY_ID.get(item.productId)] : [])
      .concat(byCode.get(codeKey(item.code)) || []);
    const colorCode = String(item.colorCode || '').trim();
    const colorName = nameKey(item.colorName);
    let image = '';
    if (colorCode || colorName) {
      for (const p of candidates) {
        const c = resolvedColors(p, { includeHidden: true }).find(x =>
          (colorCode && String(x.code) === colorCode) || (colorName && nameKey(x.name) === colorName));
        if (c?.image && (c.hasCustomImage || !isSwatch(c.image))) { image = c.image; break; }
      }
    }
    if (!image) {
      for (const p of candidates) {
        const main = resolvedImage(p);
        if (main && !isSwatch(main)) { image = main; break; }
      }
    }
    return { ...item, image: image ? (/^https?:/i.test(image) ? image : `/${String(image).replace(/^\/+/, '')}`) : '' };
  });
}

app.get('/api/admin/orders-brasil/:token', requireAdmin, async (req, res) => {
  try {
    const order = await brasilOrders.get(String(req.params.token || '').replace(/[^a-f0-9]/gi, ''));
    if (!order) return res.status(404).json({ error: 'No se encontró ese pedido.' });
    order.items = brasilOrderLineImages(order.items || []);
    res.set('Cache-Control', 'no-store');
    res.json({ order });
  } catch (err) {
    console.error('GET /api/admin/orders-brasil/:token', err);
    res.status(500).json({ error: 'No se pudo cargar el pedido.' });
  }
});

app.post('/api/admin/orders-brasil/export', requireBrasil, (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.items) ? req.body.items : [];
    const items = parseBrasilOrderItems(incoming, req.user);
    const validationError = validateOrderInput(incoming, items);
    if (validationError) return res.status(400).json({ error: validationError });
    const filename = `pedido-brasil-${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.json(orderExcelPayload(filename, buildBrasilOrderXlsx(items)));
  } catch (err) {
    console.error('POST /api/admin/orders-brasil/export', err);
    res.status(500).json({ error: err.message || 'No se pudo exportar el pedido.' });
  }
});

app.get('/api/admin/products', requireAdmin, (req, res) => {
  sendGzipJson(req, res, {
    products: PRODUCTS.map(productAdminView)
  });
});

app.get('/api/admin/catalogs', requireAdmin, (req, res) => {
  res.json({ catalogs: adminCatalogSummaries() });
});

// ---- Subir artículos desde la Tienda Nube ----

/** "05693-001" → ["5693", 1]; sin variante → ["5693", null]. */
function articleKey(code) {
  const [base, variant] = String(code || '').trim().split(/[-\s/]/);
  const digits = String(base || '').replace(/\D/g, '').replace(/^0+/, '');
  return [digits, /^\d+$/.test(variant || '') ? Number(variant) : null];
}

/** Artículos de Argentina con el mismo código, para avisar antes de subir uno repetido. */
function sameArticleInCatalog(code, exceptId = '') {
  const [base, variant] = articleKey(code);
  if (!base) return [];
  return PRODUCTS.filter(p => {
    if (p.id === exceptId || !isArgentinaProduct(p)) return false;
    const [b, v] = articleKey(p.code);
    return b === base && (variant === null || v === null || v === variant);
  }).map(p => ({ id: p.id, code: p.code, name: resolvedName(p), catalog: argentinaCatalogOf(p) }));
}

function sendStoreError(res, err) {
  if (!err.status) console.error('Tienda Nube', err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo completar. Probá de nuevo.' });
}

const storeProductId = storeId => `tienda-${storeId}`;

app.get('/api/admin/tiendanube/products', requireAdmin, async (req, res) => {
  try {
    const items = await tiendanube.listStoreProducts({ force: req.query.refresh === '1' });
    const uploaded = new Set((db.storeProducts || []).map(p => p.store?.slug));
    res.json({ store: tiendanube.STORE_HOST, products: items.map(item => ({ ...item, uploaded: uploaded.has(item.slug) })) });
  } catch (err) { sendStoreError(res, err); }
});

app.get('/api/admin/tiendanube/product', requireAdmin, async (req, res) => {
  const slug = tiendanube.slugFromInput(req.query.link);
  if (!slug) return res.status(400).json({ error: `Pegá el link de un artículo de ${tiendanube.STORE_HOST}.` });
  try {
    const product = await tiendanube.fetchStoreProduct(slug);
    const id = storeProductId(product.storeId);
    const current = (db.storeProducts || []).find(p => p.id === id);
    res.json({
      product,
      current: current ? {
        id,
        code: current.code,
        name: resolvedName(current),
        description: current.description,
        catalog: current.catalog,
        sizes: sizesFromValue(resolvedSizes(current)),
        colors: resolvedColors(current).map(c => c.name),
        published: db.publishedIds.includes(id)
      } : null,
      existing: sameArticleInCatalog(product.code, id)
    });
  } catch (err) { sendStoreError(res, err); }
});

app.post('/api/admin/tiendanube/products', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const slug = tiendanube.slugFromInput(body.slug);
  const code = String(body.code || '').replace(/\s+/g, ' ').trim();
  const name = parseName(body.name);
  if (!slug) return res.status(400).json({ error: 'Elegí un artículo de la tienda.' });
  if (!/^[A-Za-z0-9][A-Za-z0-9 ./-]{0,29}$/.test(code)) return res.status(400).json({ error: 'Poné el código del artículo.' });
  if (!name) return res.status(400).json({ error: 'Poné el nombre del artículo.' });
  if (!LOCAL_CATALOGS.has(body.catalog)) return res.status(400).json({ error: 'Elegí en qué catálogo va.' });
  try {
    // Fotos, talles y colores se leen de la tienda: del navegador solo llega qué se eligió.
    const source = await tiendanube.fetchStoreProduct(slug);
    const pick = (all, chosen) => all.filter(x => Array.isArray(chosen) && chosen.map(String).includes(x));
    const sizes = pick(source.sizes, body.sizes);
    if (source.sizes.length && !sizes.length) return res.status(400).json({ error: 'Elegí al menos un talle.' });
    const colorNames = pick(source.colors.map(c => c.name), body.colors);
    if (source.colors.length && !colorNames.length) return res.status(400).json({ error: 'Elegí al menos un color.' });

    const chosen = source.colors.filter(c => colorNames.includes(c.name));
    const colorPhotos = new Set(source.colors.map(c => c.image).filter(Boolean));
    const chosenPhotos = new Set(chosen.map(c => c.image).filter(Boolean));
    // Fotos de los colores que no se suben: afuera. Las que no son de un color puntual van en todos.
    const images = source.images.filter(src => !colorPhotos.has(src) || chosenPhotos.has(src));
    const sharedPhotos = images.filter(src => !colorPhotos.has(src));
    const taken = new Set();
    const colors = chosen.map(c => {
      const colorCode = colorCodeFromName(c.name, taken);
      taken.add(colorCode);
      const own = c.image ? [c.image, ...sharedPhotos] : [];
      return { code: colorCode, name: c.name, hex: c.hex, image: c.image, images: own };
    });
    const id = storeProductId(source.storeId);
    const product = await copyStorePhotos({
      id,
      code,
      name,
      category: PRODUCTS.find(p => p.catalog === body.catalog && !p.store && !/pijama/i.test(p.catalog))?.category || 'Pijamas',
      catalog: body.catalog,
      pdf: '',
      page: null,
      image: images[0] || colors[0]?.image || '',
      images,
      colors,
      sizes: sizes.join(' • '),
      description: String(body.description || '').replace(/\s+/g, ' ').trim().slice(0, 600),
      tech: [],
      store: { slug, url: source.url }
    });

    // La lectura de la tienda tarda: se vuelve a leer la base para no pisar otro cambio.
    await refreshDbIfStale(true);
    const previous = (db.storeProducts || []).find(p => p.id === id);
    const existed = Boolean(previous);
    db.storeProducts = existed
      ? db.storeProducts.map(p => (p.id === id ? product : p))
      : [...(db.storeProducts || []), product];
    syncStoreProducts(db);
    // Al volver a subirlo manda lo que se eligió ahora, no los retoques viejos del editor.
    if (existed) setMeta(id, { name: '', sizes: null, hiddenColors: null });
    const published = new Set(db.publishedIds);
    if (body.published === false) published.delete(id);
    else published.add(id);
    db.publishedIds = PRODUCTS.map(p => p.id).filter(pid => published.has(pid));
    await saveDb(db, { kv: ['storeProducts', 'publishedIds'], meta: [id] });
    await deleteUnusedStorePhotos(previous);
    res.status(existed ? 200 : 201).json({ product: productAdminView(PRODUCT_BY_ID.get(id)), updated: existed });
  } catch (err) { sendStoreError(res, err); }
});

app.delete('/api/admin/tiendanube/products/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!(db.storeProducts || []).some(p => p.id === id)) {
    return res.status(404).json({ error: 'Ese artículo no se subió desde la Tienda Nube.' });
  }
  try {
    const meta = getMeta(id);
    const removed = db.storeProducts.find(p => p.id === id);
    for (const src of [meta.image, ...Object.values(meta.colorImages || {})]) await deleteUpload(src);
    db.storeProducts = db.storeProducts.filter(p => p.id !== id);
    syncStoreProducts(db);
    db.publishedIds = db.publishedIds.filter(pid => pid !== id);
    db.customCatalogs = (db.customCatalogs || []).map(c => ({ ...c, productIds: c.productIds.filter(pid => pid !== id) }));
    delete db.productMeta[id];
    const prices = {};
    for (const list of db.priceLists) {
      if (!(id in list.prices)) continue;
      delete list.prices[id];
      prices[list.id] = { [id]: null };
    }
    await saveDb(db, { kv: ['storeProducts', 'publishedIds', 'customCatalogs'], meta: [id], prices });
    await deleteUnusedStorePhotos(removed);
    res.json({ ok: true });
  } catch (err) { sendStoreError(res, err); }
});

// ---- Catálogos propios: el admin elige productos y se genera el PDF ----

const COMMON_JS = (() => {
  try {
    const context = { window: {} };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'common.js'), 'utf8'), context);
    return context.window.LupoCommon || null;
  } catch {
    return null;
  }
})();
const translate = text => (COMMON_JS ? COMMON_JS.translateText(String(text || '')) : String(text || ''));

function parseCatalogTitle(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function parseCatalogProductIds(raw) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  const out = [];
  for (const id of raw.map(String)) {
    if (!PRODUCT_BY_ID.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, 600);
}

function customCatalogView(c) {
  const list = c.priceListId ? getListById(c.priceListId) : null;
  return {
    id: c.id,
    name: c.name,
    subtitle: c.subtitle || '',
    productIds: c.productIds || [],
    productCount: (c.productIds || []).length,
    priceListId: list ? list.id : '',
    priceListName: list ? list.name : '',
    showInWeb: c.showInWeb !== false,
    createdAt: c.createdAt || null,
    updatedAt: c.updatedAt || null
  };
}

/** Catálogos propios que se muestran como pestaña en el catálogo web (no pisan a los de siempre). */
function webCustomCatalogs() {
  const taken = new Set([...LOCAL_CATALOGS]);
  return (db.customCatalogs || []).filter(c => {
    if (c.showInWeb === false || !c.name || !(c.productIds || []).length) return false;
    if (taken.has(c.name)) return false;
    taken.add(c.name);
    return true;
  });
}

function findCustomCatalog(id) {
  return (db.customCatalogs || []).find(c => c.id === id) || null;
}

app.get('/api/admin/custom-catalogs', requireAdmin, (req, res) => {
  res.json({ catalogs: (db.customCatalogs || []).map(customCatalogView) });
});

function applyCustomCatalogBody(target, body) {
  if (body.name !== undefined) {
    const name = parseCatalogTitle(body.name);
    if (!name) return 'Poné un nombre para el catálogo.';
    target.name = name;
  }
  if (body.subtitle !== undefined) target.subtitle = parseCatalogTitle(body.subtitle);
  if (body.showInWeb !== undefined) target.showInWeb = Boolean(body.showInWeb);
  if (body.priceListId !== undefined) {
    const id = String(body.priceListId || '');
    if (id && !getListById(id)) return 'Lista de precios inválida.';
    target.priceListId = id;
  }
  if (body.productIds !== undefined) {
    const ids = parseCatalogProductIds(body.productIds);
    if (!ids) return 'Productos inválidos.';
    target.productIds = ids;
  }
  return null;
}

app.post('/api/admin/custom-catalogs', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const catalog = { id: uid(), name: '', subtitle: '', priceListId: '', productIds: [], showInWeb: true, createdAt: new Date().toISOString() };
  const error = applyCustomCatalogBody(catalog, { name: body.name ?? '', ...body });
  if (error) return res.status(400).json({ error });
  catalog.updatedAt = catalog.createdAt;
  db.customCatalogs = [...(db.customCatalogs || []), catalog];
  await saveDb(db, { kv: ['customCatalogs'] });
  res.json({ catalog: customCatalogView(catalog) });
});

app.patch('/api/admin/custom-catalogs/:id', requireAdmin, async (req, res) => {
  const catalog = findCustomCatalog(req.params.id);
  if (!catalog) return res.status(404).json({ error: 'Catálogo no encontrado.' });
  const draft = { ...catalog };
  const error = applyCustomCatalogBody(draft, req.body || {});
  if (error) return res.status(400).json({ error });
  draft.updatedAt = new Date().toISOString();
  Object.assign(catalog, draft);
  await saveDb(db, { kv: ['customCatalogs'] });
  res.json({ catalog: customCatalogView(catalog) });
});

app.delete('/api/admin/custom-catalogs/:id', requireAdmin, async (req, res) => {
  const before = (db.customCatalogs || []).length;
  db.customCatalogs = (db.customCatalogs || []).filter(c => c.id !== req.params.id);
  if (db.customCatalogs.length === before) return res.status(404).json({ error: 'Catálogo no encontrado.' });
  await saveDb(db, { kv: ['customCatalogs'] });
  res.json({ ok: true });
});

const PDF_IMAGE_TIMEOUT_MS = 10000;

async function fetchImageBuffer(url, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PDF_IMAGE_TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    if (!r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lee una foto para el PDF: del disco si está en el deploy, si no por HTTP.
 * En Vercel las fotos de /assets no viajan con la función, así que se piden al mismo sitio
 * (con las cookies del admin, para que funcione también en las vistas previas protegidas).
 */
function pdfImageLoader(req) {
  const host = req.get('x-forwarded-host') || req.get('host');
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  const origin = `${proto}://${host}`;
  const cookie = req.get('cookie') || '';
  return async src => {
    const raw = String(src || '').trim();
    if (!raw) return null;
    if (/^https?:\/\//i.test(raw)) return fetchImageBuffer(raw);
    const rel = raw.replace(/\\/g, '/').replace(/^\/+/, '').split(/[?#]/)[0];
    if (rel.includes('..')) return null;
    const candidates = rel.startsWith('assets/uploads/')
      ? [path.join(UPLOADS_DIR, path.basename(rel)), path.join(ROOT, rel)]
      : [path.join(ROOT, rel)];
    for (const abs of candidates) {
      try {
        if (fs.existsSync(abs)) return fs.readFileSync(abs);
      } catch {}
    }
    if (USE_PG && rel.startsWith('assets/uploads/')) {
      try {
        const file = await readPgFile(path.basename(rel));
        if (file) return file.data;
      } catch {}
    }
    return fetchImageBuffer(`${origin}/${encodeURI(rel)}`, cookie ? { cookie } : {});
  };
}

function pdfFilename(name) {
  const base = String(name || 'catalogo')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 60);
  return `${base || 'catalogo'}.pdf`;
}

/**
 * Arma y manda el PDF de un catálogo propio.
 * priceFor(p) devuelve el precio a mostrar (o null); priceNote es la aclaración de la tapa.
 */
async function sendCustomCatalogPdf(req, res, catalog, { showPrices = false, priceFor = () => null, priceNote = '' } = {}) {
  const products = (catalog.productIds || []).map(id => PRODUCT_BY_ID.get(id)).filter(Boolean);
  if (!products.length) return res.status(400).json({ error: 'El catálogo no tiene productos. Elegí al menos uno.' });
  const items = products.map(p => {
    const listPrice = showPrices ? priceFor(p) : null;
    return {
      code: p.code,
      name: translate(resolvedName(p)),
      sizes: String(resolvedSizes(p)).trim() ? sizesFromValue(resolvedSizes(p)).filter(sz => sz !== 'Único') : [],
      colors: resolvedColors(p).map(c => ({
        name: translate(c.name),
        hex: c.hex || '',
        // Los recortes de la grilla de muestras de los PDF de Brasil no sirven como muestra:
        // para esos se usa el color real (hex). Las fotos subidas a mano sí se usan.
        image: c.hasCustomImage || !/(^|\/)assets\/colors\/lupo-/.test(String(c.image || '')) ? c.image : ''
      })),
      image: resolvedImage(p),
      priceArs: Number.isFinite(listPrice) ? listPrice : null
    };
  });
  const date = new Date().toLocaleDateString('es-AR', { month: 'long', year: 'numeric', timeZone: 'America/Argentina/Buenos_Aires' });
  try {
    const pdf = await buildCatalogPdf({
      title: catalog.name,
      subtitle: catalog.subtitle || '',
      items,
      loadImage: pdfImageLoader(req),
      showPrices,
      priceNote: showPrices ? priceNote : '',
      infoLine: `${items.length} ${items.length === 1 ? 'artículo' : 'artículos'} · ${date.charAt(0).toUpperCase()}${date.slice(1)}`
    });
    const filename = pdfFilename(catalog.name);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
  } catch (err) {
    console.error('No se pudo generar el PDF del catálogo:', err);
    res.status(500).json({ error: 'No se pudo generar el PDF. Probá de nuevo.' });
  }
}

app.get('/api/admin/custom-catalogs/:id/pdf', requireAdmin, async (req, res) => {
  const catalog = findCustomCatalog(req.params.id);
  if (!catalog) return res.status(404).json({ error: 'Catálogo no encontrado.' });
  const list = catalog.priceListId ? getListById(catalog.priceListId) : null;
  await sendCustomCatalogPdf(req, res, catalog, {
    showPrices: Boolean(list),
    priceFor: (getter => p => getter(p))(listPriceGetter(list)),
    priceNote: list ? `${IVA_NOTE} Pedido mínimo ${formatArsServer(MIN_ORDER_ARS)} + IVA. Precios sujetos a cambios sin previo aviso.` : ''
  });
});

// PDF de un catálogo propio para el catálogo web ("Origen: Ver catálogo" en el detalle de producto).
// Solo los que se muestran como pestaña. Sin sesión va sin precios; con sesión, con los del cliente.
app.get('/api/catalogs/:id/pdf', async (req, res) => {
  const catalog = webCustomCatalogs().find(c => c.id === req.params.id);
  if (!catalog) return res.status(404).json({ error: 'Catálogo no encontrado.' });
  const user = getSessionUser(req);
  const list = user ? getListById(user.priceListId) : null;
  const discountPercent = user ? parseDiscountPercent(user.discountPercent) : 0;
  await track(req, user, 'pdf', { catalog: catalog.name || catalog.title || catalog.id });
  await sendCustomCatalogPdf(req, res, catalog, {
    showPrices: Boolean(list),
    priceFor: (getter => p => applyDiscount(getter(p), discountPercent).priceArs)(listPriceGetter(list)),
    priceNote: list ? `${IVA_NOTE} Pedido mínimo ${formatArsServer(MIN_ORDER_ARS)} + IVA. Precios sujetos a cambios sin previo aviso.` : ''
  });
});

app.patch('/api/admin/products/visibility', requireAdmin, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  const published = Boolean(req.body?.published);
  const valid = new Set(ids.filter(id => {
    const product = PRODUCT_BY_ID.get(id);
    return product && isArgentinaProduct(product);
  }));
  const current = new Set(db.publishedIds);
  if (published) valid.forEach(id => current.add(id));
  else valid.forEach(id => current.delete(id));
  db.publishedIds = PRODUCTS.map(p => p.id).filter(id => current.has(id));
  await saveDb(db, { kv: ['publishedIds'] });
  res.json({ publishedCount: db.publishedIds.length });
});

/**
 * Colores disponibles desde una cotización: para cada artículo se dejan tildados solo los
 * colores de la lista. Los que el artículo no trae en su PDF se agregan (con el nombre que
 * tiene ese código en otros artículos).
 * body: { items: [{ id, colors: ['2498', '5920', ...] }] }
 */
app.post('/api/admin/products/available-colors', requireAdmin, async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : null;
  if (!items) return res.status(400).json({ error: 'Lista inválida' });
  const updated = [];
  const added = [];
  for (const item of items) {
    const p = PRODUCT_BY_ID.get(String(item?.id || ''));
    if (!p) continue;
    const wanted = [...new Set((Array.isArray(item.colors) ? item.colors : [])
      .map(c => String(c || '').trim())
      .filter(c => /^[A-Za-z0-9_-]{1,16}$/.test(c)))];
    if (!wanted.length) continue;
    const known = new Set(resolvedColors(p, { includeHidden: true }).map(c => String(c.code)));
    const missing = wanted.filter(c => !known.has(c));
    if (missing.length) {
      const extraColors = [
        ...(getMeta(p.id).extraColors || []),
        ...missing.map(code => ({ code, name: COLOR_INFO.get(code)?.name || code }))
      ];
      setMeta(p.id, { extraColors: sanitizeExtraColors(extraColors, p) });
      added.push(...missing.map(code => `${p.code} ${code}`));
    }
    const keep = new Set(wanted);
    const hiddenColors = resolvedColors(p, { includeHidden: true })
      .map(c => String(c.code))
      .filter(code => !keep.has(code));
    setMeta(p.id, { hiddenColors });
    updated.push(p.id);
  }
  if (updated.length) await saveDb(db, { meta: updated });
  res.json({
    updated: updated.length,
    addedColors: added,
    products: updated.map(id => productAdminView(PRODUCT_BY_ID.get(id)))
  });
});

app.patch('/api/admin/products/badges', requireAdmin, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  const badge = parseBadge(req.body?.badge);
  if (badge == null) return res.status(400).json({ error: 'Etiqueta inválida' });
  const badgeText = parseBadgeText(req.body?.badgeText);
  for (const id of ids) {
    if (!PRODUCT_BY_ID.has(id)) continue;
    setMeta(id, { badge, badgeText: badge ? badgeText : '' });
  }
  await saveDb(db, { meta: ids.filter(id => PRODUCT_BY_ID.has(id)) });
  res.json({ ok: true });
});

app.patch('/api/admin/products/argentina', requireAdmin, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String))];
  const catalog = parseArgentinaCatalog(req.body?.catalog);
  if (catalog == null) return res.status(400).json({ error: 'Elegí un catálogo de Argentina.' });
  const updated = [];
  const removed = [];
  for (const id of ids) {
    const p = PRODUCT_BY_ID.get(id);
    if (!p || isLocalProduct(p)) continue;
    setMeta(id, { argentinaCatalog: catalog });
    if (!catalog) removed.push(id);
    updated.push(productAdminView(p));
  }
  if (!updated.length) {
    return res.status(400).json({ error: 'Elegí productos del catálogo de Brasil.' });
  }
  if (removed.length) {
    const drop = new Set(removed);
    db.publishedIds = db.publishedIds.filter(id => !drop.has(id));
  }
  await saveDb(db, { kv: ['publishedIds'], meta: updated.map(p => p.id) });
  res.json({ products: updated, catalog });
});

app.patch('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const p = PRODUCT_BY_ID.get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
  const patch = {};
  let clearArgentina = false;
  if (req.body?.badge != null) {
    const badge = parseBadge(req.body.badge);
    if (badge == null) return res.status(400).json({ error: 'Etiqueta inválida' });
    patch.badge = badge;
    if (!badge) patch.badgeText = '';
  }
  if (req.body?.badgeText != null) patch.badgeText = parseBadgeText(req.body.badgeText);
  if (req.body?.name != null) {
    const name = parseName(req.body.name);
    patch.name = !name || name === p.name ? '' : name;
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'sortOrder')) {
    const sortOrder = parseSortOrder(req.body.sortOrder);
    if (sortOrder === undefined) return res.status(400).json({ error: 'Orden inválido' });
    patch.sortOrder = sortOrder == null ? null : sortOrder;
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'showStock')) {
    patch.showStock = req.body.showStock !== false;
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'discontinued')) {
    patch.discontinued = Boolean(req.body.discontinued);
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'hiddenColors')) {
    if (!Array.isArray(req.body.hiddenColors)) return res.status(400).json({ error: 'Colores inválidos' });
    patch.hiddenColors = req.body.hiddenColors;
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'sizes')) {
    // null o [] = volver a los talles del catálogo.
    const sizes = req.body.sizes == null ? [] : parseSizesList(req.body.sizes);
    if (sizes === null) return res.status(400).json({ error: 'Talles inválidos' });
    patch.sizes = sizes;
    // El stock se valida contra los talles nuevos.
    setMeta(p.id, { sizes });
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'stock')) {
    const stock = parseStockMap(req.body.stock, p);
    if (stock === null) return res.status(400).json({ error: 'Stock inválido' });
    if (stock !== undefined) patch.stock = stock;
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'argentinaCatalog') && !isLocalProduct(p)) {
    const catalog = parseArgentinaCatalog(req.body.argentinaCatalog);
    if (catalog == null) return res.status(400).json({ error: 'Catálogo de Argentina inválido' });
    patch.argentinaCatalog = catalog;
    clearArgentina = !catalog;
  }
  setMeta(p.id, patch);
  if (clearArgentina) {
    db.publishedIds = db.publishedIds.filter(id => id !== p.id);
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'published') && isArgentinaProduct(p) && !clearArgentina) {
    const published = Boolean(req.body.published);
    const current = new Set(db.publishedIds);
    if (published) current.add(p.id);
    else current.delete(p.id);
    db.publishedIds = PRODUCTS.map(item => item.id).filter(id => current.has(id));
  }
  await saveDb(db, { kv: ['publishedIds'], meta: [p.id] });
  res.json({ product: productAdminView(p) });
});

app.post('/api/admin/products/:id/image', requireAdmin, async (req, res) => {
  try {
    const p = PRODUCT_BY_ID.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    let image;
    if (req.body?.src) {
      // Elegir como principal una foto que el producto ya tiene (por ejemplo, otra de la galería).
      image = plainPhotoSrc(req.body.src);
      if (!productPhotoSet(p).has(image)) return res.status(400).json({ error: 'Esa foto no es de este producto.' });
      if (image === p.image) image = '';
    } else {
      const saved = await saveDataUrl(p.id, req.body?.dataUrl);
      if (saved.error) return res.status(400).json({ error: saved.error });
      image = saved.path;
    }
    await deleteUpload(getMeta(p.id).image);
    setMeta(p.id, { image });
    await saveDb(db, { meta: [p.id] });
    res.json({ product: productAdminView(p) });
  } catch (err) {
    console.error('POST product image', err);
    res.status(500).json({ error: err.message || 'No se pudo guardar la imagen.' });
  }
});

app.delete('/api/admin/products/:id/image', requireAdmin, async (req, res) => {
  try {
    const p = PRODUCT_BY_ID.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    await deleteUpload(getMeta(p.id).image);
    setMeta(p.id, { image: '' });
    await saveDb(db, { meta: [p.id] });
    res.json({ product: productAdminView(p) });
  } catch (err) {
    console.error('DELETE product image', err);
    res.status(500).json({ error: err.message || 'No se pudo restaurar la imagen.' });
  }
});

app.get('/api/admin/products/:id/brasil-colors', requireAdmin, (req, res) => {
  const p = PRODUCT_BY_ID.get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
  res.json({ products: brasilColorOptions(p) });
});

/**
 * Sumar a un producto de Argentina un color del mismo artículo de Brasil, con sus fotos.
 * Si el producto ya tiene ese color (ej. 614 Nude ↔ 6140), solo se le pone la foto de Brasil.
 */
async function addBrasilColor(p, fromProduct, fromColor, res) {
  const family = new Set(brasilFamilyOf(p).map(q => q.id));
  const src = family.has(String(fromProduct || '')) ? brasilColorOf(fromProduct, fromColor) : null;
  if (!src) return res.status(400).json({ error: 'Ese color no es de un artículo de Brasil de este modelo.' });
  const photos = brasilColorPhotos(src.product, src.color);
  const existing = resolvedColors(p, { includeHidden: true });
  const match = matchingLocalColor(existing, src.color);
  let message;
  if (match) {
    if (match.added && !match.fromBrasil) {
      // Color agregado a mano: pasa a tomar las fotos de Brasil.
      const extras = (getMeta(p.id).extraColors || []).map(c => String(c.code) === String(match.code)
        ? { ...c, source: { product: src.product.id, color: String(src.color.code) } }
        : c);
      await deleteUpload((getMeta(p.id).colorImages || {})[match.code]);
      setColorImage(p.id, match.code, '');
      setMeta(p.id, { extraColors: extras });
    } else if (!match.fromBrasil) {
      if (!photos.image) return res.status(400).json({ error: 'Ese color de Brasil no tiene foto.' });
      await deleteUpload((getMeta(p.id).colorImages || {})[match.code]);
      setColorImage(p.id, match.code, photos.image);
    }
    const hidden = (getMeta(p.id).hiddenColors || []).filter(c => String(c) !== String(match.code));
    setMeta(p.id, { hiddenColors: hidden });
    message = `El color ${match.name} ahora usa la foto de Brasil.`;
  } else {
    const taken = new Set(existing.map(c => String(c.code || '')));
    const brCode = String(src.color.code);
    const code = taken.has(brCode) ? colorCodeFromName(src.color.name, taken) : brCode;
    const extraColors = sanitizeExtraColors([
      ...(getMeta(p.id).extraColors || []),
      { code, name: src.color.name, source: { product: src.product.id, color: brCode } }
    ], p);
    setMeta(p.id, { extraColors });
    message = photos.images.length
      ? `Color ${translateColorName(src.color.name)} agregado con ${photos.images.length === 1 ? 'su foto' : 'sus fotos'} de Brasil.`
      : `Color ${translateColorName(src.color.name)} agregado. Brasil no tiene foto de ese color: podés subirla con “Foto”.`;
  }
  await saveDb(db, { meta: [p.id] });
  return res.json({ product: productAdminView(p), message });
}

app.post('/api/admin/products/:id/colors', requireAdmin, async (req, res) => {
  try {
    const p = PRODUCT_BY_ID.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    if (req.body?.fromProduct) {
      return await addBrasilColor(p, req.body.fromProduct, req.body.fromColor, res);
    }
    const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!name) return res.status(400).json({ error: 'Ingresá el nombre del color.' });
    const existing = resolvedColors(p, { includeHidden: true });
    const sameName = existing.some(c => foldColorName(c.name) === foldColorName(name));
    if (sameName) return res.status(400).json({ error: 'Ese color ya está en el producto.' });
    const taken = new Set(existing.map(c => String(c.code || '')));
    // Código de Lupo (ej. 0110): es el que va en el Excel de pedido de Brasil. Si no se pone, se arma con el nombre.
    const rawCode = String(req.body?.code || '').trim().toUpperCase();
    if (rawCode && !/^[A-Z0-9_-]{1,16}$/.test(rawCode)) {
      return res.status(400).json({ error: 'El código del color solo puede tener letras y números.' });
    }
    const wanted = /^\d{1,3}$/.test(rawCode) && !isLocalProduct(p) ? rawCode.padStart(4, '0') : rawCode;
    if (wanted && taken.has(wanted)) return res.status(400).json({ error: `El código ${wanted} ya está en el producto.` });
    const code = wanted || colorCodeFromName(name, taken);
    const hex = /^#[0-9a-f]{6}$/i.test(String(req.body?.hex || '')) ? String(req.body.hex).toLowerCase() : '';
    const extraColors = sanitizeExtraColors([...(getMeta(p.id).extraColors || []), { code, name, ...(hex ? { hex } : {}) }], p);
    setMeta(p.id, { extraColors });
    await saveDb(db, { meta: [p.id] });
    res.json({ product: productAdminView(p) });
  } catch (err) {
    console.error('POST product color', err);
    res.status(500).json({ error: err.message || 'No se pudo agregar el color.' });
  }
});

app.delete('/api/admin/products/:id/colors/:code', requireAdmin, async (req, res) => {
  try {
    const p = PRODUCT_BY_ID.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    const code = decodeURIComponent(String(req.params.code || '')).trim();
    const extras = getMeta(p.id).extraColors || [];
    if (!extras.some(c => String(c.code) === code)) {
      return res.status(404).json({ error: 'Solo podés quitar colores que agregaste.' });
    }
    const prev = (getMeta(p.id).colorImages || {})[code];
    await deleteUpload(prev);
    const stock = { ...(getMeta(p.id).stock || {}) };
    for (const key of Object.keys(stock)) {
      if (key.endsWith(`|${code}`)) delete stock[key];
    }
    setColorImage(p.id, code, '');
    setMeta(p.id, {
      extraColors: extras.filter(c => String(c.code) !== code),
      stock
    });
    await saveDb(db, { meta: [p.id] });
    res.json({ product: productAdminView(p) });
  } catch (err) {
    console.error('DELETE product color', err);
    res.status(500).json({ error: err.message || 'No se pudo quitar el color.' });
  }
});

app.post('/api/admin/products/:id/colors/:code/image', requireAdmin, async (req, res) => {
  try {
    const p = PRODUCT_BY_ID.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    const code = decodeURIComponent(String(req.params.code || '')).trim();
    const color = findProductColor(p, code);
    if (!color) return res.status(404).json({ error: 'Color no encontrado' });
    let image;
    if (req.body?.src) {
      // Elegir como principal del color otra foto de su galería.
      image = plainPhotoSrc(req.body.src);
      const own = new Set([color.originalImage, ...(color.images || [])].filter(Boolean).map(String));
      if (!own.has(image)) return res.status(400).json({ error: 'Esa foto no es de este color.' });
      if (image === color.originalImage) image = '';
    } else {
      const saved = await saveDataUrl(p.id, req.body?.dataUrl, code);
      if (saved.error) return res.status(400).json({ error: saved.error });
      image = saved.path;
    }
    const prev = (getMeta(p.id).colorImages || {})[code];
    await deleteUpload(prev);
    setColorImage(p.id, code, image);
    await saveDb(db, { meta: [p.id] });
    res.json({ product: productAdminView(p) });
  } catch (err) {
    console.error('POST color image', err);
    res.status(500).json({ error: err.message || 'No se pudo guardar la imagen del color.' });
  }
});

app.delete('/api/admin/products/:id/colors/:code/image', requireAdmin, async (req, res) => {
  try {
    const p = PRODUCT_BY_ID.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    const code = decodeURIComponent(String(req.params.code || '')).trim();
    const color = findProductColor(p, code);
    if (!color) return res.status(404).json({ error: 'Color no encontrado' });
    const prev = (getMeta(p.id).colorImages || {})[code];
    await deleteUpload(prev);
    setColorImage(p.id, code, '');
    await saveDb(db, { meta: [p.id] });
    res.json({ product: productAdminView(p) });
  } catch (err) {
    console.error('DELETE color image', err);
    res.status(500).json({ error: err.message || 'No se pudo restaurar la imagen del color.' });
  }
});

function adminListSummary(list) {
  const fob = normalizeFobConfig(db.fobLists?.[list.id]);
  const active = fobConfigOf(list);
  const priceOf = listPriceGetter(list);
  return {
    id: list.id,
    name: list.name,
    pricedCount: active
      ? PRODUCTS.filter(p => Number.isFinite(priceOf(p))).length
      : Object.values(list.prices || {}).filter(v => Number.isFinite(v)).length,
    manualCount: Object.values(list.prices || {}).filter(v => Number.isFinite(v)).length,
    fob: fob && fob.enabled ? fob : null,
    fobActive: Boolean(active)
  };
}

app.get('/api/admin/lists', requireAdmin, (req, res) => {
  res.json({ lists: db.priceLists.map(adminListSummary) });
});

/** Precios calculados (lista base o FOB) de los productos que no tienen precio cargado a mano. */
function computedListPrices(list) {
  const config = fobConfigOf(list);
  if (!config) return {};
  const priceOf = listPriceGetter(list);
  const out = {};
  for (const p of PRODUCTS) {
    if (Number.isFinite(list.prices?.[p.id])) continue;
    const price = priceOf(p);
    if (Number.isFinite(price)) out[p.id] = price;
  }
  return out;
}

/** Ids de los precios calculados que salen de la lista base (el resto sale del FOB). */
function baseListPriceIds(list) {
  const config = fobConfigOf(list);
  const base = config && config.baseListId ? getListById(config.baseListId) : null;
  if (!base) return [];
  return Object.keys(base.prices || {}).filter(id => Number.isFinite(base.prices[id]) && !Number.isFinite(list.prices?.[id]));
}

app.get('/api/admin/lists/:id', requireAdmin, (req, res) => {
  const list = getListById(req.params.id);
  if (!list) return res.status(404).json({ error: 'Lista no encontrada' });
  res.json({
    list: {
      ...adminListSummary(list),
      prices: list.prices || {},
      computedPrices: computedListPrices(list),
      fromBaseList: baseListPriceIds(list)
    }
  });
});

// Configura (o desactiva) el cálculo por FOB de una lista.
app.put('/api/admin/lists/:id/fob', requireAdmin, async (req, res) => {
  const list = getListById(req.params.id);
  if (!list) return res.status(404).json({ error: 'Lista no encontrada' });
  const body = req.body || {};
  if (!db.fobLists || typeof db.fobLists !== 'object') db.fobLists = {};
  if (body.enabled === false) {
    delete db.fobLists[list.id];
  } else {
    const config = normalizeFobConfig(body);
    if (!config.exchangeRate) return res.status(400).json({ error: 'Poné la cotización del dólar (ARS por USD).' });
    if (config.baseListId && (config.baseListId === list.id || !getListById(config.baseListId))) config.baseListId = '';
    db.fobLists[list.id] = config;
  }
  await saveDb(db, { kv: ['fobLists'] });
  res.json({
    list: {
      ...adminListSummary(list),
      prices: list.prices || {},
      computedPrices: computedListPrices(list),
      fromBaseList: baseListPriceIds(list)
    }
  });
});

app.post('/api/admin/lists', requireAdmin, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'El nombre es obligatorio' });
  const list = { id: uid(), name, prices: {} };
  db.priceLists.push(list);
  await saveDb(db, { lists: true });
  res.json({ list: { id: list.id, name: list.name, pricedCount: 0 } });
});

app.patch('/api/admin/lists/:id', requireAdmin, async (req, res) => {
  const list = getListById(req.params.id);
  if (!list) return res.status(404).json({ error: 'Lista no encontrada' });
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'El nombre es obligatorio' });
  list.name = name;
  await saveDb(db, { lists: true });
  res.json({ list: { id: list.id, name: list.name } });
});

app.delete('/api/admin/lists/:id', requireAdmin, async (req, res) => {
  if (db.priceLists.length <= 1) {
    return res.status(400).json({ error: 'Tiene que quedar al menos una lista' });
  }
  const index = db.priceLists.findIndex(l => l.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Lista no encontrada' });
  const fallback = db.priceLists.find((l, i) => i !== index);
  db.users.forEach(user => {
    if (user.priceListId === req.params.id) user.priceListId = fallback.id;
  });
  if (USE_PG) await reassignPgUsersList(req.params.id, fallback.id);
  db.priceLists.splice(index, 1);
  const fobLists = db.fobLists || {};
  let fobChanged = Boolean(fobLists[req.params.id]);
  delete fobLists[req.params.id];
  for (const config of Object.values(fobLists)) {
    if (config && config.baseListId === req.params.id) {
      config.baseListId = '';
      fobChanged = true;
    }
  }
  await saveDb(db, { deleteLists: [req.params.id], lists: true, ...(fobChanged ? { kv: ['fobLists'] } : {}) });
  res.json({ ok: true });
});

app.patch('/api/admin/lists/:id/prices', requireAdmin, async (req, res) => {
  const list = getListById(req.params.id);
  if (!list) return res.status(404).json({ error: 'Lista no encontrada' });
  if (!list.prices) list.prices = {};
  const incoming = req.body?.prices && typeof req.body.prices === 'object' ? req.body.prices : {};
  const changed = {};
  for (const [productId, value] of Object.entries(incoming)) {
    if (!PRODUCT_BY_ID.has(productId)) continue;
    const price = parseArs(value);
    if (price == null) delete list.prices[productId];
    else list.prices[productId] = price;
    changed[productId] = price == null ? null : price;
  }
  await saveDb(db, { prices: { [list.id]: changed } });
  res.json({
    pricedCount: Object.values(list.prices).filter(v => Number.isFinite(v)).length
  });
});

/**
 * Importar una lista de precios desde un archivo (Excel, CSV, PDF de la lista Lupo) o texto pegado.
 * Con dryRun solo devuelve el resumen del cruce; sin dryRun guarda los precios en la lista elegida
 * (o en una lista nueva). Solo toca artículos del surtido de Argentina.
 */
app.post('/api/admin/lists/import', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const dryRun = Boolean(body.dryRun);
    const replaceAll = Boolean(body.replaceAll);
    const listId = String(body.listId || '');
    const newName = String(body.name || '').trim();
    let list = null;
    if (listId) {
      list = getListById(listId);
      if (!list) return res.status(404).json({ error: 'Lista no encontrada' });
    } else if (!newName) {
      return res.status(400).json({ error: 'Poné el nombre de la lista nueva.' });
    }

    let source;
    if (body.fileBase64) {
      const buffer = Buffer.from(String(body.fileBase64).replace(/^data:[^,]*,/, ''), 'base64');
      if (!buffer.length) return res.status(400).json({ error: 'El archivo está vacío.' });
      source = { buffer, filename: String(body.filename || '') };
    } else if (String(body.text || '').trim()) {
      source = { text: String(body.text) };
    } else {
      return res.status(400).json({ error: 'Elegí un archivo o pegá la lista.' });
    }

    let entries;
    try {
      entries = await readPriceEntries(source);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'No se pudo leer el archivo.' });
    }
    if (!entries.length) {
      return res.status(400).json({ error: 'No encontré precios en el archivo. Tiene que tener una columna con el código y otra con el precio.' });
    }

    const products = PRODUCTS.filter(isArgentinaProduct);
    const match = matchPriceEntries(entries, products);
    const current = list ? (list.prices || {}) : {};
    const changes = {};
    for (const [productId, price] of Object.entries(match.prices)) {
      if (current[productId] !== price) changes[productId] = price;
    }
    let removed = 0;
    if (replaceAll) {
      for (const productId of Object.keys(current)) {
        if (!(productId in match.prices) && Number.isFinite(current[productId])) {
          changes[productId] = null;
          removed++;
        }
      }
    }
    const summary = {
      rows: entries.length,
      matchedRows: match.matchedRows,
      pricedProducts: Object.keys(match.prices).length,
      changed: Object.values(changes).filter(v => v != null).length,
      removed,
      unmatched: match.unmatched.slice(0, 300),
      unmatchedCount: match.unmatched.length,
      missing: match.missing.slice(0, 300).map(p => ({ code: p.code, name: p.name })),
      missingCount: match.missing.length,
      sample: Object.entries(match.prices).slice(0, 8).map(([id, price]) => {
        const p = PRODUCT_BY_ID.get(id);
        return { code: p.code, name: p.name, price, before: Number.isFinite(current[id]) ? current[id] : null };
      })
    };
    if (dryRun) return res.json({ preview: summary });

    let created = false;
    if (!list) {
      list = { id: uid(), name: newName, prices: {} };
      db.priceLists.push(list);
      created = true;
    }
    if (!list.prices) list.prices = {};
    for (const [productId, price] of Object.entries(changes)) {
      if (price == null) delete list.prices[productId];
      else list.prices[productId] = price;
    }
    await saveDb(db, { lists: created, prices: { [list.id]: changes } });
    res.json({
      imported: summary,
      list: {
        id: list.id,
        name: list.name,
        pricedCount: Object.values(list.prices).filter(v => Number.isFinite(v)).length
      }
    });
  } catch (err) {
    console.error('POST /api/admin/lists/import', err);
    res.status(500).json({ error: err.message || 'No se pudo importar la lista.' });
  }
});

// Favoritos del usuario logueado (el corazón en las tarjetas y en la ficha).
app.get('/api/favorites', requireAuth, async (req, res, next) => {
  try {
    res.json({ ids: await favorites.list(req.user.id), max: favorites.MAX_PER_USER });
  } catch (err) {
    next(err);
  }
});

// Agrega uno o varios (al loguearse, el navegador sube los que el visitante había marcado).
app.post('/api/favorites', requireAuth, async (req, res, next) => {
  try {
    const raw = req.body?.ids ?? req.body?.productId;
    const ids = favorites.cleanIds(raw).filter(id => PRODUCT_BY_ID.has(id));
    if (!ids.length) return res.status(400).json({ error: 'Producto no encontrado' });
    await favorites.add(req.user.id, ids);
    res.json({ ids: await favorites.list(req.user.id) });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/favorites/:productId', requireAuth, async (req, res, next) => {
  try {
    await favorites.remove(req.user.id, req.params.productId);
    res.json({ ids: await favorites.list(req.user.id) });
  } catch (err) {
    next(err);
  }
});

// Pedido en armado guardado en el servidor: el mismo usuario en otra compu ve los cambios en vivo.
function cartModeFor(req, res) {
  const mode = carts.cleanMode(req.query.mode || req.body?.mode);
  if (!mode) {
    res.status(400).json({ error: 'Modo de pedido no válido' });
    return '';
  }
  if (mode === 'brasil' && !canOrderBrasil(req.user)) {
    res.status(403).json({ error: 'No autorizado' });
    return '';
  }
  return mode;
}

app.get('/api/cart', requireAuth, async (req, res, next) => {
  try {
    const mode = cartModeFor(req, res);
    if (!mode) return;
    res.set('Cache-Control', 'no-store');
    const since = Number(req.query.since);
    if (Number.isFinite(since) && since > 0) {
      const version = await carts.getVersion(req.user.id, mode);
      if (version === since) return res.json({ unchanged: true, version });
    }
    res.json(await carts.get(req.user.id, mode));
  } catch (err) {
    next(err);
  }
});

app.put('/api/cart', requireAuth, async (req, res, next) => {
  try {
    const mode = cartModeFor(req, res);
    if (!mode) return;
    const result = await carts.save(req.user.id, mode, {
      items: req.body?.items,
      notes: req.body?.notes,
      clientId: req.body?.clientId
    });
    res.json(result);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// Pedidos guardados: se guarda el pedido actual con un nombre para retomarlo después.
app.get('/api/cart/saved', requireAuth, async (req, res, next) => {
  try {
    const mode = cartModeFor(req, res);
    if (!mode) return;
    res.set('Cache-Control', 'no-store');
    res.json({ saved: await carts.listSaved(req.user.id, mode) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/cart/saved', requireAuth, async (req, res, next) => {
  try {
    const mode = cartModeFor(req, res);
    if (!mode) return;
    const saved = await carts.addSaved(req.user.id, mode, {
      name: req.body?.name,
      items: req.body?.items,
      notes: req.body?.notes
    });
    res.json({ saved });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// Abre un pedido guardado: lo saca de la lista y lo devuelve para que pase a ser el pedido actual.
app.post('/api/cart/saved/:id/open', requireAuth, async (req, res, next) => {
  try {
    const mode = cartModeFor(req, res);
    if (!mode) return;
    const order = await carts.takeSaved(req.user.id, mode, req.params.id);
    if (!order) return res.status(404).json({ error: 'Ese pedido ya no está guardado.' });
    res.json({ order });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/cart/saved/:id', requireAuth, async (req, res, next) => {
  try {
    const mode = cartModeFor(req, res);
    if (!mode) return;
    await carts.takeSaved(req.user.id, mode, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Eventos que manda el navegador del cliente (visitas, productos vistos, carrito…).
app.post('/api/activity', async (req, res) => {
  const user = getSessionUser(req);
  if (!user || user.role === 'admin') return res.status(204).end();
  const events = (Array.isArray(req.body?.events) ? req.body.events : []).filter(e => activity.CLIENT_TYPES.has(e?.type));
  await activity.record(user, events, req);
  res.status(204).end();
});

app.get('/api/admin/activity', requireAdmin, async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const [summary, events] = await Promise.all([
      activity.summary(days),
      activity.list({ userId: String(req.query.user || ''), limit: req.query.limit, before: Number(req.query.before) || 0 })
    ]);
    const userById = new Map(db.users.map(u => [u.id, u]));
    res.json({
      days,
      users: db.users.filter(u => u.role !== 'admin').map(u => ({
        id: u.id,
        username: u.username,
        name: u.name || '',
        local: u.local || '',
        provincia: u.provincia || '',
        phone: u.phone || '',
        createdAt: u.createdAt || null,
        createdBy: u.createdBy || '',
        priceListName: getListById(u.priceListId)?.name || null,
        stats: summary[u.id] || { visitas: 0, productos: 0, carrito: 0, pdfs: 0, pedidos: 0, dias: 0, lastAt: null }
      })),
      events: events.map(e => {
        const u = userById.get(e.userId);
        const detail = { ...e.detail };
        const p = detail.productId ? PRODUCT_BY_ID.get(detail.productId) : null;
        if (p && !detail.name) detail.name = resolvedName(p);
        return { ...e, detail, username: u?.username || '', userName: u?.name || '' };
      })
    });
  } catch (err) {
    console.error('GET /api/admin/activity', err);
    res.status(500).json({ error: err.message || 'No se pudo leer la actividad.' });
  }
});

app.get('/api/admin/users', requireAdmin, (req, res) => {
  res.json({
    users: db.users.map(u => ({
      ...publicUser(u),
      priceListName: getListById(u.priceListId)?.name || null
    }))
  });
});

/** Permiso de pedidos a Brasil de un cliente: hace falta elegir la lista de precios para Brasil. */
function brasilAccessFromBody(body) {
  const brasilAccess = body?.brasilAccess === true;
  const id = String(body?.brasilPriceListId || '');
  const brasilPriceListId = getListById(id) ? id : '';
  if (brasilAccess && !brasilPriceListId) {
    return { error: 'Para pedir a Brasil elegí la lista de precios de Brasil.', brasilAccess: false, brasilPriceListId };
  }
  return { brasilAccess, brasilPriceListId };
}

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim() || username;
  const password = String(req.body?.password || '');
  const role = req.body?.role === 'admin' ? 'admin' : 'cliente';
  const priceListId = String(req.body?.priceListId || '');
  if (!username || !password) {
    return res.status(400).json({ error: 'Usuario y contraseña son obligatorios' });
  }
  if (db.users.some(u => u.username.toLowerCase() === username)) {
    return res.status(400).json({ error: 'Ese usuario ya existe' });
  }
  if (!getListById(priceListId)) {
    return res.status(400).json({ error: 'Lista de precios inválida' });
  }
  const brasil = brasilAccessFromBody(req.body);
  if (brasil.error) return res.status(400).json({ error: brasil.error });
  const user = {
    id: uid(),
    username,
    name,
    passwordHash: hashPassword(password),
    role,
    priceListId,
    discountPercent: parseDiscountPercent(req.body?.discountPercent),
    showStock: req.body?.showStock === true,
    brasilAccess: brasil.brasilAccess,
    brasilPriceListId: brasil.brasilPriceListId
  };
  if (USE_PG) {
    await insertPgUser(user);
    db.users.push(user);
  } else {
    db.users.push(user);
    await saveDb(db);
  }
  res.json({ user: publicUser(user) });
});

app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
  if (req.body?.name != null) user.name = String(req.body.name).trim() || user.username;
  if (req.body?.role) {
    const role = req.body.role === 'admin' ? 'admin' : 'cliente';
    if (user.role === 'admin' && role !== 'admin') {
      const admins = db.users.filter(u => u.role === 'admin');
      if (admins.length <= 1) {
        return res.status(400).json({ error: 'Tiene que quedar al menos un administrador' });
      }
    }
    user.role = role;
  }
  if (req.body?.priceListId) {
    if (!getListById(req.body.priceListId)) {
      return res.status(400).json({ error: 'Lista de precios inválida' });
    }
    user.priceListId = req.body.priceListId;
  }
  if (req.body?.discountPercent != null) {
    user.discountPercent = parseDiscountPercent(req.body.discountPercent);
  }
  if (typeof req.body?.showStock === 'boolean') {
    user.showStock = req.body.showStock;
  }
  if (typeof req.body?.brasilAccess === 'boolean' || req.body?.brasilPriceListId !== undefined) {
    const next = brasilAccessFromBody({
      brasilAccess: typeof req.body.brasilAccess === 'boolean' ? req.body.brasilAccess : user.brasilAccess === true,
      brasilPriceListId: req.body.brasilPriceListId !== undefined ? req.body.brasilPriceListId : user.brasilPriceListId
    });
    if (next.error) return res.status(400).json({ error: next.error });
    user.brasilAccess = next.brasilAccess;
    user.brasilPriceListId = next.brasilPriceListId;
  }
  if (req.body?.password) {
    const password = String(req.body.password);
    if (password.length < 4) return res.status(400).json({ error: 'La contraseña es demasiado corta' });
    user.passwordHash = hashPassword(password);
  }
  if (USE_PG) await updatePgUser(user);
  else await saveDb(db);
  res.json({ user: publicUser(user) });
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const index = db.users.findIndex(u => u.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Usuario no encontrado' });
  const user = db.users[index];
  if (user.id === req.user.id) {
    return res.status(400).json({ error: 'No podés eliminar tu propio usuario' });
  }
  if (user.role === 'admin') {
    const admins = db.users.filter(u => u.role === 'admin');
    if (admins.length <= 1) {
      return res.status(400).json({ error: 'Tiene que quedar al menos un administrador' });
    }
  }
  if (USE_PG) await deletePgUser(user.id);
  db.users.splice(index, 1);
  if (!USE_PG) await saveDb(db);
  await favorites.removeUser(user.id);
  await carts.removeUser(user.id);
  res.json({ ok: true });
});

app.use((err, req, res, next) => {
  console.error(err);
  const status = Number(err.status) || 500;
  if (String(req.path || '').startsWith('/api/')) {
    return res.status(status).json({ error: err.message || 'Error de servidor' });
  }
  res.status(status).send(err.message || 'Error');
});

if (require.main === module) {
  dbReady
    .then(() => {
      app.listen(PORT, () => {
        console.log(`Catálogo Lupo B2B en http://localhost:${PORT}`);
        console.log(USE_PG
          ? 'Persistencia: Postgres (DATABASE_URL)'
          : (USE_REMOTE_DB ? 'Persistencia: db.json remoto (GitHub rama data)' : 'Persistencia: db.json local'));
        console.log('Admin: admin / admin123');
        console.log('Cliente: cliente / cliente123');
      });
    })
    .catch(err => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = app;
