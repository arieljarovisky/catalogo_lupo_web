const { escapeHtml, translateText, normalizeText, formatArs, formatFob, api, logout, catalogLabel, setCustomLabels, getCustomLabels, badgeInfo, badgeLabel, badgeStyle, isPromoLabel, sizesFrom, stockQty } = window.LupoCommon;

const state = { search: '', codes: '', catalog: '', category: '', size: '', color: '', badge: '', view: 'grid', promos: false, favs: false, sort: '' };
const $ = id => document.getElementById(id);
const SURTIDO_SIZE = 'Surtido';
const SURTIDO_COLOR = 'SURTIDO';
const SURTIDO_COLOR_NAME = 'Colores surtido';
const PROMOS_NAV = '__promos__';
const FAVS_NAV = '__favoritos__';
const LINGERIE_CATALOGS = new Set(['Lencería 2026', 'Lupo Lingerie PV 2026']);
const TEXT_SCALES = ['md', 'lg', 'xl'];
const brasilMode = (() => {
  const path = (location.pathname || '/').replace(/\/+$/, '') || '/';
  if (path === '/brasil') return true;
  return new URLSearchParams(location.search).get('pedido') === 'brasil';
})();
// En /brasil el admin ve FOB USD; un cliente con permiso ve precios en pesos de su lista para Brasil.
let fobPricing = brasilMode;
const PAGE_SIZE = 36;
const productIndex = new Map();
let products = [];
let filteredCache = [];
let filteredCacheKey = null;
let visibleCount = PAGE_SIZE;
let currentUser = null;
let cart = [];
let cartNotes = '';
let cartMsgTimer = null;
let whatsappNumber = '';
// Pedido mínimo (subtotal sin IVA) y aclaración de IVA; los manda el servidor en /api/me.
let minOrderArs = 200000;
let ivaNote = 'Los precios no incluyen IVA. Todo se factura siempre (IVA 21% aparte).';
const IVA_RATE = 0.21;
const IVA_TAG = '<span class="price-iva">+ IVA</span>';
let modalProduct = null;
// Catálogos propios (pestañas armadas en el admin) → URL de su PDF.
const customCatalogPdfs = new Map();
// Visitante sin usuario: ve el catálogo pero no precios ni pedidos.
let contactUrl = '';

