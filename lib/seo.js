/**
 * Lo que necesita Google para indexar el catálogo público:
 *  - /robots.txt: deja pasar las páginas públicas y bloquea admin, login, pedidos y rutas privadas.
 *  - /sitemap.xml: la portada y una página por producto publicado (/producto/<nombre>-<código>).
 *  - Título, descripción, Open Graph y URL canónica en la portada y en cada producto.
 *
 * Nada de esto lleva precios ni nombres de listas de precios: solo nombre, código, fotos,
 * colores, talles, categoría y descripción, lo mismo que ve un visitante sin usuario.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const DEFAULT_BASE_URL = 'https://catalogo.lupo.ar';
const SITE_NAME = 'Catálogo Lupo';
const HOME_TITLE = 'Catálogo mayorista Lupo 2026 | Ropa interior, lencería y medias';
const LANDING_TITLE = 'Lupo mayorista | Ropa interior, lencería, medias y deportivo';
const LANDING_DESCRIPTION = 'Distribución mayorista oficial de Lupo en Argentina: lencería, boxers, medias, deportivo y pijamas. Mirá el catálogo y pedí tu alta mayorista.';
const HOME_DESCRIPTION = 'Catálogo mayorista oficial de Lupo en Argentina: boxers, slips, lencería, medias y pijamas. Mirá fotos, colores y talles de cada artículo y pedí acceso para ver precios.';

// Mismos textos que ve el cliente (traducciones y nombres de catálogos de js/common.js).
const common = (() => {
  try {
    const ctx = { window: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'js', 'common.js'), 'utf8'), ctx);
    return ctx.window.LupoCommon;
  } catch (err) {
    console.error('seo: no se pudo cargar js/common.js', err);
    return null;
  }
})();
const translateText = v => (common ? common.translateText(v) : String(v || ''));
const catalogLabel = v => (common ? common.catalogLabel(v) : String(v || ''));
const sizesFrom = v => (common ? common.sizesFrom(v) : String(v || '').split(/\s*[•·|]\s*/).filter(Boolean));

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const escapeXml = escapeHtml;

