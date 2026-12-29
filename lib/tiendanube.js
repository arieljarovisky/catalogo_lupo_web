/**
 * Lee artículos de la Tienda Nube propia (lupo.ar) para subirlos al catálogo desde /admin.
 * Usa las páginas públicas de la tienda, así que no hace falta ninguna clave:
 *  - la lista de artículos sale del sitemap (link y foto de cada uno);
 *  - los talles, colores y fotos salen de la ficha del artículo.
 * Solo se piden páginas de la tienda configurada (TIENDANUBE_URL): nunca un link a otro sitio.
 */
const STORE_URL = String(process.env.TIENDANUBE_URL || 'https://lupo.ar').trim().replace(/\/+$/, '');
const STORE_HOST = new URL(STORE_URL).hostname.replace(/^www\./, '');
const HEADERS = { 'User-Agent': 'CatalogoLupo/1.0', Accept: 'text/html,application/xml', 'Accept-Language': 'es-AR,es' };
const LIST_CACHE_MS = 5 * 60_000;
const TIMEOUT_MS = 20_000;
const MAX_IMAGES = 12;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeHtml(text) {
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, body) => {
    if (body[0] !== '#') return ENTITIES[body.toLowerCase()] ?? all;
    const code = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

function clean(text) {
  return decodeHtml(String(text ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function fold(text) {
  return String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Link de un artículo de la tienda → su "slug", o '' si no es de la tienda. Acepta el slug solo. */
function slugFromInput(raw) {
  const value = String(raw || '').trim();
  if (/^[a-z0-9][a-z0-9_-]{0,200}$/i.test(value)) return value.toLowerCase();
  let url;
  try { url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`); } catch { return ''; }
  if (url.hostname.replace(/^www\./, '') !== STORE_HOST) return '';
  const match = url.pathname.match(/^\/productos\/([a-z0-9_-]{1,200})\/?$/i);
  return match ? match[1].toLowerCase() : '';
}

/** Fotos de la tienda: siempre https y del CDN de Tienda Nube. */
function photoUrl(raw) {
  const value = decodeHtml(raw).trim().replace(/^\/\//, 'https://');
  return /^https:\/\/[a-z0-9-]+\.mitiendanube\.com\/[^\s"'<>]+$/i.test(value) ? value : '';
}

function titleFromSlug(slug) {
  const text = slug.replace(/[-_]+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function parseSitemap(xml) {
  const out = [];
  const seen = new Set();
  for (const [, block] of String(xml).matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const slug = slugFromInput(decodeHtml(block.match(/<loc>\s*([^<]+?)\s*<\/loc>/)?.[1]));
    if (!slug || !/\/productos\//.test(block) || seen.has(slug)) continue;
    seen.add(slug);
    out.push({
      slug,
      name: titleFromSlug(slug),
      image: photoUrl(block.match(/<image:loc>\s*([^<]+?)\s*<\/image:loc>/)?.[1]),
      url: `${STORE_URL}/productos/${slug}/`
    });
  }
  return out;
}

/**
 * Código de artículo: el número que está en el link o en el nombre y con el que empieza el SKU
 * ("...-art-5693" + SKU 569300130309 → "5693"; "...-3223-089" → "3223-089").
 */
function articleCode(slug, name, skus) {
  const digits = skus.map(s => String(s || '').replace(/\D/g, '').replace(/^0+/, '')).filter(Boolean);
  const candidates = [];
  for (const text of [slug, fold(name)]) {
    for (const m of text.matchAll(/(?<!\d)(\d{3,6})(?:[-\s](\d{2,3})(?!\d))?/g)) {
      if (m[2]) candidates.push([m[1], m[2]]);
      candidates.push([m[1], '']);
    }
  }
  for (const [base, variant] of candidates) {
    const key = base.replace(/^0+/, '');
    if (digits.some(d => d.startsWith(key + variant))) return variant ? `${base}-${variant}` : base;
  }
  // Sin SKU que lo confirme, solo un número de 4 o más cifras ("100% algodón" no es un código).
  return candidates.find(c => !c[1] && c[0].length >= 4)?.[0] || '';
}

const SIZE_ORDER = ['PP', 'P', 'M', 'G', 'GG', 'XG', 'XL', 'XXG', 'XXL', 'XXXG', 'XXXL'];
function sortSizes(sizes) {
  const rank = s => { const i = SIZE_ORDER.indexOf(s); return i < 0 ? SIZE_ORDER.length : i; };
  return [...sizes].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'es', { numeric: true }));
}

/** Primer párrafo de la descripción de la ficha (el resto son envíos, cambios y preguntas frecuentes). */
function shortDescription(html, fallback) {
  const block = html.match(/class="js-product-description[^>]*>([\s\S]*?)<\/div>/)?.[1] || '';
  for (const [, p] of block.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
    const text = clean(p);
    if (text.length >= 40) return text.slice(0, 600);
  }
  return clean(fallback).slice(0, 600);
}

function parseProduct(html, slug) {
  const text = String(html);
  let ld = null;
  for (const [, body] of text.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const data = JSON.parse(body);
      if (data?.['@type'] === 'Product') { ld = data; break; }
    } catch {}
  }
  // El primer data-variants de la ficha es el del artículo; los demás son de "productos relacionados".
  let variants = [];
  try { variants = JSON.parse(decodeHtml(text.match(/data-variants="([^"]*)"/)?.[1] || '[]')); } catch {}
  const name = clean(ld?.name);
  if (!name || !Array.isArray(variants) || !variants.length) return null;

  // Nombre de cada opción (Talle, Color…): solo dentro del bloque de variantes de este artículo.
  const labels = {};
  for (const m of text.matchAll(/<label[^>]*for="variation_(\d+)"[^>]*>([^<]*)<\/label>/g)) {
    const index = Number(m[1]) - 1;
    if (!(index in labels)) labels[index] = fold(clean(m[2]));
  }
  const optionIndex = re => [0, 1, 2].find(i => re.test(labels[i] || '') && variants.some(v => v[`option${i}`]));
  const sizeIndex = optionIndex(/talle|tamano|medida/);
  const colorIndex = optionIndex(/color/);

  const swatches = new Map();
  for (const m of text.matchAll(/style="background:\s*(#[0-9a-f]{6})\b[^"]*"\s+data-name="([^"]*)"/gi)) {
    const key = fold(decodeHtml(m[2]));
    if (!swatches.has(key)) swatches.set(key, m[1].toLowerCase());
  }

  const images = [];
  const addImage = raw => {
    const url = photoUrl(raw);
    if (url && !images.includes(url)) images.push(url);
  };
  for (const m of text.matchAll(/<a href="([^"]+)"[^>]*class="js-product-slide-link/g)) addImage(m[1]);
  if (!images.length) variants.forEach(v => addImage(v.image_url));

  const sizes = [];
  const colors = [];
  const rows = [];
  for (const v of variants) {
    if (v.is_visible === false) continue;
    // "Gg" y "GG" son el mismo talle.
    const size = sizeIndex === undefined ? '' : clean(v[`option${sizeIndex}`]).replace(/^[pmgxl]{1,4}$/i, s => s.toUpperCase());
    const color = colorIndex === undefined ? '' : clean(v[`option${colorIndex}`]);
    if (size && !sizes.includes(size)) sizes.push(size);
    if (color && !colors.some(c => c.name === color)) {
      colors.push({ name: color, hex: swatches.get(fold(color)) || '', image: photoUrl(v.image_url) });
    }
    // stock null en Tienda Nube = sin límite.
    rows.push({ size, color, stock: Number.isFinite(v.stock) ? v.stock : null });
  }
  return {
    storeId: String(variants[0].product_id || ''),
    slug,
    url: `${STORE_URL}/productos/${slug}/`,
    name,
    code: articleCode(slug, name, variants.map(v => v.sku)),
    sku: clean(variants[0].sku),
    description: shortDescription(text, ld?.description),
    images: images.slice(0, MAX_IMAGES),
    sizes: sortSizes(sizes),
    colors,
    variants: rows
  };
}

class StoreError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

async function getPage(url) {
  let res;
  try {
    res = await fetch(url, { headers: HEADERS, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (new URL(res.url || url).hostname.replace(/^www\./, '') !== STORE_HOST) {
      throw new StoreError('La tienda redirigió a otro sitio.');
    }
    if (res.ok) return await res.text();
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('No se pudo conectar con la Tienda Nube. Probá de nuevo en un rato.');
  }
  if (res.status === 404) throw new StoreError('Ese artículo no está en la Tienda Nube.', 404);
  throw new StoreError(`La Tienda Nube no dejó leer la página (error ${res.status}). Probá de nuevo en un rato.`);
}

let listCache = { at: 0, items: null };
async function listStoreProducts({ force = false } = {}) {
  if (!force && listCache.items && Date.now() - listCache.at < LIST_CACHE_MS) return listCache.items;
  const items = parseSitemap(await getPage(`${STORE_URL}/sitemap.xml`));
  if (!items.length) throw new StoreError('No se encontraron artículos en la Tienda Nube.');
  listCache = { at: Date.now(), items };
  return items;
}

async function fetchStoreProduct(slug) {
  const product = parseProduct(await getPage(`${STORE_URL}/productos/${slug}/`), slug);
  if (!product || !product.storeId) throw new StoreError('No se pudieron leer los datos de ese artículo.');
  return product;
}

module.exports = { STORE_HOST, slugFromInput, parseSitemap, parseProduct, articleCode, listStoreProducts, fetchStoreProduct };