// Registro de actividad del cliente (lo ve el admin en /admin → Actividad). Los admins no se registran.
const activityLog = (() => {
  const LAST_SEEN_KEY = 'lupo.activity.lastSeen';
  const VISIT_GAP_MS = 30 * 60 * 1000;
  let queue = [];
  let timer = null;
  let lastProductId = '';
  const enabled = () => Boolean(currentUser && currentUser.role !== 'admin' && !brasilMode);
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!queue.length) return;
    const body = JSON.stringify({ events: queue.splice(0) });
    try {
      if (navigator.sendBeacon && navigator.sendBeacon('/api/activity', new Blob([body], { type: 'application/json' }))) return;
    } catch {}
    fetch('/api/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true, credentials: 'same-origin' }).catch(() => {});
  }
  function track(type, detail = {}) {
    if (!enabled()) return;
    if (type === 'producto') {
      if (detail.productId === lastProductId) return;
      lastProductId = detail.productId;
    }
    queue.push({ type, detail, at: new Date().toISOString() });
    try { localStorage.setItem(LAST_SEEN_KEY, String(Date.now())); } catch {}
    if (queue.length >= 20) flush();
    else if (!timer) timer = setTimeout(flush, 4000);
  }
  // Una "visita" = abrir el catálogo después de 30 minutos sin actividad.
  function visit() {
    if (!enabled()) return;
    let last = 0;
    try { last = Number(localStorage.getItem(LAST_SEEN_KEY)) || 0; } catch {}
    if (Date.now() - last > VISIT_GAP_MS) track('visita');
    else try { localStorage.setItem(LAST_SEEN_KEY, String(Date.now())); } catch {}
  }
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  addEventListener('pagehide', flush);
  return { track, visit, flush };
})();
let lastTrackedSearch = '';
const trackSearchSoon = (() => {
  let t = null;
  return () => {
    clearTimeout(t);
    t = setTimeout(() => {
      const q = String(state.search || '').trim();
      if (q.length < 2 || q === lastTrackedSearch) return;
      lastTrackedSearch = q;
      activityLog.track('busqueda', { query: q, results: filtered().length });
    }, 1500);
  };
})();
// Favoritos: con usuario se guardan en la cuenta (/api/favorites); sin usuario, en este navegador
// hasta que ingrese (ahí se suben a su cuenta). En /brasil se usa la misma lista del usuario.
const HEART_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-9.3-9.2C1.4 8 3.4 4.5 7 4.5c2.1 0 3.6 1.1 5 3 1.4-1.9 2.9-3 5-3 3.6 0 5.6 3.5 4.3 6.8-1.8 4.6-9.3 9.2-9.3 9.2Z"/></svg>';
const favorites = (() => {
  const LOCAL_KEY = 'lupo-favs-v1-anon';
  let ids = new Set();
  let version = 0;
  const enabled = () => true;
  function readLocal() {
    try {
      const list = JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]');
      return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }
  function writeLocal() {
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify([...ids])); } catch {}
  }
  function set(list) {
    ids = new Set((list || []).filter(id => productIndex.has(id)));
    version++;
  }
  async function load() {
    if (!enabled()) return;
    if (!currentUser) {
      set(readLocal());
      return;
    }
    try {
      // Lo que marcó antes de ingresar se pasa a su cuenta.
      const pending = readLocal().filter(id => productIndex.has(id));
      const data = pending.length
        ? await api('/api/favorites', { method: 'POST', body: { ids: pending } })
        : await api('/api/favorites');
      if (pending.length) try { localStorage.removeItem(LOCAL_KEY); } catch {}
      set(data?.ids || []);
    } catch (err) {
      console.warn('No se pudieron cargar los favoritos:', err.message);
    }
  }
  async function toggle(id) {
    if (!enabled() || !productIndex.has(id)) return;
    const adding = !ids.has(id);
    if (adding) ids.add(id); else ids.delete(id);
    version++;
    syncFavoritesUi();
    if (adding) {
      const p = products.find(x => x.id === id);
      activityLog.track('favorito', { productId: id, code: p?.code, name: p ? productDisplayName(p) : '' });
    }
    if (!currentUser) {
      writeLocal();
      return;
    }
    try {
      const data = adding
        ? await api('/api/favorites', { method: 'POST', body: { productId: id } })
        : await api(`/api/favorites/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (Array.isArray(data?.ids)) set(data.ids);
    } catch (err) {
      if (adding) ids.delete(id); else ids.add(id);
      version++;
      showCartMsg(err.message || 'No se pudo guardar el favorito.', false);
    }
    syncFavoritesUi();
  }
  return {
    enabled,
    load,
    toggle,
    has: id => ids.has(id),
    get size() { return ids.size; },
    get version() { return version; }
  };
})();
function favButtonHtml(p) {
  if (!favorites.enabled()) return '';
  const on = favorites.has(p.id);
  return `<button type="button" class="fav-btn ${on ? 'on' : ''}" data-fav="${escapeHtml(p.id)}" aria-pressed="${on}" aria-label="${on ? 'Quitar de favoritos' : 'Guardar en favoritos'}" title="${on ? 'Quitar de favoritos' : 'Guardar en favoritos'}">${HEART_ICON}</button>`;
}
function syncFavoritesUi({ rerender = true } = {}) {
  const n = favorites.size;
  if ($('favCount')) {
    $('favCount').textContent = String(n);
    $('favCount').hidden = !n;
  }
  const navFav = document.querySelector(`#mainNav [data-catalog="${FAVS_NAV}"]`);
  if (navFav) navFav.textContent = n ? `Favoritos (${n})` : 'Favoritos';
  document.querySelectorAll('[data-fav]').forEach(btn => {
    const on = favorites.has(btn.dataset.fav);
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.setAttribute('aria-label', on ? 'Quitar de favoritos' : 'Guardar en favoritos');
    btn.title = on ? 'Quitar de favoritos' : 'Guardar en favoritos';
    const text = btn.querySelector('.fav-text');
    if (text) text.textContent = on ? 'En favoritos' : 'Guardar en favoritos';
  });
  // En la vista de favoritos, sacar uno lo saca de la lista.
  if (rerender && state.favs) render();
}
function onFavClick(e) {
  const btn = e.target.closest('[data-fav]');
  if (!btn) return false;
  e.preventDefault();
  e.stopPropagation();
  favorites.toggle(btn.dataset.fav);
  return true;
}
function trackCatalogChoice() {
  if (state.favs) activityLog.track('catalogo', { catalog: 'Favoritos' });
  else if (state.promos) activityLog.track('catalogo', { catalog: 'Promociones' });
  else if (state.catalog) activityLog.track('catalogo', { catalog: catalogLabel(state.catalog) });
}

function cartStorageKey() {
  const mode = brasilMode ? 'brasil' : 'mayorista';
  return `lupo-cart-v2-${mode}-${currentUser?.username || 'anon'}`;
}
function notesStorageKey() {
  const mode = brasilMode ? 'brasil' : 'mayorista';
  return `lupo-cart-notes-v1-${mode}-${currentUser?.username || 'anon'}`;
}
function textScaleKey() {
  return 'lupo-text-scale';
}
function getCodes(v) {
  return normalizeText(v).split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
}
function unique(arr) {
  return [...new Set(arr.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
}
function opt(select, values, label, translate = translateText) {
  select.innerHTML = `<option value="">${label}</option>` + values.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(translate(v))}</option>`).join('');
}
function colorLabel(c) {
  const name = translateText(c.name || '').trim();
  if (name) return name;
  const code = String(c.code || '').trim();
  return !code || code === '-' ? 'Sin color' : code;
}
function productColorNames(p) {
  const seen = new Set();
  const names = [];
  for (const c of p?.colors || []) {
    const label = colorLabel(c);
    if (!label || label === 'Sin color') continue;
    const key = normalizeText(label);
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(label);
  }
  return names;
}
function productDisplayName(p) {
  // Solo el nombre: los colores y talles se muestran como muestras debajo.
  return translateText(p?.name || '').trim() || p?.code || '';
}
// Color aproximado por nombre, para los colores que no traen muestra (hex) en el catálogo.
const COLOR_NAME_HEX = {
  negro: '#111111', preto: '#111111', preta: '#111111', blanco: '#ffffff', branco: '#ffffff', branca: '#ffffff', balnco: '#ffffff',
  'off white': '#f4f1e8', natural: '#efe6d2', crudo: '#efe6d2', nude: '#e3bfa3', piel: '#e3bfa3', beige: '#d9c3a0', areia: '#d8c4a0', arena: '#d8c4a0',
  caqui: '#b9a36f', gris: '#9a9a9a', cinza: '#9a9a9a', 'gris mezcla': '#a8a8a8', 'gris melange': '#a8a8a8', 'cinza mescla': '#a8a8a8',
  'gris plomo': '#5f6368', 'gris oscuro': '#4a4a4a', 'chumbo mescla': '#55585c', chumbo: '#4a4d50', plomo: '#5f6368', 'lunar grey': '#8d939a',
  azul: '#1f4e9c', 'azul marino': '#1b2a4a', marino: '#1b2a4a', marinho: '#1b2a4a', celeste: '#8ec5ea', 'azul acero': '#4a6b8a',
  'azul pastel': '#a9c6e8', 'azul nevoa': '#b7c7d6', 'azul niebla': '#b7c7d6', 'azul petroleo': '#1f4f5f', petroleo: '#1f4f5f', lagoon: '#3a9ca6',
  verde: '#2e7d32', 'verde militar': '#4b5320', oliva: '#6b6b2a', cacto: '#5a7d4a', 'lima citrico': '#c6e03a', lima: '#c6e03a',
  rojo: '#c62828', cereza: '#9b1b30', bordo: '#6d1a2b', vinho: '#6d1a2b', vino: '#6d1a2b', marsala: '#8a3a3a',
  rosa: '#f2a7bb', rose: '#e8b4b8', 'rosa suave': '#f5cdd6', fucsia: '#d81b78', 'fucsia glam': '#d81b78', coral: '#f27a5e', mauve: '#b784a7', malva: '#b784a7',
  violeta: '#7b3fa0', lila: '#b39ddb', chocolate: '#5a3a29', marron: '#6d4c35', capuchino: '#a07855', capuccino: '#a07855', capiccino: '#a07855', cappuccino: '#a07855',
  ceramica: '#b86b4b', argila: '#b5735a', arcilla: '#b5735a', 'asa delta': '#c9b59a', amarillo: '#f2c94c', naranja: '#f08a24', dorado: '#c9a646', plateado: '#c0c0c0'
};
function colorKey(v) {
  return normalizeText(v).replace(/\s+/g, ' ').trim();
}
function colorHexByName(name) {
  const key = colorKey(name);
  if (!key) return '';
  if (COLOR_NAME_HEX[key]) return COLOR_NAME_HEX[key];
  // "Azul Marino Oscuro" → prueba quitando palabras del final hasta encontrar un color conocido.
  const words = key.split(' ');
  for (let n = words.length - 1; n > 0; n--) {
    const hit = COLOR_NAME_HEX[words.slice(0, n).join(' ')];
    if (hit) return hit;
  }
  return '';
}
/** Fondo CSS de la muestra: el hex del catálogo, o el color por nombre (dos tonos si es "X y Z" / "X / Z"). */
function colorSwatchBg(c) {
  const hex = String(c?.hex || '');
  if (/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const names = [colorLabel(c), c?.name || ''];
  for (const name of names) {
    const parts = String(name).split(/\s+(?:y|e|&)\s+|\s*\/\s*/i).map(x => x.trim()).filter(Boolean);
    const hexes = parts.map(colorHexByName).filter(Boolean);
    if (hexes.length >= 2) return `linear-gradient(135deg, ${hexes[0]} 50%, ${hexes[1]} 50%)`;
    if (hexes.length === 1) return hexes[0];
  }
  return '';
}
function productSwatches(p) {
  const seen = new Set();
  const out = [];
  for (const c of p?.colors || []) {
    const label = colorLabel(c);
    if (!label || label === 'Sin color') continue;
    const key = normalizeText(label);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, bg: colorSwatchBg(c) });
  }
  return out;
}
const CARD_MAX_SWATCHES = 8;
function cardVariantsHtml(p) {
  const swatches = productSwatches(p);
  const shown = swatches.slice(0, CARD_MAX_SWATCHES);
  const extra = swatches.length - shown.length;
  const colorsHtml = shown.length
    ? `<div class="card-swatches" aria-label="Colores">${shown.map(s => s.bg
      ? `<span class="swatch" title="${escapeHtml(s.label)}" style="background:${escapeHtml(s.bg)}"><span class="sr-only">${escapeHtml(s.label)}</span></span>`
      : `<span class="swatch swatch-text" title="${escapeHtml(s.label)}">${escapeHtml(s.label.slice(0, 2))}</span>`
    ).join('')}${extra > 0 ? `<span class="swatch-more">+${extra}</span>` : ''}</div>`
    : '';
  const sizes = String(p?.sizes || '').trim() ? sizesFrom(p.sizes) : [];
  const sizesHtml = sizes.length
    ? `<div class="card-sizes" aria-label="Talles">${sizes.map(s => `<span class="size-box">${escapeHtml(s)}</span>`).join('')}</div>`
    : '';
  return colorsHtml || sizesHtml ? `<div class="card-variants">${colorsHtml}${sizesHtml}</div>` : '';
}
function productImage(p) {
  return assetUrl(p && p.image) || '/assets/sin-foto.svg';
}
function assetUrl(src) {
  const value = String(src || '').trim();
  if (!value) return '';
  if (/^(https?:|data:|blob:)/i.test(value)) return value;
  const path = value.startsWith('/') ? value : `/${value}`;
  return path.includes('?') ? path : `${path}?v=12`;
}
function colorPhoto(c) {
  return assetUrl(c && c.image);
}
/** Foto de color apta para el modal (no chips/swatches chicos del PDF). */
function colorMainPhoto(c) {
  if (!c) return '';
  if (c.hasCustomImage) return colorPhoto(c);
  const img = String(c.image || '');
  if (!img) return '';
  // Los "colores" sacados de los PDF de Brasil (assets/colors/lupo-*) son recortes de la grilla de
  // muestras, no fotos del producto: en el modal se queda la foto principal.
  if (/\/colors\/lupo-/i.test(img)) return '';
  return colorPhoto(c);
}
/** Fotos del color para la galería del detalle (la principal primero). */
function colorGallery(c) {
  const main = colorMainPhoto(c);
  if (!main) return [];
  const extra = Array.isArray(c.images) ? c.images.map(assetUrl).filter(Boolean) : [];
  return [main, ...extra.filter(src => src !== main)];
}
/** Fotos del producto sin color elegido: si la principal es de la galería de un color, también las otras. */
function productGallery(p) {
  const main = productImage(p);
  const owner = (p.colors || []).find(c => colorGallery(c).includes(main));
  const own = Array.isArray(p.images) ? p.images.map(assetUrl).filter(Boolean) : [];
  const rest = (owner ? colorGallery(owner) : own).filter(src => src !== main);
  return [main, ...rest];
}
/** Muestra la foto grande del detalle y, si hay más de una, las miniaturas para elegir. */
function setModalGallery(list) {
  const photos = (list || []).filter(Boolean);
  const img = $('modalImage');
  if (img && photos[0]) img.src = photos[0];
  const box = $('modalThumbs');
  if (!box) return;
  box.dataset.main = photos[0] || '';
  syncSetMainBtn(photos[0] || '');
  box.hidden = photos.length < 2;
  box.innerHTML = photos.length < 2 ? '' : photos.map((src, i) =>
    `<button type="button" class="modal-thumb${i === 0 ? ' active' : ''}" data-src="${escapeHtml(src)}" aria-label="Foto ${i + 1}"><img src="${escapeHtml(src)}" alt="" loading="lazy"></button>`
  ).join('');
}
function onModalThumbClick(e) {
  const btn = e.target.closest('.modal-thumb');
  if (!btn) return;
  $('modalImage').src = btn.dataset.src;
  $('modalThumbs').querySelectorAll('.modal-thumb').forEach(b => b.classList.toggle('active', b === btn));
  syncSetMainBtn(btn.dataset.src);
}
/** Admin: si la foto que se ve no es la principal, ofrece ponerla como principal. */
function syncSetMainBtn(shown) {
  const btn = $('modalSetMainBtn');
  if (!btn) return;
  const main = $('modalThumbs')?.dataset.main || '';
  btn.hidden = !isAdmin() || !shown || shown === main;
  btn.dataset.src = shown || '';
  placeModalThumbs();
}
/** Las miniaturas van arriba de la barra de edición del admin para no taparla. */
function placeModalThumbs() {
  const box = $('modalThumbs');
  const bar = $('modalPhotoEdit');
  if (!box) return;
  const barShown = bar && !bar.hidden && bar.style.display !== 'none';
  box.style.bottom = barShown ? `${bar.offsetHeight + 24}px` : '';
}
async function setModalMainPhoto() {
  if (!modalProduct || !isAdmin()) return;
  const src = $('modalSetMainBtn').dataset.src;
  if (!src) return;
  const code = selectedColorCode();
  const url = code
    ? `/api/admin/products/${modalProduct.id}/colors/${encodeURIComponent(code)}/image`
    : `/api/admin/products/${modalProduct.id}/image`;
  const data = await api(url, { method: 'POST', body: { src } });
  applyProductUpdate(data.product);
  showCartMsg(code ? 'Listo: es la foto principal del color.' : 'Listo: es la foto principal del producto.');
}
function isPublicMode() {
  return !currentUser;
}
function accessWhatsappUrl() {
  if (/^https:\/\//i.test(contactUrl)) return contactUrl;
  const text = encodeURIComponent('Hola! Quiero un usuario para ver los precios del catálogo mayorista Lupo.');
  const num = String(whatsappNumber || '').replace(/\D/g, '');
  return num ? `https://wa.me/${num}?text=${text}` : '/login';
}
function applyAccessMode() {
  const isPublic = isPublicMode();
  document.body.classList.toggle('is-public', isPublic);
  document.querySelectorAll('[data-public-only]').forEach(el => { el.hidden = !isPublic; });
  document.querySelectorAll('[data-auth-only]').forEach(el => { if (isPublic) el.hidden = true; });
  document.querySelectorAll('.accessWhatsapp').forEach(a => { a.href = accessWhatsappUrl(); });
  if ($('footerYear')) $('footerYear').textContent = String(new Date().getFullYear());
  if (isPublic && $('catalogBlurb')) {
    $('catalogBlurb').textContent = 'Colección 2026. Los precios están disponibles solo para clientes mayoristas.';
  }
}
const LOCK_ICON = '<svg class="lock-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
function isAdmin() {
  return currentUser?.role === 'admin';
}
function selectedColorCode() {
  const code = $('cartColor')?.value || '';
  if (!code || code === SURTIDO_COLOR || code === '-') return '';
  return code;
}
function syncModalPhotoEdit() {
  const wrap = $('modalPhotoEdit');
  if (!wrap) return;
  if (!isAdmin() || !modalProduct) {
    wrap.hidden = true;
    wrap.style.display = 'none';
    return;
  }
  wrap.hidden = false;
  wrap.style.display = '';
  const code = selectedColorCode();
  const color = code ? (modalProduct.colors || []).find(c => String(c.code) === code) : null;
  const hint = $('modalPhotoHint');
  const restore = $('modalRestorePhotoBtn');
  if (color) {
    hint.textContent = `Foto del color: ${colorLabel(color)}`;
    restore.hidden = !color.hasCustomImage;
  } else {
    hint.textContent = 'Foto principal del producto';
    restore.hidden = !modalProduct.hasCustomImage;
  }
  placeModalThumbs();
}
function indexProduct(p) {
  if (!p?.id) return;
  const colorText = (p.colors || []).map(c => `${c.code || ''} ${c.name || ''} ${colorLabel(c)}`).join(' ');
  const raw = [p.code, p.name, p.category, p.catalog, p.sizes, p.description, ...(p.tech || []), colorText].join(' ');
  productIndex.set(p.id, {
    search: normalizeText(`${translateText(raw)} ${raw}`),
    displayName: productDisplayName(p),
    desc: p.description || 'Sin descripción cargada.',
    categoryLabel: translateText(p.category),
    codeKey: normalizeCodeKey(p.code),
    colorKeys: (p.colors || []).map(c => normalizeText(colorLabel(c))),
    sizeKey: normalizeText(p.sizes)
  });
}
function indexProducts() {
  productIndex.clear();
  products.forEach(indexProduct);
  invalidateFilterCache();
}
function invalidateFilterCache() {
  filteredCacheKey = null;
}
function filterStateKey() {
  return [state.search, state.codes, state.catalog, state.category, state.size, state.color, state.badge, state.promos ? '1' : '0', state.favs ? `f${favorites.version}` : '0', state.sort].join('\0');
}
function applyProductUpdate(updated) {
  if (!updated?.id) return;
  const idx = products.findIndex(p => p.id === updated.id);
  if (idx < 0) return;
  const prev = products[idx];
  products[idx] = {
    ...prev,
    image: updated.image || prev.image,
    name: updated.name || prev.name,
    hasCustomImage: Boolean(updated.hasCustomImage),
    images: updated.images || prev.images,
    colors: (updated.colors || prev.colors || []).map(c => ({
      code: c.code,
      name: c.name,
      image: c.image,
      images: c.images,
      hasCustomImage: Boolean(c.hasCustomImage)
    })),
    badge: updated.badge != null ? updated.badge : prev.badge,
    badgeText: updated.badgeText != null ? updated.badgeText : prev.badgeText,
    stock: updated.stock != null ? updated.stock : prev.stock
  };
  indexProduct(products[idx]);
  invalidateFilterCache();
  if (modalProduct?.id === updated.id) {
    modalProduct = products[idx];
    const code = selectedColorCode();
    const color = code ? modalProduct.colors.find(c => String(c.code) === code) : null;
    setModalGallery(color && colorGallery(color).length ? colorGallery(color) : productGallery(modalProduct));
    $('cartColorChips').querySelectorAll('.choice-chip').forEach(btn => {
      if (btn.dataset.color === SURTIDO_COLOR) return;
      const match = modalProduct.colors.find(c => String(c.code) === btn.dataset.color);
      if (match) btn.dataset.image = colorMainPhoto(match) || '';
    });
    syncModalPhotoEdit();
  }
  render();
}
async function readImageFile(file) {
  if (!file) throw new Error('Elegí una imagen.');
  if (file.size > 6 * 1024 * 1024) throw new Error('La imagen no puede superar 6 MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('No se pudo leer el archivo'));
    reader.readAsDataURL(file);
  });
}
async function uploadModalPhoto(file) {
  if (!modalProduct || !isAdmin()) return;
  const dataUrl = await readImageFile(file);
  const code = selectedColorCode();
  const url = code
    ? `/api/admin/products/${modalProduct.id}/colors/${encodeURIComponent(code)}/image`
    : `/api/admin/products/${modalProduct.id}/image`;
  const data = await api(url, { method: 'POST', body: { dataUrl } });
  applyProductUpdate(data.product);
  showCartMsg(code ? 'Foto del color actualizada.' : 'Foto del producto actualizada.');
}
async function restoreModalPhoto() {
  if (!modalProduct || !isAdmin()) return;
  const code = selectedColorCode();
  const url = code
    ? `/api/admin/products/${modalProduct.id}/colors/${encodeURIComponent(code)}/image`
    : `/api/admin/products/${modalProduct.id}/image`;
  const data = await api(url, { method: 'DELETE' });
  applyProductUpdate(data.product);
  showCartMsg('Se restauró la foto original.');
}
function selectCatalog(catalogName) {
  state.favs = catalogName === FAVS_NAV;
  if (catalogName === FAVS_NAV) {
    state.promos = false;
    $('catalogFilter').value = '';
    setActiveCatalog(FAVS_NAV);
  } else if (catalogName === PROMOS_NAV) {
    state.promos = true;
    $('catalogFilter').value = '';
    setActiveCatalog(PROMOS_NAV);
  } else {
    state.promos = false;
    $('catalogFilter').value = catalogName || '';
    setActiveCatalog(catalogName || '');
  }
  syncState();
  render();
  trackCatalogChoice();
}
// Links de la landing: /catalogo?catalogo=lenceria abre el catálogo ya filtrado.
const CATALOG_PARAM_ALIASES = { deportivo: ['deportivo', 'sport', 'deporte'], boxers: ['boxers', 'boxer', 'slips'] };
function applyCatalogParam(catalogs) {
  const params = new URLSearchParams(location.search);
  if (params.has('favoritos') && favorites.enabled()) {
    state.favs = true;
    state.promos = false;
    setActiveCatalog(FAVS_NAV);
    return;
  }
  if (brasilMode) return;
  const raw = params.get('catalogo');
  if (!raw) return;
  const term = normalizeText(raw);
  const terms = CATALOG_PARAM_ALIASES[term] || [term];
  const names = catalogs.map(c => c.catalog);
  const match = terms.map(t => names.find(n => normalizeText(n).includes(t) || normalizeText(catalogLabel(n)).includes(t))).find(Boolean);
  if (match) {
    state.promos = false;
    $('catalogFilter').value = match;
    setActiveCatalog(match);
    syncState();
  }
}
function inCustomCatalog(p, name) {
  return Boolean(p.customCatalogs && Object.prototype.hasOwnProperty.call(p.customCatalogs, name));
}
function setActiveCatalog(catalogName) {
  document.querySelectorAll('#mainNav [data-catalog]').forEach(btn => {
    const key = btn.dataset.catalog || '';
    const active = state.favs ? key === FAVS_NAV
      : state.promos ? key === PROMOS_NAV
        : key === (catalogName || '') && key !== PROMOS_NAV && key !== FAVS_NAV;
    btn.classList.toggle('active', active);
  });
  $('favBtn')?.classList.toggle('active', state.favs);
}
function buildCatalogNav(catalogs) {
  const nav = $('mainNav');
  if (!nav) return;
  const custom = catalogs.filter(c => c.custom);
  const sorted = [...catalogs.filter(c => !c.custom)].sort((a, b) => {
    const al = LINGERIE_CATALOGS.has(a.catalog) ? 0 : 1;
    const bl = LINGERIE_CATALOGS.has(b.catalog) ? 0 : 1;
    if (al !== bl) return al - bl;
    return catalogLabel(a.catalog).localeCompare(catalogLabel(b.catalog), 'es');
  });
  nav.innerHTML = `<button type="button" data-catalog="" class="active">Todos</button>` +
    `<button type="button" data-catalog="${PROMOS_NAV}">Promociones</button>` +
    (favorites.enabled() ? `<button type="button" data-catalog="${FAVS_NAV}">Favoritos</button>` : '') +
    [...sorted, ...custom].map(c => `<button type="button" data-catalog="${escapeHtml(c.catalog)}">${escapeHtml(catalogLabel(c.catalog))}</button>`).join('');
  nav.querySelectorAll('[data-catalog]').forEach(btn => {
    btn.addEventListener('click', () => selectCatalog(btn.dataset.catalog || ''));
  });
}

function fillBadgeFilter() {
  const select = $('badgeFilter');
  if (!select) return;
  const current = select.value;
  const labels = getCustomLabels();
  select.innerHTML = `<option value="">Todas</option>` +
    labels.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.label)}</option>`).join('');
  if (current && labels.some(l => l.id === current)) select.value = current;
}
function cartLineKey(item) {
  return [item.code, item.size, item.colorCode, item.colorName || ''].join('||');
}
function normalizeCodeKey(code) {
  return String(code || '').trim().toUpperCase().replace(/^0+/, '').replace(/[^A-Z0-9]/g, '');
}
function findProductByCode(code) {
  const key = normalizeCodeKey(code);
  if (!key) return null;
  const exact = products.find(p => normalizeCodeKey(p.code) === key);
  if (exact) return exact;
  return products.find(p => normalizeCodeKey(p.code).endsWith(key) || key.endsWith(normalizeCodeKey(p.code))) || null;
}
function matchOrderColor(product, colorName) {
  const raw = String(colorName || '').trim();
  const n = normalizeText(raw);
  if (!n || n === 'surtido' || n === 'todos') {
    return { code: SURTIDO_COLOR, name: 'Surtido', image: '' };
  }
  const translated = normalizeText(translateText(raw));
  const colors = product?.colors || [];
  const hit = colors.find(c => {
    const name = normalizeText(c.name);
    const code = normalizeText(c.code);
    const tname = normalizeText(translateText(c.name || ''));
    return name === n || tname === n || name === translated || tname === translated || code === n;
  }) || colors.find(c => {
    const name = normalizeText(c.name);
    const tname = normalizeText(translateText(c.name || ''));
    return name.includes(n) || n.includes(name) || tname.includes(translated) || translated.includes(tname);
  });
  if (hit) {
    return {
      code: hit.code,
      name: translateText(hit.name) || hit.name || hit.code,
      image: hit.image || '',
      hasCustomImage: Boolean(hit.hasCustomImage)
    };
  }
  return { code: raw.slice(0, 40), name: translateText(raw) || raw, image: '' };
}
function matchOrderSize(size) {
  const raw = String(size || '').trim();
  const n = normalizeText(raw);
  if (!n || n === 'todos' || n === 'surtido') return SURTIDO_SIZE;
  return raw;
}
function parseOrderCsv(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    const parts = line.includes(';') ? line.split(';') : line.split(',');
    const cleaned = parts.map(p => p.trim().replace(/^"|"$/g, ''));
    // support leading empty column from Numbers export
    const start = cleaned[0] === '' ? 1 : 0;
    const code = cleaned[start] || '';
    const name = cleaned[start + 1] || '';
    const color = cleaned[start + 2] || '';
    const size = cleaned[start + 3] || '';
    const qty = parseInt(cleaned[start + 4], 10);
    if (!code || /^(codigo|código)$/i.test(code) || /^total$/i.test(code)) continue;
    if (!Number.isFinite(qty) || qty < 1) continue;
    rows.push({ code, name, color, size, qty });
  }
  return rows;
}
function findProductByName(name) {
  const n = normalizeText(translateText(name || ''));
  if (!n || n.length < 8) return null;
  let best = null;
  let bestScore = 0;
  for (const p of products) {
    const pn = normalizeText(translateText(p.name || ''));
    if (!pn) continue;
    if (pn === n) return p;
    if (pn.includes(n) || n.includes(pn)) {
      const score = Math.min(pn.length, n.length);
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
  }
  return bestScore >= 12 ? best : null;
}
function importOrderRows(rows, { notes, replace = true } = {}) {
  if (!rows.length) throw new Error('No se encontraron líneas válidas en el archivo.');
  const incoming = [];
  let matched = 0;
  let unmatched = 0;
  for (const row of rows) {
    const product = findProductByCode(row.code) || findProductByName(row.name);
    const color = matchOrderColor(product, row.color);
    const size = matchOrderSize(row.size);
    if (product) matched += 1;
    else unmatched += 1;
    incoming.push({
      productId: product?.id || '',
      code: product?.code || row.code,
      name: translateText(product?.name || row.name || row.code),
      size,
      colorCode: color.code,
      colorName: color.name,
      image: colorMainPhoto(color).replace(/\?v=\d+$/, '').replace(/^\//, '') || product?.image || '',
      priceArs: !fobPricing && Number.isFinite(product?.priceArs) ? product.priceArs : null,
      fobUsd: Number.isFinite(product?.fobUsd) ? product.fobUsd : null,
      qty: row.qty
    });
  }
  if (replace) cart = [];
  for (const line of incoming) {
    const key = cartLineKey(line);
    const existing = cart.find(item => cartLineKey(item) === key);
    if (existing) {
      existing.qty += line.qty;
      if (existing.fobUsd == null && line.fobUsd != null) existing.fobUsd = line.fobUsd;
      if (!existing.productId && line.productId) existing.productId = line.productId;
    } else {
      cart.push(line);
    }
  }
  if (notes) cartNotes = String(notes).slice(0, 800);
  saveCart();
  if ($('cartNotes')) $('cartNotes').value = cartNotes;
  updateCartBadge();
  updateOrderDock();
  renderCart();
  return { matched, unmatched, lines: incoming.length, units: cartTotalQty() };
}
function showImportMsg(text, ok = true) {
  const msg = $('importOrderMsg');
  if (!msg) return;
  msg.hidden = false;
  msg.textContent = text;
  msg.classList.toggle('ok', ok);
  msg.classList.toggle('err', !ok);
}
async function importOrderFromFile(file) {
  const text = await file.text();
  const rows = parseOrderCsv(text);
  const result = importOrderRows(rows, {
    notes: cartNotes || `Importado: ${file.name}`,
    replace: !cart.length
  });
  showImportMsg(`Importado: ${result.lines} líneas · ${result.matched} con catálogo${result.unmatched ? ` · ${result.unmatched} sin match` : ''}. Ya podés sumar más productos.`);
  openCart();
}
function loadCart() {
  if (isPublicMode()) return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(cartStorageKey()) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(item => item && item.code && item.qty > 0);
  } catch {
    return [];
  }
}
function loadNotes() {
  try {
    return String(localStorage.getItem(notesStorageKey()) || '').slice(0, 800);
  } catch {
    return '';
  }
}
function saveCartLocal() {
  try {
    localStorage.setItem(cartStorageKey(), JSON.stringify(cart));
    localStorage.setItem(notesStorageKey(), cartNotes);
  } catch {}
}
function saveCart() {
  if (!cart.length) setBrasilDraftToken('');
  saveCartLocal();
  cartSync?.changed();
  updateCartBadge();
  updateOrderDock();
}
// Pedido compartido: si el mismo usuario está en otra compu, los cambios llegan solos.
let cartSync = null;
let cartLiveTimer = null;
function startCartSync() {
  if (isPublicMode() || !window.LupoCartSync) return;
  cartSync = window.LupoCartSync.create({
    mode: brasilMode ? 'brasil' : 'mayorista',
    getState: () => ({ items: cart, notes: cartNotes }),
    onRemote: applyRemoteCart
  });
  cartSync.start();
}
function applyRemoteCart({ items, notes, updatedAt, initial }) {
  cart = (items || []).filter(item => item && item.code && item.qty > 0);
  cartNotes = String(notes || '').slice(0, 800);
  saveCartLocal();
  updateCartBadge();
  updateOrderDock();
  renderCart();
  if (initial) return;
  const live = $('cartLive');
  if (live) {
    const when = updatedAt ? new Date(updatedAt) : new Date();
    const time = when.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
    live.textContent = `Actualizado desde otra compu · ${time}`;
    live.hidden = false;
    live.classList.remove('flash-in');
    void live.offsetWidth;
    live.classList.add('flash-in');
  }
  const hint = $('dockHint');
  if (hint) {
    hint.textContent = 'Actualizado desde otra compu';
    clearTimeout(cartLiveTimer);
    cartLiveTimer = setTimeout(() => updateOrderDock(), 4000);
  }
}
function cartTotalQty() {
  return cart.reduce((sum, item) => sum + Number(item.qty || 0), 0);
}
function cartTotalMoney() {
  return cart.reduce((sum, item) => {
    const price = fobPricing ? item.fobUsd : item.priceArs;
    if (!Number.isFinite(price)) return sum;
    return sum + price * Number(item.qty || 0);
  }, 0);
}
function formatCatalogPrice(p) {
  if (fobPricing) {
    return Number.isFinite(p.fobUsd) ? formatFob(p.fobUsd) : 'Consultar';
  }
  return formatArs(p.priceArs);
}
function formatLinePrice(item) {
  if (fobPricing) {
    return Number.isFinite(item.fobUsd) ? formatFob(item.fobUsd) : 'Consultar';
  }
  return formatArs(item.priceArs);
}
function hasCatalogPrice(p) {
  return fobPricing ? Number.isFinite(p.fobUsd) : Number.isFinite(p.priceArs);
}
function hasDiscountPrice(p) {
  return !fobPricing
    && Number.isFinite(p.priceArs)
    && Number.isFinite(p.priceArsOriginal)
    && p.priceArsOriginal > p.priceArs;
}
function priceHtml(p) {
  if (isPublicMode()) return `${LOCK_ICON}<span>Precio solo clientes</span>`;
  if (fobPricing) return escapeHtml(formatCatalogPrice(p));
  if (!Number.isFinite(p.priceArs)) return escapeHtml('Consultar');
  if (hasDiscountPrice(p)) {
    return `<span class="price-original">${escapeHtml(formatArs(p.priceArsOriginal))}</span>`
      + `<span class="price-current">${escapeHtml(formatArs(p.priceArs))}</span>${IVA_TAG}`;
  }
  return escapeHtml(formatArs(p.priceArs)) + IVA_TAG;
}
function linePriceHtml(item) {
  if (fobPricing) return escapeHtml(formatLinePrice(item));
  if (!Number.isFinite(item.priceArs)) return escapeHtml('Consultar');
  if (hasDiscountPrice(item)) {
    return `<span class="price-original">${escapeHtml(formatArs(item.priceArsOriginal))}</span>`
      + ` <span class="price-current">${escapeHtml(formatArs(item.priceArs))}</span>`;
  }
  return escapeHtml(formatArs(item.priceArs));
}
function minOrderMissing() {
  if (brasilMode || !minOrderArs) return 0;
  return Math.max(0, minOrderArs - cartTotalMoney());
}
function updateCartBadge() {
  const count = cartTotalQty();
  const badge = $('cartCount');
  if (!badge) return;
  badge.textContent = String(count);
  badge.hidden = count === 0;
}
function updateOrderDock() {
  const dock = $('orderDock');
  if (!dock) return;
  const total = cartTotalQty();
  dock.hidden = total === 0;
  const money = cartTotalMoney();
  $('dockSummary').textContent = total
    ? `${total} unidad${total === 1 ? '' : 'es'} · ${fobPricing ? formatFob(money) : `${formatArs(money)} + IVA`}`
    : 'Pedido vacío';
  const missing = minOrderMissing();
  if ($('dockHint')) {
    $('dockHint').textContent = missing > 0
      ? `Faltan ${formatArs(missing)} para el mínimo de ${formatArs(minOrderArs)} + IVA`
      : 'Tocá para revisar y enviar';
    $('dockHint').classList.toggle('min-missing', missing > 0);
  }
  if ($('dockSendBtn')) $('dockSendBtn').disabled = total === 0 || missing > 0;
}
function applyTextScale(scale) {
  const next = TEXT_SCALES.includes(scale) ? scale : 'md';
  document.documentElement.dataset.text = next;
  try { localStorage.setItem(textScaleKey(), next); } catch {}
}
function bumpTextScale(delta) {
  const current = document.documentElement.dataset.text || localStorage.getItem(textScaleKey()) || 'md';
  const idx = Math.max(0, Math.min(TEXT_SCALES.length - 1, TEXT_SCALES.indexOf(current) + delta));
  applyTextScale(TEXT_SCALES[idx]);
}
function showCartMsg(text, ok = true) {
  const msg = $('cartFormMsg');
  if (!msg) return;
  msg.hidden = false;
  msg.textContent = text;
  msg.classList.toggle('ok', ok);
  msg.classList.toggle('err', !ok);
  clearTimeout(cartMsgTimer);
  cartMsgTimer = setTimeout(() => { msg.hidden = true; }, 1800);
}

async function init() {
  const me = await api('/api/me');
  currentUser = me?.user || null;
  whatsappNumber = me?.whatsappNumber || '';
  if (Number.isFinite(Number(me?.minOrderArs))) minOrderArs = Number(me.minOrderArs);
  if (me?.ivaNote) ivaNote = me.ivaNote;
  contactUrl = me?.contactUrl || '';
  if (!currentUser && brasilMode) {
    window.location.href = '/login';
    return;
  }
  applyAccessMode();
  if (currentUser) $('userName').textContent = currentUser.name || currentUser.username;
  activityLog.visit();

  const admin = isAdmin();
  if ($('adminLink')) $('adminLink').hidden = !admin;
  if ($('brasilLink')) $('brasilLink').hidden = true;
  if ($('mayoristaLink')) $('mayoristaLink').hidden = true;
  if ($('modalPhotoEdit')) {
    $('modalPhotoEdit').hidden = !admin;
    if (!admin) $('modalPhotoEdit').style.display = 'none';
  }

  if (brasilMode) {
    if (!admin && !currentUser.brasilAccess) {
      window.location.href = '/';
      return;
    }
    fobPricing = admin;
    document.title = 'Pedidos Brasil | Lupo';
    if ($('topbarMode')) $('topbarMode').textContent = 'Pedidos Brasil';
    if ($('catalogBlurb')) {
      $('catalogBlurb').textContent = fobPricing
        ? 'Productos de los catálogos de Brasil. Precios en FOB USD para pedidos a Brasil.'
        : 'Productos de los catálogos de Brasil para pedir por encargo. Precios en pesos, sin IVA.';
    }
    if ($('userList')) $('userList').textContent = fobPricing ? 'Pedido Brasil · FOB USD' : 'Pedido Brasil';
    if ($('mayoristaLink')) $('mayoristaLink').hidden = false;
    if ($('logoHome')) $('logoHome').href = '/brasil';
    document.body.classList.add('brasil-mode');
    if ($('brasilImport')) $('brasilImport').hidden = false;
    if ($('saveOrderBrasilBtn')) $('saveOrderBrasilBtn').hidden = false;
    if ($('cartTitle')) $('cartTitle').textContent = 'Pedido Brasil';
    if ($('viewPedidoPageBtn')) $('viewPedidoPageBtn').hidden = false;
    if ($('dockPedidoPageBtn')) $('dockPedidoPageBtn').hidden = false;
    if ($('ivaNotice')) $('ivaNotice').hidden = true;
    if ($('cartTotals')) $('cartTotals').hidden = true;
  } else if (currentUser) {
    if ($('ivaNoticeText')) {
      $('ivaNoticeText').textContent = `${ivaNote}${minOrderArs ? ` Pedido mínimo: ${formatArs(minOrderArs)} + IVA.` : ''}`;
    }
    if ($('ivaNotice')) $('ivaNotice').hidden = false;
    const discount = Number(me.discountPercent) || Number(me.user?.discountPercent) || 0;
    // El nombre de la lista de precios no se muestra a nadie.
    $('userList').textContent = discount > 0 ? `${discount}% off` : '';
    $('userList').hidden = !(discount > 0);
    if ((admin || currentUser.brasilAccess) && $('brasilLink')) $('brasilLink').hidden = false;
  }

  const catalog = brasilMode
    ? await api('/api/admin/catalog-brasil')
    : await api('/api/catalog');
  products = catalog.products || [];
  indexProducts();
  await favorites.load();
  syncSortOptions();
  setCustomLabels(catalog.labels || []);
  cart = loadCart();
  cartNotes = loadNotes();
  if ($('cartNotes')) $('cartNotes').value = cartNotes;
  startCartSync();
  applyTextScale(localStorage.getItem(textScaleKey()) || 'md');
  updateCartBadge();
  updateOrderDock();
  customCatalogPdfs.clear();
  for (const c of catalog.catalogs || []) if (c.custom && c.pdf) customCatalogPdfs.set(c.catalog, c.pdf);
  buildCatalogNav(catalog.catalogs || []);
  fillBadgeFilter();
  if ($('favBtn')) {
    $('favBtn').hidden = !favorites.enabled();
    $('favBtn').addEventListener('click', () => selectCatalog(state.favs ? '' : FAVS_NAV));
  }
  $('modalFavBtn')?.addEventListener('click', onFavClick);
  if ($('modalFavBtn')) $('modalFavBtn').hidden = !favorites.enabled();
  syncFavoritesUi({ rerender: false });

  const customNames = (catalog.catalogs || []).filter(c => c.custom).map(c => c.catalog);
  opt($('catalogFilter'), [...unique(products.map(p => p.catalog).filter(c => !customNames.includes(c))).sort((a, b) => {
    const al = LINGERIE_CATALOGS.has(a) ? 0 : 1;
    const bl = LINGERIE_CATALOGS.has(b) ? 0 : 1;
    return al !== bl ? al - bl : catalogLabel(a).localeCompare(catalogLabel(b), 'es');
  }), ...customNames], 'Todos', catalogLabel);
  opt($('categoryFilter'), unique(products.map(p => p.category)), 'Todas');
  opt($('sizeFilter'), unique(products.map(p => p.sizes).flatMap(sizesFrom)), 'Todos', v => v);
  opt($('colorFilter'), unique(products.flatMap(p => (p.colors || []).map(colorLabel))), 'Todos', v => v);

  $('headerSearchForm').addEventListener('submit', e => {
    e.preventDefault();
    syncState();
    render();
    trackSearchSoon();
  });
  const applyFilters = () => {
    syncState();
    render();
  };
  const applyFiltersSoon = debounce(applyFilters, 160);
  ['search', 'codes', 'catalogFilter', 'categoryFilter', 'sizeFilter', 'colorFilter', 'badgeFilter'].forEach(id => {
    $(id).addEventListener('input', () => {
      if (id === 'catalogFilter') { state.promos = false; state.favs = false; }
      if (id === 'catalogFilter') {
        syncState();
        setActiveCatalog(state.catalog);
      }
      if (id === 'search' || id === 'codes') applyFiltersSoon();
      else applyFilters();
      if (id === 'search') trackSearchSoon();
      if (id === 'catalogFilter') trackCatalogChoice();
      if (id === 'categoryFilter' && state.category) activityLog.track('catalogo', { catalog: `Categoría: ${translateText(state.category)}` });
    });
  });
  $('grid').addEventListener('click', e => {
    if (onFavClick(e)) return;
    const btn = e.target.closest('[data-open]');
    if (!btn) return;
    // Los links a /producto/... se pueden abrir en otra pestaña (Ctrl/Cmd + clic).
    if (btn.tagName === 'A' && (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1)) return;
    e.preventDefault();
    openModal(btn.dataset.open);
  });
  bindInfiniteScroll();
  $('offerCards').addEventListener('click', e => {
    const btn = e.target.closest('[data-offer]');
    if (!btn) return;
    const next = state.badge === btn.dataset.offer ? '' : btn.dataset.offer;
    $('badgeFilter').value = next;
    syncState();
    render();
  });
  $('clearBtn').addEventListener('click', resetFilters);
  $('copyBtn').addEventListener('click', copyVisibleCodes);
  $('gridBtn').addEventListener('click', () => setView('grid'));
  $('sortSelect')?.addEventListener('change', e => {
    state.sort = e.target.value;
    render();
  });
  $('listBtn').addEventListener('click', () => setView('list'));
  $('closeModal').addEventListener('click', closeModal);
  $('modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
  $('addToCartForm').addEventListener('submit', onAddToCart);
  $('cartSizeChips').addEventListener('click', e => onChipClick(e, 'size'));
  $('cartColorChips').addEventListener('click', e => onChipClick(e, 'color'));
  $('modalThumbs').addEventListener('click', onModalThumbClick);
  $('modalChangePhotoBtn')?.addEventListener('click', () => $('modalPhotoFile')?.click());
  $('modalSetMainBtn')?.addEventListener('click', async () => {
    try {
      await setModalMainPhoto();
    } catch (err) {
      showCartMsg(err.message || 'No se pudo cambiar la foto principal.', false);
    }
  });
  $('modalPhotoFile')?.addEventListener('change', async () => {
    const file = $('modalPhotoFile').files[0];
    $('modalPhotoFile').value = '';
    if (!file) return;
    try {
      await uploadModalPhoto(file);
    } catch (err) {
      showCartMsg(err.message || 'No se pudo actualizar la foto.', false);
    }
  });
  $('modalRestorePhotoBtn')?.addEventListener('click', async () => {
    try {
      await restoreModalPhoto();
    } catch (err) {
      showCartMsg(err.message || 'No se pudo restaurar la foto.', false);
    }
  });
  $('addToCartForm').addEventListener('click', e => {
    const step = e.target.closest('[data-qty-step]');
    if (!step) return;
    const input = $('cartQty');
    const maxAttr = input.getAttribute('max');
    const max = maxAttr != null && maxAttr !== '' ? Number(maxAttr) : null;
    let next = Math.max(1, (parseInt(input.value, 10) || 1) + Number(step.dataset.qtyStep));
    if (Number.isFinite(max) && max >= 0) next = Math.min(next, Math.max(0, max) || 1);
    if (Number.isFinite(max) && max <= 0) next = 1;
    input.value = String(next);
  });
  $('cartBtn').addEventListener('click', openCart);
  $('dockCartBtn')?.addEventListener('click', openCart);
  $('dockSendBtn')?.addEventListener('click', sendOrderWhatsapp);
  $('closeCart').addEventListener('click', closeCart);
  $('cartDrawer').addEventListener('click', e => {
    if (e.target.matches('[data-close-cart]')) closeCart();
  });
  $('clearCartBtn').addEventListener('click', clearCart);
  $('saveNewCartBtn')?.addEventListener('click', saveAndStartNew);
  $('saveOrderBrasilBtn')?.addEventListener('click', saveOrderBrasil);
  $('toggleSavedBtn')?.addEventListener('click', () => toggleSavedList());
  $('savedList')?.addEventListener('click', e => {
    const openBtn = e.target.closest('[data-open-saved]');
    if (openBtn) return openSavedOrder(openBtn.dataset.openSaved);
    const delBtn = e.target.closest('[data-delete-saved]');
    if (delBtn) deleteSavedOrder(delBtn.dataset.deleteSaved);
  });
  $('downloadExcelBtn')?.addEventListener('click', downloadOrderExcel);
  $('sendWhatsappBtn').addEventListener('click', sendOrderWhatsapp);
  $('cartNotes').addEventListener('input', () => {
    cartNotes = $('cartNotes').value.slice(0, 800);
    saveCart();
  });
  $('importOrderFile')?.addEventListener('change', async () => {
    const file = $('importOrderFile').files?.[0];
    $('importOrderFile').value = '';
    if (!file) return;
    try {
      await importOrderFromFile(file);
    } catch (err) {
      showImportMsg(err.message || 'No se pudo importar el CSV.', false);
    }
  });
  $('textBigger').addEventListener('click', () => bumpTextScale(1));
  $('textSmaller').addEventListener('click', () => bumpTextScale(-1));
  $('cartItems').addEventListener('click', onCartItemsClick);
  $('cartItems').addEventListener('change', onCartItemsChange);
  $('logoutBtn').addEventListener('click', logout);
  
  // Mobile filters toggle
  const filtersToggle = $('filtersToggle');
  const filtersPanel = $('filtersPanel');
  if (filtersToggle && filtersPanel) {
    filtersToggle.addEventListener('click', () => {
      const isOpen = !filtersPanel.classList.contains('collapsed');
      filtersPanel.classList.toggle('collapsed', isOpen);
      filtersToggle.classList.toggle('open', !isOpen);
      filtersToggle.setAttribute('aria-expanded', String(!isOpen));
    });
  }
  
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if ($('cartDrawer').classList.contains('open')) closeCart();
    else closeModal();
  });
  setCatalogStatus('');
  applyCatalogParam(catalog.catalogs || []);
  render();
  // Entró por la página de un producto (/producto/...): se abre su ficha.
  if (window.LUPO_PRODUCT_ID && !brasilMode) openModal(window.LUPO_PRODUCT_ID);
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
function setCatalogStatus(text) {
  const el = $('catalogStatus');
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || '';
}
function bindInfiniteScroll() {
  const sentinel = $('gridSentinel');
  if (!sentinel) return;
  sentinel.addEventListener('click', appendMoreProducts);
  if (typeof IntersectionObserver !== 'function') return;
  const io = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    appendMoreProducts();
  }, { rootMargin: '800px 0px' });
  io.observe(sentinel);
}
function appendMoreProducts() {
  const data = filtered();
  if (visibleCount >= data.length) return;
  const from = visibleCount;
  visibleCount = Math.min(data.length, visibleCount + PAGE_SIZE);
  $('grid').insertAdjacentHTML('beforeend', data.slice(from, visibleCount).map(card).join(''));
  syncSentinel(data.length);
}
function syncSentinel(total) {
  const sentinel = $('gridSentinel');
  if (sentinel) sentinel.hidden = visibleCount >= total;
}

function syncState() {
  state.search = $('search').value;
  state.codes = $('codes').value;
  state.catalog = $('catalogFilter').value;
  state.category = $('categoryFilter').value;
  state.size = $('sizeFilter').value;
  state.color = $('colorFilter').value;
  state.badge = $('badgeFilter') ? $('badgeFilter').value : '';
  if (state.catalog) { state.promos = false; state.favs = false; }
}
function resetFilters() {
  state.promos = false;
  state.favs = false;
  ['search', 'codes', 'catalogFilter', 'categoryFilter', 'sizeFilter', 'colorFilter', 'badgeFilter'].forEach(id => { if ($(id)) $(id).value = ''; });
  setActiveCatalog('');
  syncState();
  render();
}
function setView(view) {
  state.view = view;
  document.body.classList.toggle('list', view === 'list');
  $('gridBtn').classList.toggle('btn-black', view === 'grid');
  $('gridBtn').classList.toggle('btn-ghost', view !== 'grid');
  $('listBtn').classList.toggle('btn-black', view === 'list');
  $('listBtn').classList.toggle('btn-ghost', view !== 'list');
}
function matchesProductCode(query, code) {
  const q = normalizeCodeKey(query);
  const c = normalizeCodeKey(code);
  return Boolean(q && c && (c === q || c.startsWith(q)));
}
function isCodeQuery(q) {
  const compact = String(q || '').replace(/[^a-z0-9]/g, '');
  return compact.length >= 4 && /^\d+$/.test(compact);
}
function productSortPrice(p) {
  const v = fobPricing ? p.fobUsd : p.priceArs;
  return Number.isFinite(v) ? v : null;
}
/** Orden elegido en el selector. Los productos sin dato (sin stock o sin precio) van al final. */
function compareBySort(a, b) {
  const mode = state.sort;
  if (!mode) return 0;
  const byNullable = (x, y, dir) => {
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return dir * (x - y);
  };
  if (mode === 'stock-desc') return byNullable(productStockTotal(a), productStockTotal(b), -1);
  if (mode === 'stock-asc') return byNullable(productStockTotal(a), productStockTotal(b), 1);
  if (mode === 'price-asc') return byNullable(productSortPrice(a), productSortPrice(b), 1);
  if (mode === 'price-desc') return byNullable(productSortPrice(a), productSortPrice(b), -1);
  if (mode === 'code') return a.code.localeCompare(b.code, undefined, { numeric: true });
  if (mode === 'name') {
    const an = productIndex.get(a.id)?.displayName || a.name || '';
    const bn = productIndex.get(b.id)?.displayName || b.name || '';
    return an.localeCompare(bn, 'es', { sensitivity: 'base' });
  }
  return 0;
}
function syncSortOptions() {
  const select = $('sortSelect');
  if (!select) return;
  const hasStock = products.some(p => productStockTotal(p) != null);
  const hasPrice = products.some(p => productSortPrice(p) != null);
  select.querySelectorAll('option[data-needs]').forEach(opt => {
    const ok = opt.dataset.needs === 'stock' ? hasStock : hasPrice;
    opt.hidden = !ok;
    opt.disabled = !ok;
  });
  if (select.selectedOptions[0]?.disabled) {
    select.value = '';
    state.sort = '';
  }
}
function computeFiltered() {
  const q = normalizeText(state.search);
  const wantedCodes = getCodes(state.codes);
  const wantedColor = normalizeText(state.color);
  const wantedSize = normalizeText(state.size);
  return products.filter(p => {
    const idx = productIndex.get(p.id);
    const blob = idx?.search || '';
    if (q) {
      const codeHit = matchesProductCode(q, p.code);
      if (isCodeQuery(q) ? !codeHit : (!blob.includes(q) && !codeHit)) return false;
    }
    if (wantedCodes.length && !wantedCodes.some(c => matchesProductCode(c, p.code))) return false;
    if (state.favs) {
      if (!favorites.has(p.id)) return false;
    } else if (state.promos) {
      if (!p.badge || !isPromoLabel(p.badge)) return false;
    } else if (state.catalog && p.catalog !== state.catalog && !inCustomCatalog(p, state.catalog)) return false;
    if (state.category && p.category !== state.category) return false;
    if (wantedSize && !(idx?.sizeKey || normalizeText(p.sizes)).includes(wantedSize)) return false;
    if (wantedColor && !(idx?.colorKeys || []).some(label => label.includes(wantedColor))) return false;
    if (state.badge && p.badge !== state.badge) return false;
    return true;
  }).sort((a, b) => {
    // Los discontinuados van al final, con cualquier orden.
    const ad = a.discontinued ? 1 : 0;
    const bd = b.discontinued ? 1 : 0;
    if (ad !== bd) return ad - bd;
    const chosen = compareBySort(a, b);
    if (chosen) return chosen;
    // En un catálogo armado en el admin, el orden "recomendado" es el que se eligió ahí.
    if (state.catalog && !state.promos && (inCustomCatalog(a, state.catalog) || inCustomCatalog(b, state.catalog))) {
      const ai = inCustomCatalog(a, state.catalog) ? a.customCatalogs[state.catalog] : Number.POSITIVE_INFINITY;
      const bi = inCustomCatalog(b, state.catalog) ? b.customCatalogs[state.catalog] : Number.POSITIVE_INFINITY;
      if (ai !== bi) return ai - bi;
    }
    const al = LINGERIE_CATALOGS.has(a.catalog) ? 0 : 1;
    const bl = LINGERIE_CATALOGS.has(b.catalog) ? 0 : 1;
    if (al !== bl) return al - bl;
    const ao = Number.isFinite(a.sortOrder) ? a.sortOrder : Number.POSITIVE_INFINITY;
    const bo = Number.isFinite(b.sortOrder) ? b.sortOrder : Number.POSITIVE_INFINITY;
    if (ao !== bo) return ao - bo;
    const aw = a.badge ? 0 : 1;
    const bw = b.badge ? 0 : 1;
    if (aw !== bw) return aw - bw;
    return a.code.localeCompare(b.code, undefined, { numeric: true });
  });
}
function filtered() {
  const key = filterStateKey();
  if (key !== filteredCacheKey) {
    filteredCacheKey = key;
    filteredCache = computeFiltered();
    visibleCount = PAGE_SIZE;
  }
  return filteredCache;
}
function offerTagHtml(p) {
  if (!p.badge) return '';
  const style = badgeStyle(p.badge);
  const text = badgeLabel(p.badge, p.badgeText);
  if (!text) return '';
  return `<span class="offer-tag" style="${escapeHtml(style)}">${escapeHtml(text)}</span>`;
}

function renderOfferCards() {
  const wrap = $('offerCards');
  if (!wrap) return;
  const counts = {};
  products.forEach(p => {
    if (p.badge) counts[p.badge] = (counts[p.badge] || 0) + 1;
  });
  const cards = getCustomLabels().filter(l => counts[l.id] > 0);
  wrap.hidden = !cards.length;
  wrap.innerHTML = cards.map(b => `
    <button type="button" class="offer-card ${state.badge === b.id ? 'active' : ''}" data-offer="${escapeHtml(b.id)}" style="--tag-color:${escapeHtml(b.color)}">
      <b>${escapeHtml(b.label)}</b>
      <span>${counts[b.id]} ${counts[b.id] === 1 ? 'artículo' : 'artículos'}</span>
    </button>
  `).join('');
}
function render() {
  renderOfferCards();
  const data = filtered();
  $('resultCount').textContent = data.length;
  $('empty').style.display = data.length ? 'none' : 'block';
  syncEmptyMessage();
  const grid = $('grid');
  grid.innerHTML = data.slice(0, visibleCount).map(card).join('');
  syncSentinel(data.length);
}
const EMPTY_DEFAULT = { title: '', text: '' };
function syncEmptyMessage() {
  const title = $('empty')?.querySelector('h3');
  const text = $('empty')?.querySelector('p');
  if (!title || !text) return;
  if (!EMPTY_DEFAULT.title) {
    EMPTY_DEFAULT.title = title.textContent;
    EMPTY_DEFAULT.text = text.textContent;
  }
  if (state.favs && !favorites.size) {
    title.textContent = 'Todavía no guardaste favoritos.';
    text.textContent = currentUser
      ? 'Tocá el corazón de cualquier producto para guardarlo acá y encontrarlo rápido.'
      : 'Tocá el corazón de cualquier producto para guardarlo acá. Ingresá con tu usuario para que queden en tu cuenta.';
  } else {
    title.textContent = EMPTY_DEFAULT.title;
    text.textContent = EMPTY_DEFAULT.text;
  }
}
function productStockMap(p) {
  // En /brasil el stock (de LupoHub) es solo informativo: se muestra pero no limita el pedido FOB.
  return (p?.stock && typeof p.stock === 'object') ? p.stock : null;
}
function productStockTotal(p) {
  const stock = productStockMap(p);
  if (!stock) return null;
  const values = Object.values(stock).map(Number).filter(Number.isFinite);
  if (!values.length) return null;
  return values.reduce((a, b) => a + Math.max(0, b), 0);
}
function card(p) {
  const priced = hasCatalogPrice(p);
  const idx = productIndex.get(p.id);
  const title = idx?.displayName || productDisplayName(p);
  const totalStock = productStockTotal(p);
  const stockHtml = totalStock == null
    ? ''
    : totalStock > 0
      ? `<div class="product-stock-pill">${totalStock} u. en stock</div>`
      : `<div class="product-stock-pill out">Sin stock</div>`;
  const discontinuedHtml = p.discontinued ? '<div class="product-discontinued-pill">Discontinuado</div>' : '';
  return `<article class="product${p.discontinued ? ' is-discontinued' : ''}">
    <div class="thumb" data-open="${p.id}"><img loading="lazy" decoding="async" src="${productImage(p)}" alt="${escapeHtml(title)}"><span class="badge">${escapeHtml(p.code)}</span>${offerTagHtml(p)}${favButtonHtml(p)}</div>
    <div class="info">
      <h4>${escapeHtml(title)}</h4>
      ${cardVariantsHtml(p)}
      <div class="price ${isPublicMode() ? 'locked' : priced ? '' : 'muted'}">${priceHtml(p)}</div>
      ${discontinuedHtml}${stockHtml}
      <div class="meta"><span class="pill">${escapeHtml(catalogLabel(p.catalog))}</span><span class="pill">${escapeHtml(idx?.categoryLabel || translateText(p.category))}</span></div>
      <p class="desc">${escapeHtml(idx?.desc || p.description || 'Sin descripción cargada.')}</p>
      <div class="card-actions">
        ${p.url && !brasilMode
          ? `<a class="btn btn-black" href="${escapeHtml(p.url)}" data-open="${p.id}">${isPublicMode() ? 'Ver detalle' : 'Pedir'}</a>`
          : `<button class="btn btn-black" data-open="${p.id}">${isPublicMode() ? 'Ver detalle' : 'Pedir'}</button>`}
      </div>
    </div>
  </article>`;
}

function fillCartForm(p) {
  $('cartProductId').value = p.id;
  const sizes = sizesFrom(p.sizes);
  const colors = (p.colors && p.colors.length) ? p.colors : [{ code: '-', name: 'Sin color' }];
  const nameCounts = colors.reduce((acc, c) => {
    const key = normalizeText(colorLabel(c));
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  $('cartSizeChips').innerHTML = [
    ...sizes.map(s => `<button type="button" class="choice-chip" data-size="${escapeHtml(s)}"><span>${escapeHtml(s)}</span></button>`),
    `<button type="button" class="choice-chip" data-size="${escapeHtml(SURTIDO_SIZE)}"><span>${escapeHtml(SURTIDO_SIZE)}</span></button>`
  ].join('');
  $('cartColorChips').innerHTML = [
    ...colors.map(c => {
      const base = colorLabel(c);
      const dup = nameCounts[normalizeText(base)] > 1;
      const label = escapeHtml(dup ? `${base} · ${c.code}` : base);
      const src = colorMainPhoto(c) || '';
      const bg = colorSwatchBg(c);
      const dot = bg ? `<i class="chip-dot" style="background:${escapeHtml(bg)}"></i>` : '';
      return `<button type="button" class="choice-chip" data-color="${escapeHtml(c.code)}" data-name="${escapeHtml(translateText(c.name))}" data-image="${escapeHtml(src)}">${dot}<span>${label}</span></button>`;
    }),
    `<button type="button" class="choice-chip" data-color="${escapeHtml(SURTIDO_COLOR)}" data-name="Surtido" data-image=""><span>Surtido</span></button>`
  ].join('');
  $('cartQty').value = 1;
  $('cartQty').removeAttribute('max');
  $('cartFormMsg').hidden = true;
  if (sizes.length === 1) selectSize(sizes[0]);
  else selectSize('');
  if (colors.length === 1) selectColor(colors[0].code, translateText(colors[0].name));
  else selectColor('', '');
  syncStockHint();
}

function selectedVariantStock() {
  const p = modalProduct;
  if (!p || brasilMode) return null;
  const size = $('cartSize')?.value || '';
  const colorCode = $('cartColor')?.value || '';
  if (!size || !colorCode || size === SURTIDO_SIZE || colorCode === SURTIDO_COLOR) return null;
  return stockQty(p.stock, size, colorCode);
}

function syncChipStockLabels() {
  const p = modalProduct;
  const stock = productStockMap(p);
  const size = $('cartSize')?.value || '';
  const colorCode = $('cartColor')?.value || '';

  $('cartSizeChips')?.querySelectorAll('.choice-chip').forEach(btn => {
    const label = btn.querySelector('span') || btn;
    const s = btn.dataset.size || '';
    btn.classList.remove('is-oos');
    const old = btn.querySelector('.chip-stock');
    if (old) old.remove();
    if (!stock || !colorCode || colorCode === SURTIDO_COLOR || s === SURTIDO_SIZE) return;
    const qty = stockQty(stock, s, colorCode);
    if (qty == null) return;
    const el = document.createElement('span');
    el.className = 'chip-stock';
    el.textContent = qty > 0 ? `${qty} u.` : 'Agotado';
    btn.appendChild(el);
    if (qty <= 0 && !brasilMode) btn.classList.add('is-oos');
  });

  $('cartColorChips')?.querySelectorAll('.choice-chip').forEach(btn => {
    btn.classList.remove('is-oos');
    const old = btn.querySelector('.chip-stock');
    if (old) old.remove();
    const code = btn.dataset.color || '';
    if (!stock || !size || size === SURTIDO_SIZE || code === SURTIDO_COLOR) return;
    const qty = stockQty(stock, size, code);
    if (qty == null) return;
    const el = document.createElement('span');
    el.className = 'chip-stock';
    el.textContent = qty > 0 ? `${qty} u.` : 'Agotado';
    btn.appendChild(el);
    if (qty <= 0 && !brasilMode) btn.classList.add('is-oos');
  });
}

function syncStockHint() {
  const hint = $('cartStockHint');
  const addBtn = document.querySelector('#addToCartForm button[type="submit"]');
  if (!hint) return;
  syncChipStockLabels();
  const p = modalProduct;
  const stock = productStockMap(p);
  const size = $('cartSize')?.value || '';
  const colorCode = $('cartColor')?.value || '';
  const available = selectedVariantStock();

  if (!stock) {
    hint.hidden = true;
    hint.textContent = '';
    hint.className = 'stock-hint';
    $('cartQty')?.removeAttribute('max');
    if (addBtn) addBtn.disabled = false;
    return;
  }

  if (brasilMode) {
    const total = productStockTotal(p);
    const picked = size && colorCode && size !== SURTIDO_SIZE && colorCode !== SURTIDO_COLOR;
    const qty = picked ? stockQty(stock, size, colorCode) : null;
    hint.hidden = false;
    hint.className = 'stock-hint';
    hint.textContent = qty != null
      ? `Stock en Argentina: ${Math.max(0, qty)} u. para este talle y color`
      : `Stock en Argentina: ${total ?? 0} u. en total`;
    $('cartQty')?.removeAttribute('max');
    if (addBtn) addBtn.disabled = false;
    return;
  }

  if (!size || !colorCode || size === SURTIDO_SIZE || colorCode === SURTIDO_COLOR) {
    const total = productStockTotal(p);
    hint.hidden = false;
    hint.className = 'stock-hint';
    hint.textContent = total == null
      ? 'Elegí talle y color para ver el stock'
      : `Stock total: ${total} u. · Elegí talle y color`;
    $('cartQty')?.removeAttribute('max');
    if (addBtn) addBtn.disabled = false;
    return;
  }

  if (available == null) {
    hint.hidden = false;
    hint.className = 'stock-hint';
    hint.textContent = 'Sin límite de stock para esta combinación';
    $('cartQty')?.removeAttribute('max');
    if (addBtn) addBtn.disabled = false;
    return;
  }
  hint.hidden = false;
  if (available <= 0) {
    hint.textContent = 'Sin stock para este talle y color';
    hint.className = 'stock-hint warn';
    $('cartQty').value = 1;
    $('cartQty').setAttribute('max', '0');
    if (addBtn) addBtn.disabled = true;
    return;
  }
  hint.textContent = `Stock disponible: ${available}`;
  hint.className = 'stock-hint ok';
  $('cartQty').setAttribute('max', String(available));
  const qty = Math.max(1, parseInt($('cartQty').value, 10) || 1);
  if (qty > available) $('cartQty').value = available;
  if (addBtn) addBtn.disabled = false;
}

function selectSize(value) {
  $('cartSize').value = value || '';
  $('cartSizeChips').querySelectorAll('.choice-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.size === value);
  });
  syncStockHint();
}
function selectColor(code, name) {
  $('cartColor').value = code || '';
  $('cartColor').dataset.name = name || '';
  $('cartColorChips').querySelectorAll('.choice-chip').forEach(btn => {
    const same = btn.dataset.color === code && (btn.dataset.name === name || !name);
    btn.classList.toggle('active', Boolean(code) && same);
  });
  if (modalProduct && $('modalImage')) {
    if (code === SURTIDO_COLOR || !code) {
      setModalGallery(productGallery(modalProduct));
    } else {
      const fromProduct = (modalProduct.colors || []).find(c => String(c.code) === String(code));
      const chip = [...$('cartColorChips').querySelectorAll('.choice-chip')].find(btn => btn.classList.contains('active'));
      const gallery = colorGallery(fromProduct);
      setModalGallery(gallery.length ? gallery : [(chip && chip.dataset.image) || productImage(modalProduct)]);
    }
  }
  syncModalPhotoEdit();
  syncStockHint();
}
function onChipClick(e, kind) {
  const btn = e.target.closest('.choice-chip');
  if (!btn) return;
  if (kind === 'size') selectSize(btn.dataset.size);
  else selectColor(btn.dataset.color, btn.dataset.name);
}

/**
 * Link "Ver catálogo" del detalle. Lleva al catálogo propio (el PDF armado en el admin):
 * el de la pestaña abierta si el producto está ahí, si no el primero que lo tenga.
 * Los PDF originales de Brasil (en portugués) solo se muestran en el modo Brasil.
 */
function catalogSourceHtml(p) {
  const names = Object.keys(p.customCatalogs || {}).filter(name => customCatalogPdfs.has(name));
  if (names.length && !brasilMode) {
    const name = names.includes(state.catalog) ? state.catalog : (names.includes(p.catalog) ? p.catalog : names[0]);
    const page = p.customCatalogPages?.[name];
    const href = `${customCatalogPdfs.get(name)}${page ? `#page=${page}` : ''}`;
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">Ver catálogo ${escapeHtml(catalogLabel(name))}${page ? `, página ${page}` : ''}</a>`;
  }
  const brasilPdf = /(^|\/)pdfs\/lupo-/.test(p.pdf || '');
  if (!p.pdf || (brasilPdf && !brasilMode)) return '—';
  const href = p.pdf.startsWith('http') ? p.pdf : `${p.pdf.startsWith("/") ? "" : "/"}${p.pdf}${p.page ? `#page=${p.page}` : ''}`;
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">Ver catálogo${p.page ? `, página ${p.page}` : ''}</a>`;
}