function slugify(value) {
  return String(value || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

/** Base de las URL públicas (canónica). En producción siempre el dominio propio. */
function siteBaseUrl(req, isVercel) {
  const fixed = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (fixed) return fixed;
  if (isVercel) return DEFAULT_BASE_URL;
  const host = req.get('x-forwarded-host') || req.get('host');
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  return `${proto}://${host}`;
}

/** Las copias de prueba (*.vercel.app) no se indexan: así Google no ve el sitio duplicado. */
function isPreviewHost(req) {
  const host = String(req.get('x-forwarded-host') || req.get('host') || '').toLowerCase();
  return /\.vercel\.app(:\d+)?$/.test(host);
}

function absoluteUrl(base, src) {
  const value = String(src || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (/^(data|blob):/i.test(value)) return '';
  return `${base}${value.startsWith('/') ? '' : '/'}${value}`;
}

/** Recibe los productos que ve un visitante (sin precios) y les asigna su URL pública. */
function buildPublicIndex(items) {
  const bySlug = new Map();
  const byId = new Map();
  for (const item of items) {
    const name = translateText(item.name || '').trim() || item.code || '';
    let slug = slugify(`${name} ${item.code || ''}`) || slugify(item.id);
    if (bySlug.has(slug)) slug = slugify(item.id);
    if (!slug || bySlug.has(slug)) continue;
    const entry = { ...item, displayName: name, slug, url: `/producto/${slug}` };
    bySlug.set(slug, entry);
    byId.set(item.id, entry);
  }
  return { bySlug, byId, list: [...bySlug.values()] };
}

/** Si el nombre del producto cambió, el link viejo (mismo código al final) lleva al nuevo. */
function findMovedProduct(index, slug) {
  const s = String(slug || '').toLowerCase();
  if (index.byId.has(s)) return index.byId.get(s);
  const candidates = index.list.filter(e => {
    const code = slugify(e.code);
    return code && (s === code || s.endsWith(`-${code}`));
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function productColors(entry) {
  const seen = new Set();
  const out = [];
  for (const c of entry.colors || []) {
    const label = translateText(c.name || c.code || '').trim();
    const key = label.toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
}

function productSizes(entry) {
  return String(entry.sizes || '').trim() ? sizesFrom(entry.sizes) : [];
}

function productImages(entry, base) {
  const urls = [entry.image, ...(entry.images || []), ...(entry.colors || []).map(c => c.image)]
    .map(src => absoluteUrl(base, src))
    .filter(Boolean);
  return [...new Set(urls)];
}

function clip(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}

function productTitle(entry) {
  return `${entry.displayName} ${entry.code ? `(${entry.code}) ` : ''}| Lupo mayorista`;
}

function productDescription(entry) {
  const parts = [];
  const desc = translateText(entry.description || '').trim();
  parts.push(desc ? `${entry.displayName} Lupo, código ${entry.code}. ${desc}` : `${entry.displayName} Lupo, código ${entry.code}.`);
  const category = translateText(entry.category || '').trim();
  if (category && !desc) parts.push(`${category}.`);
  const colors = productColors(entry);
  if (colors.length) parts.push(`Colores: ${colors.slice(0, 6).join(', ')}${colors.length > 6 ? ' y más' : ''}.`);
  const sizes = productSizes(entry);
  if (sizes.length) parts.push(`Talles: ${sizes.join(', ')}.`);
  parts.push('Venta mayorista en Argentina.');
  return clip(parts.join(' '), 300);
}

function headTags({ title, description, canonical, image, type = 'website', noindex = false, jsonLd = null }) {
  const tags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    noindex ? '<meta name="robots" content="noindex, nofollow">' : '<meta name="robots" content="index, follow, max-image-preview:large">',
    `<meta property="og:site_name" content="${escapeHtml(SITE_NAME)}">`,
    '<meta property="og:locale" content="es_AR">',
    `<meta property="og:type" content="${escapeHtml(type)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(canonical)}">`,
    image ? `<meta property="og:image" content="${escapeHtml(image)}">` : '',
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    `<meta name="twitter:title" content="${escapeHtml(title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(description)}">`,
    image ? `<meta name="twitter:image" content="${escapeHtml(image)}">` : ''
  ];
  if (process.env.GOOGLE_SITE_VERIFICATION) {
    tags.push(`<meta name="google-site-verification" content="${escapeHtml(process.env.GOOGLE_SITE_VERIFICATION.trim())}">`);
  }
  if (jsonLd) {
    tags.push(`<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`);
  }
  return tags.filter(Boolean).join('\n  ');
}

let templateCache = null;
function indexTemplate() {
  if (templateCache && process.env.NODE_ENV === 'production') return templateCache;
  templateCache = fs.readFileSync(path.join(ROOT, 'catalogo-app.html'), 'utf8');
  return templateCache;
}

let landingCache = null;
function landingTemplate() {
  if (landingCache && process.env.NODE_ENV === 'production') return landingCache;
  landingCache = fs.readFileSync(path.join(ROOT, 'landing.html'), 'utf8');
  return landingCache;
}

function injectHead(html, tags) {
  return html.replace(/<title>[\s\S]*?<\/title>/, tags);
}

/** Landing de presentación de la marca (portada para quien no tiene usuario). */
function renderLanding({ base, noindex }) {
  const canonical = `${base}/`;
  const tags = headTags({
    title: LANDING_TITLE,
    description: LANDING_DESCRIPTION,
    canonical,
    image: `${base}/assets/landing/hero-lenceria.webp`,
    noindex,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: SITE_NAME,
      url: canonical,
      inLanguage: 'es-AR'
    }
  });
  return injectHead(landingTemplate(), tags);
}

/** Catálogo con título, descripción y vista previa para Google y WhatsApp. */
function renderHome({ base, noindex }) {
  const canonical = `${base}/catalogo`;
  const tags = headTags({
    title: HOME_TITLE,
    description: HOME_DESCRIPTION,
    canonical,
    noindex,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: SITE_NAME,
      url: canonical,
      inLanguage: 'es-AR'
    }
  });
  return injectHead(indexTemplate(), tags);
}

/**
 * Página de un producto: el mismo catálogo, que al cargar abre la ficha del producto.
 * Mientras carga (y para Google aunque no ejecute JavaScript) se ve la ficha armada en el servidor.
 */
function renderProduct({ base, entry, noindex }) {
  const canonical = `${base}${entry.url}`;
  const images = productImages(entry, base);
  const description = productDescription(entry);
  const colors = productColors(entry);
  const sizes = productSizes(entry);
  const category = translateText(entry.category || '').trim();
  const catalog = catalogLabel(entry.catalog || '');
  const desc = translateText(entry.description || '').trim();
  const tags = headTags({
    title: productTitle(entry),
    description,
    canonical,
    image: images[0] || '',
    type: 'product',
    noindex,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: SITE_NAME, item: `${base}/` },
        { '@type': 'ListItem', position: 2, name: entry.displayName, item: canonical }
      ]
    }
  });
  const ficha = `<article class="seo-product" id="seoProduct">
          <h1>${escapeHtml(entry.displayName)}</h1>
          <p class="seo-product-code">Código ${escapeHtml(entry.code || '')}</p>
          ${images[0] ? `<img src="${escapeHtml(images[0])}" alt="${escapeHtml(entry.displayName)}" width="480">` : ''}
          ${desc ? `<p>${escapeHtml(desc)}</p>` : ''}
          <ul>
            ${catalog ? `<li>Catálogo: ${escapeHtml(catalog)}</li>` : ''}
            ${category ? `<li>Categoría: ${escapeHtml(category)}</li>` : ''}
            ${colors.length ? `<li>Colores: ${escapeHtml(colors.join(', '))}</li>` : ''}
            ${sizes.length ? `<li>Talles: ${escapeHtml(sizes.join(', '))}</li>` : ''}
          </ul>
          <p><a href="/">Ver todo el catálogo Lupo</a></p>
        </article>`;
  const boot = `<script>window.LUPO_PRODUCT_ID = ${JSON.stringify(entry.id).replace(/</g, '\\u003c')};</script>`;
  return injectHead(indexTemplate(), tags)
    .replace('<section id="grid" class="grid"></section>', `<section id="grid" class="grid">${ficha}</section>`)
    .replace('<script src="/js/common.js', `${boot}\n  <script src="/js/common.js`);
}

function renderRobots(base) {
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /login',
    'Disallow: /brasil',
    'Disallow: /pedido/',
    'Disallow: /orders/',
    'Disallow: /pdfs/',
    'Disallow: /api/admin/',
    'Disallow: /api/orders',
    'Disallow: /api/pedido/',
    'Disallow: /api/login',
    'Disallow: /api/logout',
    'Disallow: /api/bot/',
    'Disallow: /*?pedido=',
    '',
    `Sitemap: ${base}/sitemap.xml`,
    ''
  ].join('\n');
}

function renderSitemap(base, index) {
  const urls = [
    `  <url>\n    <loc>${escapeXml(`${base}/`)}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>1.0</priority>\n  </url>`,
    `  <url>\n    <loc>${escapeXml(`${base}/catalogo`)}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>0.9</priority>\n  </url>`
  ];
  for (const entry of index.list) {
    const images = productImages(entry, base).slice(0, 10);
    const imageTags = images.map(src => `\n    <image:image>\n      <image:loc>${escapeXml(src)}</image:loc>\n    </image:image>`).join('');
    urls.push(`  <url>\n    <loc>${escapeXml(`${base}${entry.url}`)}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>${imageTags}\n  </url>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urls.join('\n')}\n</urlset>\n`;
}

module.exports = {
  slugify,
  siteBaseUrl,
  isPreviewHost,
  buildPublicIndex,
  findMovedProduct,
  renderHome,
  renderLanding,
  renderProduct,
  renderRobots,
  renderSitemap,
  productDescription
};