function openModal(id) {
  const p = products.find(x => x.id === id);
  if (!p) return;
  modalProduct = p;
  setModalGallery(productGallery(p));
  const offer = $('modalOffer');
  const text = badgeLabel(p.badge, p.badgeText);
  if (offer) {
    offer.hidden = !text;
    offer.className = 'offer-tag';
    offer.style.cssText = badgeStyle(p.badge);
    offer.textContent = text;
  }
  $('modalTitle').textContent = productDisplayName(p);
  $('modalCode').textContent = p.code;
  if ($('modalFavBtn')) $('modalFavBtn').dataset.fav = p.id;
  syncFavoritesUi({ rerender: false });
  $('modalPrice').innerHTML = priceHtml(p);
  $('modalPrice').classList.toggle('muted', !isPublicMode() && !hasCatalogPrice(p));
  $('modalPrice').classList.toggle('locked', isPublicMode());
  $('modalDesc').textContent = p.description || '';
  fillCartForm(p);
  const priceRowLabel = fobPricing ? 'FOB USD' : 'Precio';
  $('modalMeta').innerHTML = `
    ${isPublicMode() ? '' : `<tr><td>${priceRowLabel}</td><td>${priceHtml(p)}</td></tr>`}
    <tr><td>Catálogo</td><td>${escapeHtml(catalogLabel(p.catalog))}</td></tr>
    ${p.discontinued ? '<tr><td>Estado</td><td><span class="product-discontinued-pill">Discontinuado</span> ya no viene en el catálogo nuevo</td></tr>' : ''}
    <tr><td>Categoría</td><td>${escapeHtml(translateText(p.category))}</td></tr>
    <tr><td>Talles</td><td>${sizesFrom(p.sizes).length && String(p.sizes || '').trim() ? `<div class="card-sizes">${sizesFrom(p.sizes).map(s => `<span class="size-box">${escapeHtml(s)}</span>`).join('')}</div>` : 'No detectado'}</td></tr>
    <tr><td>Colores</td><td>${productSwatches(p).length ? `<div class="modal-swatches">${productSwatches(p).map(s => `<span class="modal-swatch">${s.bg ? `<i class="swatch" style="background:${escapeHtml(s.bg)}"></i>` : ''}${escapeHtml(s.label)}</span>`).join('')}</div>` : 'No detectado'}</td></tr>
    <tr><td>Tecnología</td><td>${(p.tech || []).map(t => escapeHtml(t)).join(' · ') || 'No detectado'}</td></tr>
    <tr><td>Origen</td><td>${catalogSourceHtml(p)}</td></tr>`;
  syncModalPhotoEdit();
  $('modal').classList.add('open');
  // La barra de direcciones muestra el link del producto, para compartirlo.
  if (!brasilMode && p.url && location.pathname !== p.url) {
    if (!productPageTitle.saved) productPageTitle.saved = document.title;
    try { history.replaceState(null, '', p.url); } catch {}
  }
  if (!brasilMode && p.url) document.title = `${productDisplayName(p)} (${p.code}) | Lupo mayorista`;
  activityLog.track('producto', { productId: p.id, code: p.code, name: productDisplayName(p), catalog: catalogLabel(p.catalog) });
}
const productPageTitle = { saved: '' };
function closeModal() {
  const wasOpen = $('modal').classList.contains('open');
  $('modal').classList.remove('open');
  modalProduct = null;
  if (wasOpen && !brasilMode && location.pathname.startsWith('/producto/')) {
    try { history.replaceState(null, '', '/catalogo'); } catch {}
    document.title = productPageTitle.saved || 'Catálogo mayorista Lupo 2026 | Ropa interior, lencería y medias';
  }
}

function onAddToCart(e) {
  e.preventDefault();
  const p = products.find(x => x.id === $('cartProductId').value);
  if (!p) {
    showCartMsg('No se encontró el producto.', false);
    return;
  }
  const size = $('cartSize').value;
  const colorCode = $('cartColor').value;
  const colorName = $('cartColor').dataset.name || '';
  let qty = Math.max(1, parseInt($('cartQty').value, 10) || 1);
  if (!size || !colorCode) {
    showCartMsg('Elegí talle y color para continuar.', false);
    return;
  }
  const available = (!brasilMode && size !== SURTIDO_SIZE && colorCode !== SURTIDO_COLOR)
    ? stockQty(p.stock, size, colorCode)
    : null;
  let capped = false;
  if (available != null) {
    if (available <= 0) {
      showCartMsg('Sin stock para este talle y color.', false);
      return;
    }
    const existingKey = cartLineKey({ code: p.code, size, colorCode, colorName });
    const existingQty = cart.find(item => cartLineKey(item) === existingKey)?.qty || 0;
    if (existingQty + qty > available) {
      const room = available - existingQty;
      if (room <= 0) {
        showCartMsg(`Ya tenés el máximo disponible (${available}).`, false);
        return;
      }
      qty = room;
      capped = true;
    }
  }
  const incoming = {
    productId: p.id,
    code: p.code,
    name: translateText(p.name),
    size,
    colorCode,
    colorName,
    image: (() => {
      if (colorCode === SURTIDO_COLOR || !colorCode || colorCode === '-') return p.image || '';
      const color = (p.colors || []).find(c => String(c.code) === String(colorCode));
      return (color && colorMainPhoto(color).replace(/\?v=\d+$/, '').replace(/^\//, '')) || p.image || '';
    })(),
    priceArs: Number.isFinite(p.priceArs) ? p.priceArs : null,
    priceArsOriginal: Number.isFinite(p.priceArsOriginal) ? p.priceArsOriginal : null,
    fobUsd: Number.isFinite(p.fobUsd) ? p.fobUsd : null,
    qty
  };
  const key = cartLineKey(incoming);
  const existing = cart.find(item => cartLineKey(item) === key);
  if (existing) {
    existing.qty += qty;
    if (existing.priceArs == null && incoming.priceArs != null) existing.priceArs = incoming.priceArs;
    if (existing.priceArsOriginal == null && incoming.priceArsOriginal != null) {
      existing.priceArsOriginal = incoming.priceArsOriginal;
    }
    if (existing.fobUsd == null && incoming.fobUsd != null) existing.fobUsd = incoming.fobUsd;
  } else {
    cart.push(incoming);
  }
  saveCart();
  activityLog.track('carrito', { productId: p.id, code: p.code, name: productDisplayName(p), size, color: colorName || colorCode, qty });
  showCartMsg(capped ? `Se agregaron ${qty} u. (máximo disponible).` : `Agregado: ${qty} u.`);
  $('cartQty').value = 1;
  syncStockHint();
}

/* ---------- Pedidos guardados: guardar el actual y empezar otro sin perderlo ---------- */
let savedOrders = [];
let savedMsgTimer = null;
function savedModeQuery() {
  return `mode=${brasilMode ? 'brasil' : 'mayorista'}`;
}
function showSavedMsg(text, ok = true) {
  const msg = $('savedMsg');
  if (!msg) return;
  msg.hidden = !text;
  msg.textContent = text || '';
  msg.classList.toggle('ok', ok);
  msg.classList.toggle('err', !ok);
  clearTimeout(savedMsgTimer);
  if (text) savedMsgTimer = setTimeout(() => { msg.hidden = true; }, 4000);
}
function formatSavedDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function defaultOrderName() {
  return `Pedido ${new Date().toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
}
function renderSavedOrders() {
  if ($('savedCount')) $('savedCount').textContent = String(savedOrders.length);
  if ($('saveNewCartBtn')) $('saveNewCartBtn').disabled = !cart.length;
  const list = $('savedList');
  if (!list) return;
  if (!savedOrders.length) {
    list.innerHTML = '<li class="cart-saved-empty">No hay pedidos guardados.</li>';
    return;
  }
  list.innerHTML = savedOrders.map(o => `<li class="cart-saved-item">
      <div class="cart-saved-info">
        <b>${escapeHtml(o.name || 'Pedido sin nombre')}</b>
        <span>${o.lines} línea${o.lines === 1 ? '' : 's'} · ${o.units} unidad${o.units === 1 ? '' : 'es'} · ${escapeHtml(formatSavedDate(o.createdAt))}</span>
      </div>
      <button type="button" class="btn btn-black" data-open-saved="${escapeHtml(o.id)}">Abrir</button>
      <button type="button" class="btn btn-ghost" data-delete-saved="${escapeHtml(o.id)}" aria-label="Borrar ${escapeHtml(o.name || 'pedido')}">Borrar</button>
    </li>`).join('');
}
async function loadSavedOrders() {
  if (isPublicMode()) return;
  try {
    const data = await api(`/api/cart/saved?${savedModeQuery()}`);
    savedOrders = Array.isArray(data?.saved) ? data.saved : [];
  } catch {
    // Sin conexión: se deja la lista que había.
  }
  renderSavedOrders();
}
function toggleSavedList(force) {
  const list = $('savedList');
  if (!list) return;
  const show = typeof force === 'boolean' ? force : list.hidden;
  list.hidden = !show;
  $('toggleSavedBtn')?.setAttribute('aria-expanded', String(show));
  if (show) loadSavedOrders();
}
async function storeCurrentOrder(name) {
  const data = await api(`/api/cart/saved?${savedModeQuery()}`, {
    method: 'POST',
    body: { name, items: cart, notes: cartNotes }
  });
  return data.saved;
}
async function saveAndStartNew() {
  if (!cart.length) return;
  const name = window.prompt('Nombre para guardar este pedido:', defaultOrderName());
  if (name === null) return;
  const btn = $('saveNewCartBtn');
  if (btn) btn.disabled = true;
  try {
    const saved = await storeCurrentOrder(name.trim() || defaultOrderName());
    setBrasilDraftToken('');
    cart = [];
    cartNotes = '';
    saveCart();
    renderCart();
    await loadSavedOrders();
    toggleSavedList(true);
    showSavedMsg(`Guardado "${saved.name}". Ya podés armar un pedido nuevo.`);
  } catch (err) {
    showSavedMsg(err.message || 'No se pudo guardar el pedido.', false);
  } finally {
    renderSavedOrders();
  }
}
async function openSavedOrder(id) {
  try {
    // Si hay un pedido armado, se guarda solo antes de abrir el otro, así no se pierde nada.
    let autoSaved = null;
    if (cart.length) autoSaved = await storeCurrentOrder(`${defaultOrderName()} (anterior)`);
    const data = await api(`/api/cart/saved/${encodeURIComponent(id)}/open?${savedModeQuery()}`, { method: 'POST', body: {} });
    const order = data.order || {};
    setBrasilDraftToken('');
    cart = (order.items || []).filter(item => item && item.code && item.qty > 0);
    cartNotes = String(order.notes || '').slice(0, 800);
    saveCart();
    renderCart();
    await loadSavedOrders();
    showSavedMsg(autoSaved
      ? `Abriste "${order.name || 'el pedido'}". El que tenías quedó guardado como "${autoSaved.name}".`
      : `Abriste "${order.name || 'el pedido'}".`);
  } catch (err) {
    showSavedMsg(err.message || 'No se pudo abrir el pedido.', false);
    loadSavedOrders();
  }
}
async function deleteSavedOrder(id) {
  const order = savedOrders.find(o => o.id === id);
  if (!confirm(`¿Borrar "${order?.name || 'este pedido'}"? No se puede deshacer.`)) return;
  try {
    await api(`/api/cart/saved/${encodeURIComponent(id)}?${savedModeQuery()}`, { method: 'DELETE' });
  } catch (err) {
    showSavedMsg(err.message || 'No se pudo borrar.', false);
  }
  loadSavedOrders();
}

/* ---------- Guardar pedido Brasil (queda en Administración → Pedidos Brasil, sin enviarlo) ---------- */
function brasilDraftKey() {
  return `lupo-brasil-draft-v1-${currentUser?.username || 'anon'}`;
}
function brasilDraftToken() {
  try { return localStorage.getItem(brasilDraftKey()) || ''; } catch { return ''; }
}
function setBrasilDraftToken(token) {
  if (!brasilMode) return;
  try {
    if (token) localStorage.setItem(brasilDraftKey(), token);
    else localStorage.removeItem(brasilDraftKey());
  } catch {}
}
async function saveOrderBrasil() {
  if (!brasilMode || !cart.length) return;
  const btn = $('saveOrderBrasilBtn');
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/admin/orders-brasil/save', {
      method: 'POST',
      body: { items: cart, notes: cartNotes, draftToken: brasilDraftToken() }
    });
    setBrasilDraftToken(data.token || '');
    const time = new Date(data.savedAt || Date.now()).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    showSavedMsg(`${data.updated ? 'Pedido actualizado' : 'Pedido guardado'} a las ${time}.${isAdmin() ? ' Lo ves en Administración → Pedidos Brasil.' : ' Lo podés seguir armando y enviarlo cuando quieras.'}`);
  } catch (err) {
    showSavedMsg(err.message || 'No se pudo guardar el pedido.', false);
  } finally {
    if (btn) btn.disabled = !cart.length;
  }
}

function openCart() {
  renderCart();
  loadSavedOrders();
  $('cartDrawer').classList.add('open');
  $('cartDrawer').setAttribute('aria-hidden', 'false');
}
function closeCart() {
  $('cartDrawer').classList.remove('open');
  $('cartDrawer').setAttribute('aria-hidden', 'true');
}
function renderCart() {
  const total = cartTotalQty();
  const money = cartTotalMoney();
  $('cartSummary').textContent = total
    ? `${cart.length} línea${cart.length === 1 ? '' : 's'} · ${total} unidad${total === 1 ? '' : 'es'} · ${fobPricing ? formatFob(money) : `${formatArs(money)} + IVA`}`
    : 'Sin artículos';
  const missing = minOrderMissing();
  renderCartTotals(money, missing);
  $('clearCartBtn').disabled = !cart.length;
  if ($('saveNewCartBtn')) $('saveNewCartBtn').disabled = !cart.length;
  if ($('saveOrderBrasilBtn')) $('saveOrderBrasilBtn').disabled = !cart.length;
  if ($('sendWhatsappBtn')) $('sendWhatsappBtn').disabled = !cart.length || missing > 0;
  if ($('downloadExcelBtn')) $('downloadExcelBtn').disabled = !cart.length;
  if ($('cartNotes') && $('cartNotes').value !== cartNotes) $('cartNotes').value = cartNotes;
  if (!cart.length) {
    $('cartItems').innerHTML = `<div class="cart-empty"><p>Todavía no agregaste productos.</p><p>Abrí un producto, elegí talle, color y cantidad, y sumalo al pedido.</p></div>`;
    return;
  }
  $('cartItems').innerHTML = cart.map((item, index) => `
    <article class="cart-line" data-index="${index}">
      <div class="cart-line-main">
        <strong class="cart-line-code">${escapeHtml(item.code)}</strong>
        <span class="cart-line-name">${escapeHtml(item.name || '')}</span>
        <div class="cart-line-meta">
          <span>Talle: <b>${escapeHtml(item.size)}</b></span>
          <span>Color: <b>${escapeHtml(item.colorName || item.colorCode)}</b></span>
          <span>${brasilMode ? 'FOB' : 'Precio'}: <b>${linePriceHtml(item)}</b></span>
        </div>
      </div>
      <div class="cart-line-actions">
        <label class="cart-qty-label">
          Cant.
          <input type="number" min="1" step="1" value="${item.qty}" data-qty="${index}">
        </label>
        <button type="button" class="btn btn-ghost" data-remove="${index}">Quitar</button>
      </div>
    </article>
  `).join('');
}
function renderCartTotals(money, missing) {
  const box = $('cartTotals');
  if (!box || brasilMode) return;
  if (!cart.length) { box.hidden = true; return; }
  const iva = Math.round(money * IVA_RATE * 100) / 100;
  const pct = minOrderArs ? Math.min(100, Math.round((money / minOrderArs) * 100)) : 100;
  box.hidden = false;
  box.innerHTML = `
    <div class="cart-totals-row"><span>Subtotal (sin IVA)</span><b>${escapeHtml(formatArs(money))}</b></div>
    <div class="cart-totals-row"><span>IVA 21%</span><b>${escapeHtml(formatArs(iva))}</b></div>
    <div class="cart-totals-row cart-totals-total"><span>Total con IVA</span><b>${escapeHtml(formatArs(money + iva))}</b></div>
    ${minOrderArs ? `
      <div class="cart-min ${missing > 0 ? 'is-missing' : 'is-ok'}">
        <div class="cart-min-bar"><span style="width:${pct}%"></span></div>
        <p>${missing > 0
          ? `Pedido mínimo ${escapeHtml(formatArs(minOrderArs))} + IVA. <b>Te faltan ${escapeHtml(formatArs(missing))}</b> para poder enviarlo.`
          : `Llegaste al pedido mínimo de ${escapeHtml(formatArs(minOrderArs))} + IVA.`}</p>
      </div>` : ''}
    <p class="cart-iva-note">${escapeHtml(ivaNote)}</p>`;
}
function onCartItemsClick(e) {
  const removeBtn = e.target.closest('[data-remove]');
  if (!removeBtn) return;
  const index = Number(removeBtn.dataset.remove);
  if (!Number.isInteger(index)) return;
  const removed = cart[index];
  if (removed) activityLog.track('quitar', { productId: removed.productId, code: removed.code, name: removed.name, size: removed.size, color: removed.colorName || removed.colorCode, qty: removed.qty });
  cart.splice(index, 1);
  saveCart();
  renderCart();
}
function onCartItemsChange(e) {
  const input = e.target.closest('[data-qty]');
  if (!input) return;
  const index = Number(input.dataset.qty);
  if (!Number.isInteger(index) || !cart[index]) return;
  const qty = Math.max(1, parseInt(input.value, 10) || 1);
  cart[index].qty = qty;
  input.value = qty;
  saveCart();
  renderCart();
}
function clearCart() {
  if (!cart.length) return;
  if (!confirm('¿Vaciar todo el pedido?')) return;
  activityLog.track('quitar', { name: 'Vació el pedido', lines: cart.length, units: cart.reduce((sum, item) => sum + (Number(item.qty) || 0), 0) });
  cart = [];
  saveCart();
  renderCart();
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function excelBytesFromResponse(data) {
  const b64 = data?.xlsxBase64;
  if (!b64) return null;
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function downloadExcelFile(data, fallbackName) {
  const bytes = excelBytesFromResponse(data);
  if (!bytes) return;
  const filename = data.filename || fallbackName || 'pedido-lupo.xlsx';
  const blob = new Blob([bytes], { type: data.mime || XLSX_MIME });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function downloadOrderExcel() {
  if (!cart.length) {
    alert('El pedido está vacío.');
    return;
  }
  const btn = $('downloadExcelBtn');
  if (btn) btn.disabled = true;
  try {
    const endpoint = brasilMode ? '/api/admin/orders-brasil/export' : '/api/orders/export';
    const data = await api(endpoint, {
      method: 'POST',
      body: { items: cart, notes: cartNotes }
    });
    if (data.xlsxBase64) downloadExcelFile(data, brasilMode ? 'pedido-brasil.xlsx' : 'pedido-lupo.xlsx');
  } catch (err) {
    alert(err.message || 'No se pudo descargar el Excel.');
  } finally {
    if (btn) btn.disabled = !cart.length;
  }
}

async function sendOrderWhatsapp() {
  if (!cart.length) {
    alert('El pedido está vacío.');
    return;
  }
  const missing = minOrderMissing();
  if (missing > 0) {
    openCart();
    alert(`El pedido mínimo es de ${formatArs(minOrderArs)} + IVA. Te faltan ${formatArs(missing)} para poder enviarlo.`);
    return;
  }
  const btn = $('sendWhatsappBtn');
  const dockBtn = $('dockSendBtn');
  if (btn) btn.disabled = true;
  if (dockBtn) dockBtn.disabled = true;
  try {
    const endpoint = brasilMode ? '/api/admin/orders-brasil' : '/api/orders';
    const data = await api(endpoint, {
      method: 'POST',
      body: { items: cart, notes: cartNotes, ...(brasilMode ? { draftToken: brasilDraftToken() } : {}) }
    });
    // Ya enviado: si se vuelve a guardar, es un pedido nuevo.
    if (brasilMode) setBrasilDraftToken('');
    if (data.whatsappUrl) {
      window.open(data.whatsappUrl, '_blank', 'noopener');
      return;
    }
    const bytes = excelBytesFromResponse(data);
    if (bytes) {
      const file = new File([bytes], data.filename || (brasilMode ? 'pedido-brasil.xlsx' : 'pedido-lupo.xlsx'), { type: data.mime || XLSX_MIME });
      try {
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: brasilMode ? 'Pedido Brasil Lupo' : 'Pedido Lupo', text: data.message });
          return;
        }
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
      downloadExcelFile(data, brasilMode ? 'pedido-brasil.xlsx' : 'pedido-lupo.xlsx');
    }
    const text = encodeURIComponent(data.message || (brasilMode ? 'Pedido Brasil Lupo' : 'Pedido Lupo'));
    window.open(`https://wa.me/?text=${text}`, '_blank', 'noopener');
    alert('Configurá tu número de WhatsApp en Administración para que el pedido te llegue directo.');
  } catch (err) {
    alert(err.message || 'No se pudo enviar el pedido.');
  } finally {
    if (btn) btn.disabled = !cart.length || minOrderMissing() > 0;
    if (dockBtn) dockBtn.disabled = !cart.length || minOrderMissing() > 0;
  }
}

async function copyVisibleCodes() {
  const codes = unique(filtered().map(p => p.code)).join('\n');
  try {
    await navigator.clipboard.writeText(codes);
    $('copyBtn').textContent = 'Copiado';
    setTimeout(() => $('copyBtn').textContent = 'Copiar códigos visibles', 1200);
  } catch {
    alert(codes);
  }
}

init().catch(err => {
  if (err.message !== 'No autenticado') {
    console.error(err);
    alert(err.message || 'No se pudo cargar el catálogo');
  }
});
