const { escapeHtml, translateText, formatArs, formatFob, parseArs, api, logout, normalizeText, catalogLabel, setCustomLabels, badgeLabel, sizesFrom, stockKey, stockQty } = window.LupoCommon;

const $ = id => document.getElementById(id);
const PRODUCT_TAB_SCOPES = { 'products-local': 'local', 'products-brasil': 'brasil' };
let products = [];
let catalogs = [];
let labels = [];
let lists = [];
let currentListId = '';
let currentPrices = {};
let dirtyPrices = {};
let computedPrices = {};
let fromBaseList = new Set();
let currentListInfo = null;
let users = [];
let editingId = '';
let productScope = 'local';
let activeTab = 'products-local';

function productOrigin(p) {
  return p?.origin === 'local' ? 'local' : 'brasil';
}

// Catálogos propios (armados en Catálogos PDF) que se ven como pestaña en el catálogo de Argentina.
// Mismo criterio que webCustomCatalogs() del servidor: visibles, con nombre, con productos y sin
// pisar a un catálogo de siempre. Sus artículos se venden en Argentina aunque vengan de Brasil.
let ownCatalogIndex = new Map(); // productId → { nombre de catálogo: posición }
let ownCatalogNames = [];

function rebuildOwnCatalogIndex() {
  const taken = new Set(ARGENTINA_CATALOG_FALLBACK);
  ownCatalogIndex = new Map();
  ownCatalogNames = [];
  for (const c of customCatalogs) {
    if (c.showInWeb === false || !c.name || !(c.productIds || []).length) continue;
    if (taken.has(c.name)) continue;
    taken.add(c.name);
    ownCatalogNames.push(c.name);
    c.productIds.forEach((id, index) => {
      const entry = ownCatalogIndex.get(id) || {};
      if (!(c.name in entry)) entry[c.name] = index;
      ownCatalogIndex.set(id, entry);
    });
  }
}

function ownCatalogsOf(p) {
  return Object.keys(ownCatalogIndex.get(p?.id) || {});
}

function inOwnCatalog(p, name) {
  return Object.prototype.hasOwnProperty.call(ownCatalogIndex.get(p?.id) || {}, name);
}

function isOwnCatalogName(name) {
  return ownCatalogNames.includes(name);
}

/** Producto que solo se vende en Argentina por estar en un catálogo propio (no en uno de siempre). */
function onlyInOwnCatalog(p) {
  return !p.inArgentina && ownCatalogsOf(p).length > 0;
}

function matchesCatalog(p, catalog, scope = productScope) {
  if (!catalog) return true;
  if (scope === 'local' && isOwnCatalogName(catalog)) return inOwnCatalog(p, catalog);
  return catalogNameFor(p, scope) === catalog;
}

function productsInScope(scope = productScope) {
  if (scope === 'local') return products.filter(p => p.inArgentina || ownCatalogsOf(p).length > 0);
  return products.filter(p => productOrigin(p) === 'brasil');
}

function catalogNameFor(p, scope = productScope) {
  if (scope === 'local' && p.argentinaCatalog) return p.argentinaCatalog;
  if (scope === 'local' && onlyInOwnCatalog(p)) return ownCatalogsOf(p)[0];
  return p.catalog;
}

const ARGENTINA_CATALOG_FALLBACK = [
  'Boxers y Slips 2026',
  'Lencería 2026',
  'Medias 2026',
  'Lupo Pijamas Invierno',
  'Lupo Pijamas Verano'
];

function argentinaCatalogNames() {
  const local = catalogs.filter(c => c.origin === 'local').map(c => c.name);
  return local.length ? local : ARGENTINA_CATALOG_FALLBACK;
}

function argentinaCatalogOptionsHtml(selected = '', emptyLabel = 'Elegí un catálogo') {
  return `<option value="">${escapeHtml(emptyLabel)}</option>` + argentinaCatalogNames().map(name =>
    `<option value="${escapeHtml(name)}" ${selected === name ? 'selected' : ''}>${escapeHtml(catalogLabel(name))}</option>`
  ).join('');
}

function fillArgentinaCatalogPick() {
  const select = $('argentinaCatalogPick');
  if (!select) return;
  const current = select.value;
  select.innerHTML = argentinaCatalogOptionsHtml(current, 'Catálogo de Argentina…');
  if ([...select.options].some(opt => opt.value === current)) select.value = current;
}

function showFlash(text, err = false) {
  const el = $('flash');
  el.hidden = !text;
  el.textContent = text || '';
  el.classList.toggle('err', err);
  if (text) setTimeout(() => { if (el.textContent === text) el.hidden = true; }, 2800);
}

function panelIdForTab(tab) {
  if (PRODUCT_TAB_SCOPES[tab]) return 'products';
  return tab;
}

function updateProductScopeUI() {
  const local = productScope === 'local';
  const blurb = $('productScopeBlurb');
  if (blurb) {
    blurb.textContent = local
      ? 'Productos que importás y vendés a tus mayoristas. Publicar u ocultar define lo que ven tus clientes.'
      : 'Línea completa de Lupo Brasil. Elegí productos y agregalos a un catálogo de Argentina para venderlos a tus clientes. Siguen disponibles para pedidos FOB.';
  }
  document.querySelectorAll('[data-local-only]').forEach(el => { el.hidden = !local; });
  document.querySelectorAll('[data-brasil-only]').forEach(el => { el.hidden = local; });
}

function switchTab(tab) {
  activeTab = tab;
  document.body.classList.toggle('admin-brasil-scope', tab === 'products-brasil');
  const scope = PRODUCT_TAB_SCOPES[tab];
  if (scope) {
    productScope = scope;
    if ($('productCatalogFilter')) $('productCatalogFilter').value = '';
    if ($('selectAllProducts')) $('selectAllProducts').checked = false;
    updateProductScopeUI();
    fillCatalogFilters();
    renderProducts();
  }
  if (tab === 'labels') renderLabels();
  if (tab === 'activity') refreshActivity();
  if (tab === 'orders-brasil') loadOrdersBrasil();
  const panelId = panelIdForTab(tab);
  document.querySelectorAll('.admin-tabs [data-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tab));
  document.querySelectorAll('.panel').forEach(panel => panel.classList.toggle('active', panel.id === `panel-${panelId}`));
}

function catalogOptionsHtml(list, scope = productScope) {
  const own = scope === 'local' ? ownCatalogNames.filter(name => list.some(p => inOwnCatalog(p, name))) : [];
  const catalogNames = [...new Set(list.map(p => catalogNameFor(p, scope)))].filter(name => !own.includes(name)).sort((a, b) => {
    const al = LINGERIE_CATALOGS.has(a) ? 0 : 1;
    const bl = LINGERIE_CATALOGS.has(b) ? 0 : 1;
    if (al !== bl) return al - bl;
    return catalogLabel(a).localeCompare(catalogLabel(b), 'es');
  });
  const options = names => names.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(catalogLabel(c))}</option>`).join('');
  return `<option value="">Todos los catálogos</option>` + options(catalogNames) +
    (own.length ? `<optgroup label="Mis catálogos">${options(own)}</optgroup>` : '');
}

function fillCatalogFilters() {
  const productValue = $('productCatalogFilter')?.value || '';
  const priceValue = $('priceCatalogFilter')?.value || '';
  if ($('productCatalogFilter')) {
    $('productCatalogFilter').innerHTML = catalogOptionsHtml(productsInScope(), productScope);
    if ([...$('productCatalogFilter').options].some(opt => opt.value === productValue)) {
      $('productCatalogFilter').value = productValue;
    }
  }
  if ($('priceCatalogFilter')) {
    $('priceCatalogFilter').innerHTML = catalogOptionsHtml(productsInScope('local'), 'local');
    if ([...$('priceCatalogFilter').options].some(opt => opt.value === priceValue)) {
      $('priceCatalogFilter').value = priceValue;
    }
  }
}

const LINGERIE_CATALOGS = new Set(['Lencería 2026', 'Lupo Lingerie PV 2026']);

function filteredProducts() {
  const q = normalizeText($('productSearch').value);
  const catalog = $('productCatalogFilter')?.value || '';
  const fob = $('productFobFilter')?.value || '';
  return productsInScope().filter(p => {
    if (!matchesCatalog(p, catalog)) return false;
    if (fob === 'with' && !Number.isFinite(p.fobUsd)) return false;
    if (fob === 'without' && Number.isFinite(p.fobUsd)) return false;
    const shownCatalog = catalogNameFor(p);
    const blob = normalizeText([p.code, translateText(p.name), catalogLabel(shownCatalog), shownCatalog, catalogLabel(p.catalog), p.catalog, ...(productScope === 'local' ? ownCatalogsOf(p) : []), p.category, p.discontinued ? 'discontinuado' : ''].join(' '));
    return !q || blob.includes(q);
  }).sort((a, b) => {
    // En un catálogo propio, el mismo orden que el PDF y la pestaña de la web.
    if (productScope === 'local' && isOwnCatalogName(catalog)) {
      return ownCatalogIndex.get(a.id)[catalog] - ownCatalogIndex.get(b.id)[catalog];
    }
    const al = LINGERIE_CATALOGS.has(catalogNameFor(a)) ? 0 : 1;
    const bl = LINGERIE_CATALOGS.has(catalogNameFor(b)) ? 0 : 1;
    if (al !== bl) return al - bl;
    const ao = Number.isFinite(a.sortOrder) ? a.sortOrder : Number.POSITIVE_INFINITY;
    const bo = Number.isFinite(b.sortOrder) ? b.sortOrder : Number.POSITIVE_INFINITY;
    if (ao !== bo) return ao - bo;
    return String(a.code || '').localeCompare(String(b.code || ''), undefined, { numeric: true });
  });
}

function badgeOptions(selected) {
  return `<option value="">Sin etiqueta</option>` + labels.map(b =>
    `<option value="${escapeHtml(b.id)}" ${selected === b.id ? 'selected' : ''}>${escapeHtml(b.name || b.label || b.id)}</option>`
  ).join('');
}

function fillBadgeSelects() {
  const html = badgeOptions('');
  if ($('bulkBadge')) {
    const current = $('bulkBadge').value;
    $('bulkBadge').innerHTML = html;
    if (current && labels.some(l => l.id === current)) $('bulkBadge').value = current;
  }
  if ($('editorBadge')) {
    const current = $('editorBadge').value;
    $('editorBadge').innerHTML = html;
    if (current && labels.some(l => l.id === current)) $('editorBadge').value = current;
  }
}

function labelPreviewStyle(label) {
  return label?.color ? `background:${label.color}` : '';
}

function renderLabels() {
  if (!$('labelRows')) return;
  $('labelRows').innerHTML = labels.map(l => `
    <tr data-label="${escapeHtml(l.id)}">
      <td><span class="mini-tag" style="${escapeHtml(labelPreviewStyle(l))}">${escapeHtml(l.name)}</span></td>
      <td><input type="text" data-label-name value="${escapeHtml(l.name)}" maxlength="40"></td>
      <td><input type="color" data-label-color value="${escapeHtml(l.color || '#111111')}"></td>
      <td><label class="label-check"><input type="checkbox" data-label-promo ${l.promoTab ? 'checked' : ''}> Promociones</label></td>
      <td>
        <button class="btn btn-ghost" type="button" data-save-label="${escapeHtml(l.id)}">Guardar</button>
        <button class="btn btn-ghost" type="button" data-delete-label="${escapeHtml(l.id)}">Eliminar</button>
      </td>
    </tr>
  `).join('') || '<tr><td colspan="5" class="muted">Todavía no hay etiquetas.</td></tr>';
}

function adminImage(p) {
  const src = String(p.image || '/assets/sin-foto.svg');
  if (!src || src.startsWith('http') || src.includes('?')) return src;
  return `${src}?v=5`;
}

function pdfHref(p) {
  if (!p.pdf) return '';
  const base = p.pdf.startsWith('http') ? p.pdf : `/${p.pdf.replace(/^\//, '')}`;
  return p.page ? `${base}#page=${p.page}` : base;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderProducts() {
  const rows = filteredProducts();
  const scoped = productsInScope();
  const published = scoped.filter(p => p.published).length;
  const withFob = scoped.filter(p => Number.isFinite(p.fobUsd)).length;
  const local = productScope === 'local';
  $('productStats').textContent = local
    ? `${published} publicados · ${rows.length} en vista · ${scoped.length} en Argentina · ${withFob} con FOB`
    : `${rows.length} en vista · ${scoped.length} en Brasil · ${scoped.filter(p => p.inArgentina).length} también en Argentina · ${withFob} con FOB`;
  if ($('selectBrasilProducts')) $('selectBrasilProducts').checked = false;
  $('productRows').innerHTML = rows.map(p => {
    const href = pdfHref(p);
    const orderVal = Number.isFinite(p.sortOrder) ? p.sortOrder : '';
    const shownCatalog = catalogNameFor(p);
    const own = ownCatalogsOf(p);
    const ownOnly = local && onlyInOwnCatalog(p);
    const ownNote = own.length
      ? `<div class="muted" style="font-size:12px;">Mis catálogos: ${escapeHtml(own.map(catalogLabel).join(', '))}</div>`
      : '';
    const catalogNote = (local && p.origin === 'brasil'
      ? '<div class="muted" style="font-size:12px;">Desde Brasil</div>'
      : p.storeUrl ? '<div class="muted" style="font-size:12px;">Desde Tienda Nube</div>' : (!local && p.inArgentina ? '<div class="mini-tag" style="margin-top:4px;">En Argentina</div>' : '')) + ownNote;
    return `
    <tr data-product="${escapeHtml(p.id)}">
      <td class="col-brasil-only"><input type="checkbox" data-pick="${escapeHtml(p.id)}"></td>
      <td class="col-local-only">${ownOnly ? '' : `<input type="checkbox" data-id="${escapeHtml(p.id)}" ${p.published ? 'checked' : ''}>`}</td>
      <td><button class="thumb-edit" type="button" data-edit="${escapeHtml(p.id)}" title="Editar foto"><img class="thumb-mini" loading="lazy" decoding="async" src="${escapeHtml(adminImage(p))}" alt=""></button></td>
      <td class="col-local-only"><input class="sort-order-input" type="number" min="0" step="1" inputmode="numeric" data-sort="${escapeHtml(p.id)}" value="${escapeHtml(String(orderVal))}" placeholder="—" title="Menor número = aparece antes"></td>
      <td><b>${escapeHtml(p.code)}</b></td>
      <td>${escapeHtml(translateText(p.name))}${p.discontinued ? '<div class="mini-tag" style="margin-top:4px;background:#ececec;color:#555;">Discontinuado</div>' : ''}</td>
      <td>${escapeHtml(catalogLabel(shownCatalog))}${catalogNote}</td>
      <td>${escapeHtml(formatFob(p.fobUsd))}</td>
      <td>${href ? `<a class="btn btn-ghost" href="${escapeHtml(href)}" target="_blank" rel="noopener">PDF</a>` : '—'}</td>
      <td class="col-local-only">
        <select data-badge="${escapeHtml(p.id)}">${badgeOptions(p.badge)}</select>
        ${p.badge ? `<div class="mini-tag" style="${escapeHtml(labelPreviewStyle(labels.find(l => l.id === p.badge)))}">${escapeHtml(badgeLabel(p.badge, p.badgeText))}</div>` : ''}
      </td>
      <td class="col-local-only">${ownOnly
        ? '<span class="status-pill on" title="Se ve en la pestaña de su catálogo propio">Visible</span>'
        : `<span class="status-pill ${p.published ? 'on' : 'off'}">${p.published ? 'Visible' : 'Oculto'}</span>`}</td>
      <td>
        <button class="btn btn-ghost" type="button" data-edit="${escapeHtml(p.id)}">Editar</button>
        ${local && p.origin === 'brasil' && p.inArgentina ? `<button class="btn btn-ghost" type="button" data-remove-argentina="${escapeHtml(p.id)}">Quitar</button>` : ''}
        ${p.storeUrl ? `<button class="btn btn-ghost" type="button" data-delete-store="${escapeHtml(p.id)}">Eliminar</button>` : ''}
      </td>
    </tr>`;
  }).join('');
}

function catalogRowHtml(c) {
  const href = c.pdf ? `/${String(c.pdf).replace(/^\//, '')}` : '';
  return `<tr>
    <td><b>${escapeHtml(catalogLabel(c.name))}</b><div class="muted" style="font-size:12px;">${escapeHtml(c.name)}</div></td>
    <td>${c.productCount || 0}</td>
    <td>${c.fobCount || 0}</td>
    <td>${escapeHtml(formatBytes(c.size))}</td>
    <td>${c.exists && href ? `<a class="btn btn-black" href="${escapeHtml(href)}" target="_blank" rel="noopener">Abrir PDF</a>` : '<span class="muted">No encontrado</span>'}</td>
  </tr>`;
}

function renderCatalogs() {
  if (!$('catalogRowsLocal') || !$('catalogRowsBrasil')) return;
  const local = catalogs.filter(c => c.origin === 'local');
  const brasil = catalogs.filter(c => c.origin !== 'local');
  const localCount = local.reduce((n, c) => n + (c.productCount || 0), 0);
  const brasilCount = brasil.reduce((n, c) => n + (c.productCount || 0), 0);
  const withFob = brasil.reduce((n, c) => n + (c.fobCount || 0), 0);
  $('catalogStats').textContent = `${local.length} catálogos Argentina (${localCount} art.) · ${brasil.length} Brasil (${brasilCount} art., ${withFob} con FOB)`;
  $('catalogRowsLocal').innerHTML = local.map(catalogRowHtml).join('') || '<tr><td colspan="5" class="muted">No hay catálogos de Argentina.</td></tr>';
  $('catalogRowsBrasil').innerHTML = brasil.map(catalogRowHtml).join('') || '<tr><td colspan="5" class="muted">No hay catálogos de Brasil.</td></tr>';
}

function upsertProduct(updated) {
  const idx = products.findIndex(p => p.id === updated.id);
  if (idx >= 0) products[idx] = { ...products[idx], ...updated };
  if (editingId === updated.id) fillEditor(updated);
}

function fillEditor(p) {
  $('editorTitle').textContent = p.name;
  $('editorCode').textContent = p.code;
  $('editorImage').src = adminImage(p);
  $('editorName').value = p.name || '';
  if ($('editorBadge')) {
    $('editorBadge').innerHTML = badgeOptions(p.badge || '');
    $('editorBadge').value = p.badge || '';
  }
  $('editorBadgeText').value = p.badgeText || '';
  if ($('editorDiscontinued')) $('editorDiscontinued').checked = Boolean(p.discontinued);
  if ($('editorSortOrder')) $('editorSortOrder').value = Number.isFinite(p.sortOrder) ? p.sortOrder : '';
  $('restoreImageBtn').disabled = !p.hasCustomImage;
  $('restoreNameBtn').disabled = !p.hasCustomName;
  const sellable = Boolean(p.inArgentina);
  const fromBrasil = productOrigin(p) === 'brasil';
  if ($('editorArgentinaField')) $('editorArgentinaField').hidden = !fromBrasil;
  if ($('editorArgentinaCatalog')) {
    $('editorArgentinaCatalog').innerHTML = argentinaCatalogOptionsHtml(p.argentinaCatalog || '', 'Solo en Brasil');
    $('editorArgentinaCatalog').value = p.argentinaCatalog || '';
  }
  if ($('editorPublishedWrap')) $('editorPublishedWrap').hidden = !sellable;
  if ($('editorPublished')) $('editorPublished').checked = Boolean(p.published);
  if ($('editorStockField')) $('editorStockField').hidden = !sellable;
  if ($('editorShowStockWrap')) $('editorShowStockWrap').hidden = !sellable;
  if ($('editorShowStock')) $('editorShowStock').checked = p.showStock !== false;
  renderEditorColors(p);
  renderEditorSizes(p);
  renderEditorStock(p);
  loadBrasilColors(p, true);
}

const QUICK_SIZES = ['PP', 'P', 'M', 'G', 'GG', 'XG', 'XXG', 'Único'];

function isSingleSize(size) {
  return /^(u|unico|tu|talle unico)$/.test(normalizeText(String(size || '').replace(/\(.*\)/, '')).trim());
}

function editorSizesList(p) {
  return sizesFrom(p?.sizes);
}

function renderEditorSizes(p) {
  const wrap = $('editorSizes');
  if (!wrap) return;
  const sizes = editorSizesList(p);
  const codes = p.sizeCodes || {};
  const brasil = productOrigin(p) === 'brasil';
  wrap.innerHTML = sizes.map(size => {
    const code = codes[size] || '';
    const title = brasil ? (code ? `Código ${code} en el Excel de Brasil` : 'Sin código para el Excel de Brasil: ahí sale el talle escrito, para completarlo a mano') : '';
    return `<span class="size-chip${brasil && !code ? ' no-code' : ''}" title="${escapeHtml(title)}">
      <b>${escapeHtml(size)}</b>${brasil ? `<small>${code ? escapeHtml(code) : 'sin código'}</small>` : ''}
      ${sizes.length > 1 ? `<button type="button" data-remove-size="${escapeHtml(size)}" aria-label="Sacar talle ${escapeHtml(size)}">×</button>` : ''}
    </span>`;
  }).join('');
  const have = new Set(sizes.map(s => normalizeText(s)));
  if ($('quickSizes')) {
    $('quickSizes').innerHTML = QUICK_SIZES.filter(s => !have.has(normalizeText(s)))
      .map(s => `<button type="button" class="btn btn-ghost" data-add-size="${escapeHtml(s)}">+ ${escapeHtml(s)}</button>`).join('');
  }
  if ($('restoreSizesBtn')) $('restoreSizesBtn').hidden = !p.hasCustomSizes;
  if ($('editorSizesHint')) {
    const original = String(p.originalSizes || '').trim();
    $('editorSizesHint').textContent = p.hasCustomSizes
      ? `Talles cargados a mano. En el catálogo venía: ${original || 'Único'}.`
      : 'Podés sumar o sacar talles a mano. Se guardan al toque.';
  }
}

async function saveEditorSizes(sizes, message) {
  if (!editingId) return;
  try {
    const data = await api(`/api/admin/products/${encodeURIComponent(editingId)}`, { method: 'PATCH', body: { sizes } });
    upsertProduct(data.product);
    renderProducts();
    showFlash(message);
  } catch (err) { showFlash(err.message, true); }
}

function addEditorSizes(raw) {
  const p = products.find(x => x.id === editingId);
  if (!p) return;
  const added = String(raw || '').split(/[,;•·|]+/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!added.length) return showFlash('Ingresá el talle.', true);
  let current = editorSizesList(p);
  // Si figuraba como talle único y se cargan talles de verdad, el "Único" se reemplaza.
  if (current.length === 1 && isSingleSize(current[0]) && !added.some(isSingleSize)) current = [];
  const have = new Set(current.map(s => normalizeText(s)));
  const fresh = added.filter(s => !have.has(normalizeText(s)));
  if (!fresh.length) return showFlash('Ese talle ya está.', true);
  saveEditorSizes([...current, ...fresh], fresh.length > 1 ? 'Talles agregados.' : 'Talle agregado.');
}

let brasilColorsReq = 0;
async function loadBrasilColors(p, sellable) {
  const wrap = $('brasilColorsWrap');
  if (!wrap) return;
  const req = ++brasilColorsReq;
  if (!sellable) { wrap.hidden = true; wrap.innerHTML = ''; return; }
  try {
    const data = await api(`/api/admin/products/${encodeURIComponent(p.id)}/brasil-colors`);
    if (req !== brasilColorsReq || editingId !== p.id) return;
    renderBrasilColors(data.products || []);
  } catch (err) {
    if (req !== brasilColorsReq) return;
    wrap.hidden = true;
  }
}

function renderBrasilColors(groups) {
  const wrap = $('brasilColorsWrap');
  if (!groups.length) {
    // En un artículo de Brasil sin el mismo modelo en otro catálogo no hay nada para ofrecer.
    const current = products.find(x => x.id === editingId);
    if (current && productOrigin(current) === 'brasil') { wrap.hidden = true; wrap.innerHTML = ''; return; }
    wrap.hidden = false;
    wrap.innerHTML = '<h4>Colores de Brasil</h4><p class="muted" style="margin:0;font-size:12px;">No encontré este artículo en los catálogos de Brasil.</p>';
    return;
  }
  wrap.hidden = false;
  wrap.innerHTML = `<h4>Colores de Brasil</h4>
    <p class="muted" style="margin:0;font-size:12px;">Sumá un color del mismo artículo de Brasil y se muestra con su foto.</p>
    ${groups.map(g => `<div class="brasil-colors-group">
      <div class="brasil-colors-group-title">${escapeHtml(g.code)} · ${escapeHtml(g.catalog)}</div>
      <div class="brasil-colors-grid">${g.colors.map(c => {
        const hex = /^#[0-9a-f]{6}$/i.test(String(c.hex || '')) ? c.hex : '';
        const thumb = c.image
          ? `<img src="${escapeHtml(adminImage({ image: c.image }))}" alt="" loading="lazy">`
          : hex ? `<span class="editor-color-swatch" style="background:${hex}"></span>` : '<span class="editor-color-empty">Sin foto</span>';
        let action;
        if (c.linked) action = '<span class="muted">✓ Ya está</span>';
        else if (c.localCode && !c.image) action = `<span class="muted">Ya tenés ${escapeHtml(c.localName || c.localCode)}</span>`;
        else if (c.localCode) action = `<span class="muted">Ya tenés ${escapeHtml(c.localName || c.localCode)}</span><button type="button" class="btn btn-ghost" data-brasil-color="${escapeHtml(c.code)}" data-brasil-product="${escapeHtml(g.id)}" title="Le pone esta foto a tu color ${escapeHtml(c.localName || c.localCode)}. Con “Original” volvés a la de antes.">${c.localHasPhoto ? 'Cambiar por esta foto' : 'Usar esta foto'}</button>`;
        else action = `<button type="button" class="btn btn-black" data-brasil-color="${escapeHtml(c.code)}" data-brasil-product="${escapeHtml(g.id)}">Agregar</button>`;
        return `<div class="brasil-color${c.linked ? ' is-linked' : ''}">
          <div class="brasil-color-thumb">${thumb}</div>
          <strong>${escapeHtml(c.name || c.code)}</strong>
          <span class="muted">${escapeHtml(c.code)}${c.photoCount > 1 ? ` · ${c.photoCount} fotos` : ''}</span>
          ${action}
        </div>`;
      }).join('')}</div>
    </div>`).join('')}`;
}

function colorLabelAdmin(c) {
  const name = translateText(c.name || '').trim();
  if (name) return name;
  const code = String(c.code || '').trim();
  return !code || code === '-' ? 'Sin color' : code;
}

function renderEditorColors(p) {
  const wrap = $('editorColorPhotos');
  if (!wrap) return;
  const colors = p.colors || [];
  if (!colors.length) {
    wrap.innerHTML = '<p class="muted" style="margin:0;font-size:13px;">Sin colores cargados.</p>';
    return;
  }
  const availableCount = colors.filter(c => c.available !== false).length;
  const toolbar = `<div class="editor-colors-toolbar">
      <span class="muted" data-colors-count>${availableCount} de ${colors.length} colores disponibles</span>
      <button type="button" class="btn btn-ghost" data-colors-all="1">Todos</button>
      <button type="button" class="btn btn-ghost" data-colors-all="0">Ninguno</button>
    </div>
    <p class="muted editor-colors-help">Destildá los colores que no tenés: dejan de mostrarse en el catálogo. Se guarda solo.</p>`;
  wrap.innerHTML = toolbar + colors.map(c => {
    const src = c.image || '';
    const hex = /^#[0-9a-f]{6}$/i.test(String(c.hex || '')) ? c.hex : '';
    // Los recortes de la grilla del PDF de Brasil no sirven de muestra: se muestra el color real.
    const isPdfCrop = !c.hasCustomImage && /(^|\/)assets\/colors\/lupo-/.test(src);
    const img = hex && (isPdfCrop || !src)
      ? `<span class="editor-color-swatch" style="background:${hex}"></span>`
      : src ? `<img src="${escapeHtml(src)}" alt="">` : '<span class="editor-color-empty">Sin foto</span>';
    const available = c.available !== false;
    return `<article class="editor-color-card${available ? '' : ' is-unavailable'}" data-color-code="${escapeHtml(c.code)}">
      <div class="editor-color-thumb">${img}</div>
      <div class="editor-color-info">
        <label class="editor-color-available"><input type="checkbox" data-color-available="${escapeHtml(c.code)}" ${available ? 'checked' : ''}> <strong>${escapeHtml(colorLabelAdmin(c))}</strong></label>
        <span class="muted">${escapeHtml(c.code || '')}${available ? '' : ' · no disponible'}</span>
        <div class="editor-color-actions">
          <label class="btn btn-ghost editor-color-upload">Foto<input type="file" accept="image/jpeg,image/png,image/webp" data-color-file="${escapeHtml(c.code)}" hidden></label>
          ${c.added
            ? `<button type="button" class="btn btn-ghost" data-color-remove="${escapeHtml(c.code)}">Quitar</button>`
            : `<button type="button" class="btn btn-ghost" data-color-restore="${escapeHtml(c.code)}" ${c.hasCustomImage ? '' : 'disabled'}>Original</button>`}
        </div>
      </div>
    </article>`;
  }).join('');
}

function readEditorHiddenColors() {
  const wrap = $('editorColorPhotos');
  if (!wrap) return null;
  const boxes = [...wrap.querySelectorAll('input[data-color-available]')];
  if (!boxes.length) return null;
  return boxes.filter(b => !b.checked).map(b => b.dataset.colorAvailable);
}

async function saveEditorColorAvailability() {
  if (!editingId) return;
  const hiddenColors = readEditorHiddenColors();
  if (!hiddenColors) return;
  const total = document.querySelectorAll('#editorColorPhotos input[data-color-available]').length;
  if (hiddenColors.length === total) return;
  try {
    const data = await api(`/api/admin/products/${editingId}`, { method: 'PATCH', body: { hiddenColors } });
    const p = products.find(x => x.id === editingId);
    if (p && data.product) p.colors = data.product.colors;
    showFlash('Colores disponibles guardados.');
  } catch (err) { showFlash(err.message, true); }
}

function syncEditorColorsCount() {
  const wrap = $('editorColorPhotos');
  if (!wrap) return;
  const boxes = [...wrap.querySelectorAll('input[data-color-available]')];
  boxes.forEach(b => {
    const card = b.closest('.editor-color-card');
    if (card) card.classList.toggle('is-unavailable', !b.checked);
  });
  const count = wrap.querySelector('[data-colors-count]');
  if (count) count.textContent = `${boxes.filter(b => b.checked).length} de ${boxes.length} colores disponibles`;
}

/**
 * Lee lo que se pega en "Pegar una lista de códigos". Acepta una lista suelta de códigos o filas
 * copiadas de una cotización en Excel (Código · Descripción · SKU …): el SKU es talle + color
 * (ej. 1302498 → color 2498), así que de cada fila se toma también el color.
 */
function parsePastedCodes(text) {
  const codeRe = /[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/;
  const codes = [];
  const colors = new Map();
  const seen = new Set();
  const lines = String(text || '').split(/\r?\n/);
  const rowMode = lines.some(line => /\t/.test(line) && codeRe.test(line));
  const push = code => {
    if (!seen.has(code)) { seen.add(code); codes.push(code); }
  };
  if (rowMode) {
    for (const line of lines) {
      const cells = line.split('\t').map(c => c.trim());
      const codeIdx = cells.findIndex(c => new RegExp(`^${codeRe.source}$`).test(c));
      if (codeIdx < 0) continue;
      const code = cells[codeIdx].toUpperCase();
      push(code);
      const sku = cells.slice(codeIdx + 1).find(c => /^\d{7,8}$/.test(c));
      if (sku) {
        if (!colors.has(code)) colors.set(code, new Set());
        colors.get(code).add(sku.slice(-4));
      }
    }
  } else {
    (String(text || '').match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+|\d{3,}/g) || []).forEach(c => push(c.toUpperCase()));
  }
  return { codes, colors };
}

function renderEditorStock(p) {
  const wrap = $('editorStockWrap');
  if (!wrap) return;
  if (!p.inArgentina) {
    wrap.innerHTML = '';
    return;
  }
  const sizes = sizesFrom(p.sizes);
  const colors = (p.colors && p.colors.length) ? p.colors : [{ code: '-', name: 'Sin color' }];
  const stock = p.stock || {};
  const head = `<tr><th>Talle</th>${colors.map(c => `<th title="${escapeHtml(colorLabelAdmin(c))}">${escapeHtml(colorLabelAdmin(c))}</th>`).join('')}</tr>`;
  const body = sizes.map(size => {
    const cells = colors.map(c => {
      const code = String(c.code || '-');
      const key = stockKey(size, code);
      const qty = stockQty(stock, size, code);
      const value = qty == null ? '' : String(qty);
      return `<td><input type="number" min="0" step="1" inputmode="numeric" data-stock-size="${escapeHtml(size)}" data-stock-color="${escapeHtml(code)}" value="${escapeHtml(value)}" placeholder="—"></td>`;
    }).join('');
    return `<tr><td>${escapeHtml(size)}</td>${cells}</tr>`;
  }).join('');
  wrap.innerHTML = `<table class="editor-stock-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function readEditorStock() {
  const wrap = $('editorStockWrap');
  if (!wrap) return {};
  const stock = {};
  wrap.querySelectorAll('input[data-stock-size][data-stock-color]').forEach(input => {
    const raw = input.value.trim();
    if (raw === '') return;
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    stock[stockKey(input.dataset.stockSize, input.dataset.stockColor)] = Math.max(0, Math.round(n));
  });
  return stock;
}

function openEditor(id) {
  const p = products.find(x => x.id === id);
  if (!p) return;
  editingId = id;
  fillBadgeSelects();
  fillEditor(p);
  $('productEditor').hidden = false;
  $('editorFile').value = '';
}

function closeEditor() {
  editingId = '';
  $('productEditor').hidden = true;
  $('editorFile').value = '';
}

async function setVisibility(ids, published) {
  if (!ids.length) return showFlash('No hay productos para actualizar.', true);
  await api('/api/admin/products/visibility', { method: 'PATCH', body: { ids, published } });
  const set = new Set(ids);
  products.forEach(p => { if (set.has(p.id)) p.published = published; });
  renderProducts();
  showFlash(published ? 'Productos publicados.' : 'Productos ocultados.');
}

function pickedBrasilIds() {
  return [...document.querySelectorAll('#productRows input[data-pick]:checked')].map(el => el.dataset.pick);
}

async function applyArgentinaCatalog(ids, catalog) {
  if (!ids.length) {
    showFlash('Seleccioná al menos un producto.', true);
    return null;
  }
  const data = await api('/api/admin/products/argentina', { method: 'PATCH', body: { ids, catalog } });
  const byId = new Map((data.products || []).map(p => [p.id, p]));
  products = products.map(p => byId.has(p.id) ? { ...p, ...byId.get(p.id) } : p);
  fillCatalogFilters();
  renderProducts();
  renderCatalogs();
  if (editingId && byId.has(editingId)) fillEditor(products.find(p => p.id === editingId));
  return data;
}

function fillListSelects() {
  const options = lists.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)} (${l.pricedCount} precios${l.fobActive ? ', desde FOB' : ''})</option>`).join('');
  $('listSelect').innerHTML = options;
  $('userList').innerHTML = lists.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}</option>`).join('');
  if ($('userBrasilList')) $('userBrasilList').innerHTML = brasilListOptions($('userBrasilList').value);
  if (currentListId) $('listSelect').value = currentListId;
  fillImportTarget();
  document.querySelectorAll('[data-user-list]').forEach(sel => {
    const current = sel.dataset.current;
    sel.innerHTML = lists.map(l => `<option value="${escapeHtml(l.id)}" ${l.id === current ? 'selected' : ''}>${escapeHtml(l.name)}</option>`).join('');
  });
}

function filteredPriceProducts() {
  const q = normalizeText($('priceSearch').value);
  const catalog = $('priceCatalogFilter')?.value || '';
  return productsInScope('local').filter(p => {
    const shownCatalog = catalogNameFor(p, 'local');
    if (!matchesCatalog(p, catalog, 'local')) return false;
    const blob = normalizeText([p.code, translateText(p.name), catalogLabel(shownCatalog), shownCatalog, p.catalog, ...ownCatalogsOf(p)].join(' '));
    return !q || blob.includes(q);
  });
}

function priceValue(productId) {
  if (Object.prototype.hasOwnProperty.call(dirtyPrices, productId)) return dirtyPrices[productId];
  return currentPrices[productId];
}

function renderPrices() {
  const rows = filteredPriceProducts();
  const priced = Object.values({ ...currentPrices, ...dirtyPrices }).filter(v => Number.isFinite(v)).length;
  const dirtyCount = Object.keys(dirtyPrices).length;
  $('listStats').textContent = `${priced} con precio · ${dirtyCount} cambios sin guardar`;
  $('priceRows').innerHTML = rows.map(p => {
    const value = priceValue(p.id);
    const display = Number.isFinite(value) ? String(value) : '';
    const computed = computedPrices[p.id];
    const placeholder = Number.isFinite(computed) ? `${formatArs(computed)} (${fromBaseList.has(p.id) ? 'base' : 'FOB'})` : 'Consultar';
    return `<tr>
      <td><b>${escapeHtml(p.code)}</b></td>
      <td>${escapeHtml(translateText(p.name))}</td>
      <td>${escapeHtml(formatFob(p.fobUsd))}</td>
      <td><input type="text" inputmode="decimal" data-price="${escapeHtml(p.id)}" value="${escapeHtml(display)}" placeholder="${escapeHtml(placeholder)}"></td>
    </tr>`;
  }).join('');
}

async function loadList(id) {
  currentListId = id;
  dirtyPrices = {};
  const data = await api(`/api/admin/lists/${id}`);
  applyListData(data.list);
}

function applyListData(list) {
  currentPrices = list.prices || {};
  computedPrices = list.computedPrices || {};
  fromBaseList = new Set(list.fromBaseList || []);
  currentListInfo = list;
  $('listRename').value = list.name;
  $('listSelect').value = list.id;
  fillFobForm(list);
  renderPrices();
}

/** Formulario "Precios desde el FOB" de la lista elegida. */
function fillFobForm(list) {
  const fob = list.fob;
  $('fobEnabled').checked = Boolean(fob);
  $('fobRate').value = fob?.exchangeRate ? String(fob.exchangeRate).replace('.', ',') : '';
  $('fobCoef').value = String(fob?.coefficient ?? 2).replace('.', ',');
  const rounding = String(fob?.rounding ?? 100);
  if (![...$('fobRounding').options].some(o => o.value === rounding)) {
    $('fobRounding').insertAdjacentHTML('beforeend', `<option value="${escapeHtml(rounding)}">A $${escapeHtml(rounding)}</option>`);
  }
  $('fobRounding').value = rounding;
  $('fobBaseList').innerHTML = '<option value="">Ninguna (todo desde el FOB)</option>' + lists
    .filter(l => l.id !== list.id)
    .map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}</option>`).join('');
  $('fobBaseList').value = fob?.baseListId || '';
  $('fobIncludeBrasil').checked = fob ? fob.includeBrasil !== false : true;
  $('fobBadge').textContent = list.fobActive ? `· activo (${list.pricedCount} artículos con precio)` : '';
  if (list.fobActive) $('fobBox').open = true;
  updateFobPreview();
}

/** Como parseArs, pero "1.450" (miles con punto) se lee como 1450. */
function parseFobNumber(raw) {
  const text = String(raw ?? '').trim().replace(/\$/g, '').replace(/\s/g, '');
  return parseArs(/^\d{1,3}(\.\d{3})+$/.test(text) ? text.replace(/\./g, '') : text);
}

function fobFormValues() {
  return {
    enabled: $('fobEnabled').checked,
    exchangeRate: parseFobNumber($('fobRate').value),
    coefficient: parseFobNumber($('fobCoef').value),
    rounding: Number($('fobRounding').value) || 0,
    baseListId: $('fobBaseList').value,
    includeBrasil: $('fobIncludeBrasil').checked
  };
}

function updateFobPreview() {
  const v = fobFormValues();
  const disabled = !v.enabled;
  ['fobRate', 'fobCoef', 'fobRounding', 'fobBaseList', 'fobIncludeBrasil'].forEach(id => { $(id).disabled = disabled; });
  if (disabled) {
    $('fobPreview').textContent = 'Desactivado: la lista usa solo los precios cargados.';
    return;
  }
  if (!Number.isFinite(v.exchangeRate) || v.exchangeRate <= 0) {
    $('fobPreview').textContent = 'Poné la cotización para ver un ejemplo.';
    return;
  }
  const coef = Number.isFinite(v.coefficient) && v.coefficient > 0 ? v.coefficient : 1;
  let price = 10 * v.exchangeRate * coef;
  if (v.rounding > 0) price = Math.max(v.rounding, Math.round(price / v.rounding) * v.rounding);
  $('fobPreview').textContent = `Ejemplo: un artículo de FOB USD 10 queda en ${formatArs(price)} (antes del descuento de cada cliente).`;
}

function brasilListOptions(selected) {
  return '<option value="">Lista para Brasil…</option>' + lists.map(l =>
    `<option value="${escapeHtml(l.id)}" ${l.id === selected ? 'selected' : ''}>${escapeHtml(l.name)}${l.fobActive ? ' (FOB)' : ''}</option>`).join('');
}

function renderUsers() {
  $('userRows').innerHTML = users.map(u => `
    <tr data-user="${escapeHtml(u.id)}">
      <td><b>${escapeHtml(u.username)}</b></td>
      <td><input type="text" data-name value="${escapeHtml(u.name || '')}"></td>
      <td>
        <select data-role>
          <option value="cliente" ${u.role === 'cliente' ? 'selected' : ''}>Cliente</option>
          <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Administrador</option>
        </select>
      </td>
      <td>
        <select data-user-list data-current="${escapeHtml(u.priceListId || '')}">
          ${lists.map(l => `<option value="${escapeHtml(l.id)}" ${l.id === u.priceListId ? 'selected' : ''}>${escapeHtml(l.name)}</option>`).join('')}
        </select>
      </td>
      <td><input type="number" min="0" max="100" step="0.01" data-discount value="${Number(u.discountPercent) || 0}" style="width:72px"></td>
      <td>${u.role === 'admin'
        ? '<span class="muted" title="Los administradores siempre ven el stock">Siempre</span>'
        : `<input type="checkbox" data-show-stock ${u.showStock ? 'checked' : ''} aria-label="Puede ver stock">`}</td>
      <td>${u.role === 'admin'
        ? '<span class="muted" title="Los administradores siempre pueden pedir a Brasil">Siempre</span>'
        : `<label class="brasil-access"><input type="checkbox" data-brasil-access ${u.brasilAccess ? 'checked' : ''} aria-label="Puede pedir a Brasil"> Sí</label>
          <select data-brasil-list aria-label="Lista de precios para Brasil">${brasilListOptions(u.brasilPriceListId)}</select>`}</td>
      <td><input type="password" data-pass placeholder="Opcional"></td>
      <td>
        <button class="btn btn-ghost" data-save-user type="button">Guardar</button>
        <button class="btn btn-ghost" data-delete-user type="button">Eliminar</button>
      </td>
    </tr>
  `).join('');
}

/* ---------- Actividad de clientes ---------- */

const activity = { users: [], events: [], userId: '', loading: false, hasMore: false };
const ACTIVITY_LABELS = {
  alta: ['🆕', 'Se dio de alta desde el formulario'],
  login: ['🔑', 'Entró con usuario y contraseña'],
  acceso: ['🔗', 'Entró con el link directo'],
  visita: ['👀', 'Abrió el catálogo'],
  catalogo: ['📂', 'Miró'],
  busqueda: ['🔎', 'Buscó'],
  producto: ['👕', 'Vio'],
  carrito: ['➕', 'Agregó al pedido'],
  quitar: ['➖', 'Sacó del pedido'],
  favorito: ['❤️', 'Guardó en favoritos'],
  pdf: ['📄', 'Descargó el PDF'],
  excel: ['📊', 'Descargó el Excel del pedido'],
  pedido: ['✅', 'Envió el pedido']
};
const AR_TZ = 'America/Argentina/Buenos_Aires';

function activityDayLabel(iso) {
  const fmt = d => new Intl.DateTimeFormat('es-AR', { timeZone: AR_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const day = fmt(new Date(iso));
  if (day === fmt(new Date())) return 'Hoy';
  if (day === fmt(new Date(Date.now() - 864e5))) return 'Ayer';
  return new Intl.DateTimeFormat('es-AR', { timeZone: AR_TZ, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(iso));
}
function activityTime(iso) {
  return new Intl.DateTimeFormat('es-AR', { timeZone: AR_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
}
function activityAgo(iso) {
  if (!iso) return '';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 2) return 'recién';
  if (mins < 60) return `hace ${mins} min`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `hace ${days} día${days === 1 ? '' : 's'}`;
  return new Intl.DateTimeFormat('es-AR', { timeZone: AR_TZ, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
}
function activityUserLabel(u) {
  return u ? (u.name || u.username) : '';
}
function activityDescription(e) {
  const d = e.detail || {};
  const [, label] = ACTIVITY_LABELS[e.type] || ['•', e.type];
  const meta = [];
  let what = '';
  if (e.type === 'producto' || e.type === 'carrito' || e.type === 'quitar' || e.type === 'favorito') {
    what = [d.code, d.name].filter(Boolean).join(' · ');
    if (d.size) meta.push(`talle ${d.size}`);
    if (d.color) meta.push(d.color);
    if (d.qty) meta.push(`${d.qty} u.`);
    if (e.type === 'quitar' && d.lines) meta.push(`${d.lines} línea${d.lines === 1 ? '' : 's'} · ${d.units || 0} u.`);
    if (e.type === 'producto' && d.catalog) meta.push(d.catalog);
  } else if (e.type === 'catalogo' || e.type === 'pdf') {
    what = d.catalog || '';
  } else if (e.type === 'busqueda') {
    what = d.query ? `“${d.query}”` : '';
    if (Number.isFinite(d.results)) meta.push(`${d.results} resultado${d.results === 1 ? '' : 's'}`);
  } else if (e.type === 'pedido' || e.type === 'excel') {
    if (d.lines) meta.push(`${d.lines} línea${d.lines === 1 ? '' : 's'}`);
    if (d.units) meta.push(`${d.units} u.`);
    if (d.total) meta.push(`${formatArs(d.total)} + IVA`);
  } else if (e.type === 'alta' && d.source) {
    meta.push(d.source);
  }
  if (e.device) meta.push(e.device);
  return `${escapeHtml(label)}${what ? ` <b>${escapeHtml(what)}</b>` : ''}${meta.length ? `<span class="meta">${escapeHtml(meta.join(' · '))}</span>` : ''}`;
}

function filteredActivityUsers() {
  const q = normalizeText($('activitySearch')?.value || '');
  const onlyActive = $('activityOnlyActive')?.checked;
  return activity.users
    .filter(u => !onlyActive || u.stats.dias > 0)
    .filter(u => !q || normalizeText([u.name, u.username, u.local, u.provincia, u.phone].join(' ')).includes(q))
    .sort((a, b) => (Date.parse(b.stats.lastAt || 0) || 0) - (Date.parse(a.stats.lastAt || 0) || 0) ||
      String(a.name || a.username).localeCompare(String(b.name || b.username), 'es'));
}

function renderActivityUsers() {
  const rows = filteredActivityUsers();
  const num = n => `<td class="num${n ? '' : ' zero'}">${n || 0}</td>`;
  $('activityUserRows').innerHTML = rows.map(u => {
    const s = u.stats || {};
    const sub = [u.username, u.local, u.provincia].filter(Boolean).join(' · ');
    return `<tr data-activity-user="${escapeHtml(u.id)}" class="${u.id === activity.userId ? 'selected' : ''}">
      <td><b>${escapeHtml(activityUserLabel(u))}</b><span class="sub">${escapeHtml(sub)}</span></td>
      <td>${s.lastAt ? `<span title="${escapeHtml(new Date(s.lastAt).toLocaleString('es-AR', { timeZone: AR_TZ, hourCycle: 'h23' }))}">${escapeHtml(activityAgo(s.lastAt))}</span>` : '<span class="muted">Nunca</span>'}</td>
      ${num(s.dias)}${num(s.visitas)}${num(s.productos)}${num(s.carrito)}${num(s.pdfs)}${num(s.pedidos)}
    </tr>`;
  }).join('') || '<tr><td colspan="8" class="muted">No hay clientes para mostrar.</td></tr>';
  const active = activity.users.filter(u => u.stats.dias > 0).length;
  $('activityStats').textContent = `${active} de ${activity.users.length} clientes entraron en este período`;
}

function renderActivityFeed() {
  const user = activity.users.find(u => u.id === activity.userId);
  $('activityFeedTitle').textContent = user ? `Actividad de ${activityUserLabel(user)}` : 'Últimos movimientos de todos los clientes';
  $('activityShowAll').hidden = !user;
  const info = [];
  if (user) {
    if (user.local) info.push(user.local);
    if (user.provincia) info.push(user.provincia);
    if (user.priceListName) info.push(`Lista: ${user.priceListName}`);
    if (user.createdAt) info.push(`Cliente desde ${new Date(user.createdAt).toLocaleDateString('es-AR', { timeZone: AR_TZ })}`);
    if (user.phone) info.push(`WhatsApp ${user.phone}`);
  }
  $('activityFeedInfo').textContent = info.join(' · ');
  $('activityFeedInfo').hidden = !info.length;
  const byId = new Map(activity.users.map(u => [u.id, u]));
  let lastDay = '';
  const html = [];
  for (const e of activity.events) {
    const day = activityDayLabel(e.at);
    if (day !== lastDay) {
      html.push(`<li class="day">${escapeHtml(day)}</li>`);
      lastDay = day;
    }
    const u = byId.get(e.userId);
    const who = user ? '' : `<span class="who"><button type="button" data-activity-user="${escapeHtml(e.userId)}">${escapeHtml(activityUserLabel(u) || e.userName || e.username || 'Usuario borrado')}</button></span>`;
    const [icon] = ACTIVITY_LABELS[e.type] || ['•'];
    html.push(`<li class="ev${e.type === 'pedido' ? ' strong' : ''}"><time>${escapeHtml(activityTime(e.at))}</time><span class="ico" aria-hidden="true">${icon}</span><span>${who}${activityDescription(e)}</span></li>`);
  }
  $('activityFeed').innerHTML = html.join('') || `<li class="empty">${user ? 'Este cliente todavía no tiene actividad registrada.' : 'Todavía no hay actividad registrada.'}</li>`;
  $('activityMore').hidden = !activity.hasMore;
}

async function loadActivity({ more = false } = {}) {
  if (activity.loading) return;
  activity.loading = true;
  try {
    const params = new URLSearchParams({ days: $('activityDays').value || '30', limit: '150' });
    if (activity.userId) params.set('user', activity.userId);
    const last = activity.events[activity.events.length - 1];
    if (more && last) params.set('before', String(last.id));
    const data = await api(`/api/admin/activity?${params}`);
    activity.users = data.users || [];
    activity.events = more ? activity.events.concat(data.events || []) : (data.events || []);
    activity.hasMore = (data.events || []).length >= 150;
    renderActivityUsers();
    renderActivityFeed();
  } catch (err) {
    showFlash(err.message || 'No se pudo cargar la actividad.', true);
  } finally {
    activity.loading = false;
  }
}

function refreshActivity() {
  return loadActivity();
}

function selectActivityUser(id) {
  activity.userId = id || '';
  activity.events = [];
  loadActivity().then(() => {
    if (id) $('activityFeedTitle')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function bindActivity() {
  $('activitySearch')?.addEventListener('input', renderActivityUsers);
  $('activityOnlyActive')?.addEventListener('change', renderActivityUsers);
  $('activityDays')?.addEventListener('change', () => loadActivity());
  $('activityRefresh')?.addEventListener('click', () => loadActivity());
  $('activityMore')?.addEventListener('click', () => loadActivity({ more: true }));
  $('activityShowAll')?.addEventListener('click', () => selectActivityUser(''));
  $('activityUserRows')?.addEventListener('click', e => {
    const row = e.target.closest('[data-activity-user]');
    if (row) selectActivityUser(row.dataset.activityUser === activity.userId ? '' : row.dataset.activityUser);
  });
  $('activityFeed')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-activity-user]');
    if (btn) selectActivityUser(btn.dataset.activityUser);
  });
}

/* ---------- Importar lista de precios ---------- */

function fillImportTarget() {
  const sel = $('importTarget');
  if (!sel) return;
  const current = sel.value;
  sel.innerHTML = '<option value="">Lista nueva…</option>' +
    lists.map(l => `<option value="${escapeHtml(l.id)}">Reemplazar precios en: ${escapeHtml(l.name)}</option>`).join('');
  if ([...sel.options].some(o => o.value === current)) sel.value = current;
  $('importNameField').hidden = Boolean(sel.value);
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(new Error('No se pudo leer el archivo.'));
    reader.readAsDataURL(file);
  });
}

async function importRequestBody(dryRun) {
  const file = $('importFile').files[0];
  const text = $('importText').value;
  if (!file && !text.trim()) throw new Error('Elegí un archivo o pegá la lista.');
  const listId = $('importTarget').value;
  const name = $('importName').value.trim();
  if (!listId && !name) throw new Error('Poné el nombre de la lista nueva.');
  const body = { dryRun, listId, name, replaceAll: $('importReplaceAll').checked };
  if (file) {
    if (file.size > 5 * 1024 * 1024) throw new Error('El archivo no puede superar 5 MB.');
    body.fileBase64 = await readFileAsBase64(file);
    body.filename = file.name;
  } else {
    body.text = text;
  }
  return body;
}

function renderImportSummary(sum, done) {
  const target = $('importTarget').value;
  const listName = target ? (lists.find(l => l.id === target)?.name || '') : $('importName').value.trim();
  const title = done
    ? `Listo: se guardaron los precios en “${escapeHtml(listName)}”.`
    : `Se encontraron ${sum.pricedProducts} productos del catálogo con precio.`;
  const lines = [
    `${sum.rows} filas con precio en el archivo, ${sum.matchedRows} coinciden con artículos del catálogo.`,
    target ? `${sum.changed} precios ${done ? 'cambiaron' : 'van a cambiar'}.` : '',
    sum.removed ? `${sum.removed} precios de artículos que no vienen en el archivo ${done ? 'se borraron' : 'se van a borrar'}.` : ''
  ].filter(Boolean);
  const sample = (sum.sample || []).length ? `<details ${done ? '' : 'open'}><summary>Ejemplos</summary><table>
    <tr><th>Código</th><th>Producto</th>${target ? '<th>Antes</th>' : ''}<th>Precio</th></tr>
    ${sum.sample.map(r => `<tr><td>${escapeHtml(r.code)}</td><td>${escapeHtml(translateText(r.name))}</td>${target ? `<td>${escapeHtml(formatArs(r.before))}</td>` : ''}<td><b>${escapeHtml(formatArs(r.price))}</b></td></tr>`).join('')}
  </table></details>` : '';
  const unmatched = sum.unmatchedCount ? `<details><summary>${sum.unmatchedCount} filas del archivo no están en el catálogo de Argentina</summary><ul>
    ${sum.unmatched.map(r => `<li>${escapeHtml(r.code)} ${escapeHtml(r.name || '')} · ${escapeHtml(formatArs(r.price))}</li>`).join('')}
  </ul></details>` : '';
  const missing = sum.missingCount ? `<details><summary>${sum.missingCount} artículos del catálogo no vienen en el archivo${!target ? ' (quedan sin precio)' : ($('importReplaceAll').checked ? ' (se les borra el precio)' : ' (conservan el precio que tenían)')}</summary><ul>
    ${sum.missing.map(r => `<li>${escapeHtml(r.code)} ${escapeHtml(translateText(r.name || ''))}</li>`).join('')}
  </ul></details>` : '';
  const box = $('importResult');
  box.hidden = false;
  box.innerHTML = `<h4>${title}</h4>${lines.map(l => `<div>${l}</div>`).join('')}${sample}${unmatched}${missing}`;
}

function resetImportPreview() {
  $('importApplyBtn').hidden = true;
  $('importResult').hidden = true;
}

async function refreshLists() {
  lists = (await api('/api/admin/lists')).lists;
  if (!currentListId && lists[0]) currentListId = lists[0].id;
  if (currentListId && !lists.some(l => l.id === currentListId) && lists[0]) currentListId = lists[0].id;
  fillListSelects();
}

async function refreshUsers() {
  users = (await api('/api/admin/users')).users;
  renderUsers();
}

async function refreshLabels() {
  const data = await api('/api/admin/labels');
  labels = data.labels || [];
  setCustomLabels(labels.map(l => ({ id: l.id, name: l.name, color: l.color, promoTab: l.promoTab })));
  fillBadgeSelects();
  renderLabels();
}

async function loadLupohubStatus() {
  const box = $('lupohubStatus');
  if (!box) return;
  try {
    const s = await api('/api/admin/lupohub-stock');
    if (!s.enabled) return;
    box.hidden = false;
    $('lupohubSummary').textContent = s.error && !s.rows
      ? `Stock de LupoHub: no se pudo conectar (${s.error})`
      : `Stock de LupoHub: ${s.matched} de ${s.total} productos encontrados`;
    $('lupohubUnmatched').innerHTML = (s.unmatched || [])
      .map(p => `<li>${escapeHtml(p.code)} · ${escapeHtml(p.name)}</li>`).join('');
  } catch {}
}

// ---- Catálogos propios: elegir productos y generar el PDF ----
let customCatalogs = [];
let builderId = '';
let builderIds = [];

function formatShortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short', year: 'numeric' });
}

function customCatalogPdfHref(c, download = false) {
  return `/api/admin/custom-catalogs/${encodeURIComponent(c.id)}/pdf${download ? '?download=1' : ''}`;
}

function renderCustomCatalogs() {
  const body = $('customCatalogRows');
  if (!body) return;
  if (!customCatalogs.length) {
    body.innerHTML = '<tr><td colspan="6" class="muted">Todavía no armaste ningún catálogo. Tocá “Nuevo catálogo” para empezar.</td></tr>';
    return;
  }
  body.innerHTML = customCatalogs.map(c => `
    <tr data-custom-catalog="${escapeHtml(c.id)}">
      <td><b>${escapeHtml(c.name)}</b>${c.subtitle ? `<div class="muted" style="font-size:12px;">${escapeHtml(c.subtitle)}</div>` : ''}</td>
      <td>${c.productCount || 0}</td>
      <td>${c.priceListName ? escapeHtml(c.priceListName) : '<span class="muted">Sin precios</span>'}</td>
      <td>${c.showInWeb ? 'Sí, como pestaña' : '<span class="muted">No</span>'}</td>
      <td>${escapeHtml(formatShortDate(c.updatedAt))}</td>
      <td>
        <div class="custom-catalogs-actions">
          <button class="btn btn-ghost" type="button" data-edit-custom="${escapeHtml(c.id)}">Editar productos</button>
          ${c.productCount ? `<a class="btn btn-black" href="${escapeHtml(customCatalogPdfHref(c))}" target="_blank" rel="noopener">Ver PDF</a>
          <a class="btn btn-ghost" href="${escapeHtml(customCatalogPdfHref(c, true))}">Descargar</a>` : '<span class="muted" style="align-self:center;">Sin productos</span>'}
          <button class="btn btn-ghost btn-danger" type="button" data-delete-custom="${escapeHtml(c.id)}">Eliminar</button>
        </div>
      </td>
    </tr>`).join('');
}

async function refreshCustomCatalogs() {
  customCatalogs = (await api('/api/admin/custom-catalogs')).catalogs || [];
  renderCustomCatalogs();
  // Los catálogos propios también se venden en Argentina: sumarlos a la pestaña Argentina y a precios.
  rebuildOwnCatalogIndex();
  fillCatalogFilters();
  renderProducts();
  renderPrices();
}

function builderCatalogName(p) {
  return p.inArgentina && p.argentinaCatalog ? p.argentinaCatalog : p.catalog;
}

function builderPool() {
  const scope = $('builderScope').value;
  if (scope === 'local') return products.filter(p => p.inArgentina);
  if (scope === 'brasil') return products.filter(p => productOrigin(p) === 'brasil');
  return products;
}

function fillBuilderCatalogFilter() {
  const select = $('builderCatalogFilter');
  const current = select.value;
  const names = [...new Set(builderPool().map(builderCatalogName))]
    .sort((a, b) => catalogLabel(a).localeCompare(catalogLabel(b), 'es'));
  select.innerHTML = '<option value="">Todos los catálogos</option>' + names.map(n =>
    `<option value="${escapeHtml(n)}">${escapeHtml(catalogLabel(n))}</option>`).join('');
  if (names.includes(current)) select.value = current;
}

function builderFiltered() {
  const q = normalizeText($('builderSearch').value);
  const catalog = $('builderCatalogFilter').value;
  return builderPool().filter(p => {
    if (catalog && builderCatalogName(p) !== catalog) return false;
    if (!q) return true;
    const blob = normalizeText([p.code, p.name, translateText(p.name), catalogLabel(builderCatalogName(p)), p.category].join(' '));
    return blob.includes(q);
  }).sort((a, b) => String(a.code || '').localeCompare(String(b.code || ''), undefined, { numeric: true }));
}

function renderBuilderResults() {
  const rows = builderFiltered();
  const picked = new Set(builderIds);
  $('builderResultCount').textContent = `${rows.length} ${rows.length === 1 ? 'producto' : 'productos'}`;
  $('builderResults').innerHTML = rows.map(p => `
    <button type="button" class="builder-card ${picked.has(p.id) ? 'on' : ''}" data-builder-toggle="${escapeHtml(p.id)}" aria-pressed="${picked.has(p.id)}">
      <img loading="lazy" decoding="async" src="${escapeHtml(adminImage(p))}" alt="">
      <span class="builder-card-check">✓</span>
      <span class="builder-card-text"><b>${escapeHtml(p.code)}</b><span>${escapeHtml(translateText(p.name))}</span></span>
    </button>`).join('') || '<div class="builder-empty">No hay productos con ese filtro.</div>';
}

function renderBuilderSelected() {
  const byId = new Map(products.map(p => [p.id, p]));
  const items = builderIds.map(id => byId.get(id)).filter(Boolean);
  $('builderCount').textContent = `${items.length} ${items.length === 1 ? 'producto elegido' : 'productos elegidos'}`;
  $('builderSelected').innerHTML = items.map((p, i) => `
    <li data-selected="${escapeHtml(p.id)}">
      <span class="num">${i + 1}</span>
      <img loading="lazy" decoding="async" src="${escapeHtml(adminImage(p))}" alt="">
      <span class="txt"><b>${escapeHtml(p.code)}</b><span>${escapeHtml(translateText(p.name))}</span></span>
      <span class="ops">
        <button type="button" data-move="-1" title="Subir" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button type="button" data-move="1" title="Bajar" ${i === items.length - 1 ? 'disabled' : ''}>↓</button>
        <button type="button" data-unpick title="Sacar">✕</button>
      </span>
    </li>`).join('') || '<li class="builder-empty" style="display:block;">Tocá los productos de la izquierda para sumarlos.</li>';
}

function renderBuilder() {
  renderBuilderResults();
  renderBuilderSelected();
}

function openBuilder(catalog) {
  builderId = catalog?.id || '';
  builderIds = [...(catalog?.productIds || [])];
  $('builderTitle').textContent = catalog ? 'Editar catálogo' : 'Nuevo catálogo';
  $('builderName').value = catalog?.name || '';
  $('builderSubtitle').value = catalog?.subtitle || '';
  $('builderPriceList').innerHTML = '<option value="">Sin precios</option>' + lists.map(l =>
    `<option value="${escapeHtml(l.id)}">Lista ${escapeHtml(l.name)}</option>`).join('');
  $('builderPriceList').value = catalog?.priceListId || '';
  $('builderShowInWeb').checked = catalog ? catalog.showInWeb !== false : true;
  $('builderSearch').value = '';
  $('builderScope').value = 'local';
  $('builderCatalogFilter').value = '';
  $('deleteBuilderCatalog').hidden = !builderId;
  fillBuilderCatalogFilter();
  renderBuilder();
  $('catalogBuilder').hidden = false;
  document.body.style.overflow = 'hidden';
  if (!catalog) setTimeout(() => $('builderName').focus(), 30);
}

function closeBuilder() {
  $('catalogBuilder').hidden = true;
  document.body.style.overflow = '';
}

async function saveBuilder() {
  const name = $('builderName').value.trim();
  if (!name) {
    $('builderName').focus();
    throw new Error('Poné un nombre para el catálogo.');
  }
  const body = {
    name,
    subtitle: $('builderSubtitle').value.trim(),
    priceListId: $('builderPriceList').value,
    showInWeb: $('builderShowInWeb').checked,
    productIds: builderIds
  };
  const res = builderId
    ? await api(`/api/admin/custom-catalogs/${encodeURIComponent(builderId)}`, { method: 'PATCH', body })
    : await api('/api/admin/custom-catalogs', { method: 'POST', body });
  builderId = res.catalog.id;
  $('builderTitle').textContent = 'Editar catálogo';
  $('deleteBuilderCatalog').hidden = false;
  await refreshCustomCatalogs();
  return res.catalog;
}

function bindCatalogBuilder() {
  $('newCustomCatalogBtn')?.addEventListener('click', () => openBuilder(null));
  $('customCatalogRows')?.addEventListener('click', async e => {
    const del = e.target.closest('[data-delete-custom]');
    if (del) {
      const catalog = customCatalogs.find(c => c.id === del.dataset.deleteCustom);
      if (!catalog) return;
      if (!window.confirm(`¿Eliminar el catálogo "${catalog.name}"? Deja de verse en la web y no se puede deshacer. Los productos no se tocan.`)) return;
      del.disabled = true;
      try {
        await api(`/api/admin/custom-catalogs/${encodeURIComponent(catalog.id)}`, { method: 'DELETE' });
        await refreshCustomCatalogs();
        showFlash(`Catálogo "${catalog.name}" eliminado.`);
      } catch (err) {
        del.disabled = false;
        showFlash(err.message, true);
      }
      return;
    }
    const btn = e.target.closest('[data-edit-custom]');
    if (!btn) return;
    const catalog = customCatalogs.find(c => c.id === btn.dataset.editCustom);
    if (catalog) openBuilder(catalog);
  });
  $('closeBuilder').addEventListener('click', closeBuilder);
  $('catalogBuilder').addEventListener('click', e => {
    if (e.target.closest('[data-close-builder]')) closeBuilder();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('catalogBuilder').hidden) closeBuilder();
  });
  $('builderSearch').addEventListener('input', renderBuilderResults);
  $('builderScope').addEventListener('change', () => {
    $('builderCatalogFilter').value = '';
    fillBuilderCatalogFilter();
    renderBuilderResults();
  });
  $('builderCatalogFilter').addEventListener('change', renderBuilderResults);
  $('builderResults').addEventListener('click', e => {
    const card = e.target.closest('[data-builder-toggle]');
    if (!card) return;
    const id = card.dataset.builderToggle;
    if (builderIds.includes(id)) builderIds = builderIds.filter(x => x !== id);
    else builderIds.push(id);
    const on = builderIds.includes(id);
    card.classList.toggle('on', on);
    card.setAttribute('aria-pressed', String(on));
    renderBuilderSelected();
  });
  $('builderAddCodes').addEventListener('click', async () => {
    const parsed = parsePastedCodes($('builderCodes').value);
    if (!parsed.codes.length) {
      showFlash('Pegá al menos un código.', true);
      return;
    }
    const current = new Set(builderIds);
    const missing = [];
    const colorItems = [];
    let added = 0;
    for (const code of parsed.codes) {
      // Si un código está en dos catálogos, se usa el que ya está en el catálogo o el primero de la lista general.
      const candidates = products.filter(p => String(p.code || '').toUpperCase() === code);
      const match = candidates.find(p => current.has(p.id)) || candidates[0];
      if (!match) { missing.push(code); continue; }
      const colors = parsed.colors.get(code);
      if (colors && colors.size) colorItems.push({ id: match.id, colors: [...colors] });
      if (current.has(match.id)) continue;
      builderIds.push(match.id);
      current.add(match.id);
      added += 1;
    }
    renderBuilder();
    $('builderCodes').value = missing.join(' ');
    let colorMsg = '';
    if (colorItems.length) {
      try {
        const data = await api('/api/admin/products/available-colors', { method: 'POST', body: { items: colorItems } });
        (data.products || []).forEach(upsertProduct);
        colorMsg = ` Colores disponibles actualizados en ${data.updated} artículos.`;
        if (data.addedColors?.length) colorMsg += ` Colores nuevos agregados: ${data.addedColors.join(', ')}.`;
      } catch (err) {
        colorMsg = ` No se pudieron guardar los colores: ${err.message}`;
      }
    }
    const base = missing.length
      ? `Agregados ${added}. No encontré: ${missing.join(', ')}.`
      : `Agregados ${added} productos.`;
    showFlash(`${base}${colorMsg} Acordate de guardar el catálogo.`, Boolean(missing.length));
  });
  $('builderAddAll').addEventListener('click', () => {
    const current = new Set(builderIds);
    for (const p of builderFiltered()) {
      if (!current.has(p.id)) builderIds.push(p.id);
    }
    renderBuilder();
  });
  $('builderClear').addEventListener('click', () => {
    if (!builderIds.length) return;
    if (!window.confirm('¿Sacar todos los productos de este catálogo?')) return;
    builderIds = [];
    renderBuilder();
  });
  $('builderSelected').addEventListener('click', e => {
    const li = e.target.closest('[data-selected]');
    if (!li) return;
    const id = li.dataset.selected;
    const idx = builderIds.indexOf(id);
    if (idx < 0) return;
    const move = e.target.closest('[data-move]');
    if (move) {
      const to = idx + Number(move.dataset.move);
      if (to < 0 || to >= builderIds.length) return;
      [builderIds[idx], builderIds[to]] = [builderIds[to], builderIds[idx]];
      renderBuilderSelected();
      return;
    }
    if (e.target.closest('[data-unpick]')) {
      builderIds.splice(idx, 1);
      renderBuilder();
    }
  });
  $('saveBuilder').addEventListener('click', async () => {
    try {
      await saveBuilder();
      showFlash('Catálogo guardado.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('saveBuilderPdf').addEventListener('click', async () => {
    if (!builderIds.length) {
      showFlash('Elegí al menos un producto para generar el PDF.', true);
      return;
    }
    // Abrir la pestaña ya (en el click) para que el navegador no la bloquee.
    const tab = window.open('about:blank', '_blank');
    try {
      const catalog = await saveBuilder();
      const href = customCatalogPdfHref(catalog);
      if (tab) tab.location.href = href;
      else window.location.href = href;
      showFlash('Catálogo guardado. Generando el PDF…');
    } catch (err) {
      if (tab) tab.close();
      showFlash(err.message, true);
    }
  });
  $('deleteBuilderCatalog').addEventListener('click', async () => {
    if (!builderId) return;
    if (!window.confirm('¿Eliminar este catálogo? Deja de verse en la web y no se puede deshacer. Los productos no se tocan.')) return;
    try {
      await api(`/api/admin/custom-catalogs/${encodeURIComponent(builderId)}`, { method: 'DELETE' });
      closeBuilder();
      await refreshCustomCatalogs();
      showFlash('Catálogo eliminado.');
    } catch (err) { showFlash(err.message, true); }
  });
}

// ---------- Subir artículos desde la Tienda Nube ----------
let storeItems = [];
let storeProduct = null;
let storeRequest = 0;

function storeMessage(text, err = false) {
  $('storeMsg').hidden = !text;
  $('storeMsg').textContent = text || '';
  $('storeMsg').classList.toggle('err', err);
}

function isStoreLink(text) {
  return /\/productos\/[^/\s]+/i.test(text);
}

function renderStoreResults() {
  const raw = $('storeSearch').value.trim();
  const words = isStoreLink(raw) ? [] : normalizeText(raw).split(/\s+/).filter(Boolean);
  const rows = storeItems.filter(p => {
    const blob = normalizeText(`${p.name} ${p.slug}`);
    return words.every(w => blob.includes(w));
  });
  $('storeCount').textContent = `${rows.length} de ${storeItems.length} artículos de tu tienda`;
  $('storeResults').innerHTML = rows.map(p => `
    <button type="button" class="builder-card${storeProduct?.slug === p.slug ? ' on' : ''}" data-store-slug="${escapeHtml(p.slug)}">
      <img loading="lazy" decoding="async" src="${escapeHtml(p.image || '/assets/sin-foto.svg')}" alt="">
      <span class="builder-card-text">${p.uploaded ? '<b>Ya subido</b>' : ''}<span>${escapeHtml(p.name)}</span></span>
    </button>`).join('') || '<p class="builder-empty">No hay artículos con esa búsqueda.</p>';
}

async function loadStoreItems(refresh = false) {
  $('storeResults').innerHTML = '<p class="builder-empty">Leyendo tu tienda…</p>';
  try {
    storeItems = (await api(`/api/admin/tiendanube/products${refresh ? '?refresh=1' : ''}`)).products;
    renderStoreResults();
  } catch (err) {
    $('storeResults').innerHTML = `<p class="builder-empty">${escapeHtml(err.message)}</p>`;
  }
}

function clearStoreForm(text) {
  storeProduct = null;
  $('storeFields').hidden = true;
  $('storeEmpty').hidden = false;
  $('storeEmpty').textContent = text || 'Elegí un artículo de la lista para ver sus talles y colores.';
}

function guessStoreCatalog(name) {
  const text = normalizeText(name);
  const names = argentinaCatalogNames();
  const find = re => names.find(n => re.test(normalizeText(n))) || '';
  if (/pijama/.test(text)) return ''; // verano o invierno: lo elige el admin
  if (/\b(medias?|soquetes?|panty)\b/.test(text)) return find(/medias/);
  if (/\b(boxers?|slips?|calzoncillos?)\b/.test(text) && !/dama|mujer|femenin/.test(text)) return find(/boxer/);
  if (/bombacha|corpino|faja|body|colaless|vedetina|bedetina|bandeau|bermuda|boxer/.test(text)) return find(/lenceria/);
  return '';
}

function storeOptionsHtml(kind, options, chosen) {
  return options.map(o => {
    const rows = storeProduct.variants.filter(v => v[kind] === o.name);
    const stock = rows.some(v => v.stock === null) ? null : rows.reduce((n, v) => n + v.stock, 0);
    return `<label class="store-option"><input type="checkbox" data-store-${kind} value="${escapeHtml(o.name)}" ${chosen.includes(o.name) ? 'checked' : ''}>
      ${o.hex ? `<span class="store-dot" style="background:${escapeHtml(o.hex)}"></span>` : ''}${escapeHtml(o.name)}
      ${stock === null ? '' : `<small>${stock} en tienda</small>`}</label>`;
  }).join('');
}

function fillStoreForm({ product, current, existing }) {
  storeProduct = product;
  $('storeEmpty').hidden = true;
  $('storeFields').hidden = false;
  $('storePhotos').innerHTML = product.images.map(src => `<img src="${escapeHtml(src)}" alt="" loading="lazy">`).join('');
  $('storeCode').value = current?.code || product.code;
  $('storeCode').placeholder = product.sku ? `SKU ${product.sku}` : '';
  $('storeName').value = current?.name || product.name;
  $('storeDescription').value = current ? current.description : product.description;
  $('storeCatalog').innerHTML = argentinaCatalogOptionsHtml(current?.catalog || guessStoreCatalog(product.name));
  $('storePublished').checked = current ? current.published : true;
  const sizes = product.sizes.map(name => ({ name }));
  $('storeSizesBox').hidden = !sizes.length;
  $('storeSizes').innerHTML = storeOptionsHtml('size', sizes, current ? current.sizes : product.sizes);
  $('storeColorsBox').hidden = !product.colors.length;
  $('storeColors').innerHTML = storeOptionsHtml('color', product.colors, current ? current.colors : product.colors.map(c => c.name));
  const warnings = [];
  if (current) warnings.push('Este artículo ya lo subiste desde la tienda. Si lo subís de nuevo, se actualiza.');
  if (existing.length) {
    warnings.push(`Ya hay un artículo con ese código en el catálogo: ${existing.map(p => `${p.code} ${p.name} (${catalogLabel(p.catalog)})`).join(', ')}. Si lo subís, van a aparecer los dos.`);
  }
  $('storeWarn').hidden = !warnings.length;
  $('storeWarn').textContent = warnings.join(' ');
  $('storeSubmit').textContent = current ? 'Actualizar en el catálogo' : 'Subir al catálogo';
}

async function pickStoreProduct(link) {
  const request = ++storeRequest;
  storeMessage('');
  clearStoreForm('Leyendo el artículo…');
  try {
    const data = await api(`/api/admin/tiendanube/product?link=${encodeURIComponent(link)}`);
    if (request !== storeRequest) return;
    fillStoreForm(data);
    renderStoreResults();
    if (window.matchMedia('(max-width: 860px)').matches) $('storeForm').scrollIntoView({ behavior: 'smooth' });
  } catch (err) {
    if (request === storeRequest) clearStoreForm(err.message);
  }
}

async function submitStoreProduct() {
  const checked = kind => [...document.querySelectorAll(`#storeForm [data-store-${kind}]:checked`)].map(el => el.value);
  const slug = storeProduct.slug;
  const data = await api('/api/admin/tiendanube/products', {
    method: 'POST',
    body: {
      slug,
      code: $('storeCode').value,
      name: $('storeName').value,
      description: $('storeDescription').value,
      catalog: $('storeCatalog').value,
      sizes: checked('size'),
      colors: checked('color'),
      published: $('storePublished').checked
    }
  });
  if (products.some(p => p.id === data.product.id)) upsertProduct(data.product);
  else products.push(data.product);
  const item = storeItems.find(p => p.slug === slug);
  if (item) item.uploaded = true;
  storeRequest += 1;
  clearStoreForm('Listo. Podés elegir otro artículo para subir.');
  storeMessage(data.updated ? `${data.product.name} quedó actualizado en el catálogo.` : `${data.product.name} ya está en el catálogo.`);
  renderStoreResults();
  await refreshAfterStoreChange();
}

async function refreshAfterStoreChange() {
  fillCatalogFilters();
  renderProducts();
  renderPrices();
  catalogs = (await api('/api/admin/catalogs')).catalogs || [];
  renderCatalogs();
}

async function deleteStoreProduct(id) {
  const p = products.find(x => x.id === id);
  if (!p) return;
  if (!window.confirm(`¿Eliminar "${p.name}" del catálogo? También se borran sus precios. En la Tienda Nube no cambia nada.`)) return;
  await api(`/api/admin/tiendanube/products/${encodeURIComponent(id)}`, { method: 'DELETE' });
  products = products.filter(x => x.id !== id);
  delete currentPrices[id];
  delete dirtyPrices[id];
  storeItems = [];
  await refreshCustomCatalogs();
  await refreshAfterStoreChange();
  showFlash('Artículo eliminado del catálogo.');
}

function closeStoreImport() {
  $('storeImport').hidden = true;
  document.body.style.overflow = '';
}

function bindStoreImport() {
  $('openStoreImport').addEventListener('click', () => {
    storeMessage('');
    $('storeSearch').value = '';
    clearStoreForm();
    $('storeImport').hidden = false;
    document.body.style.overflow = 'hidden';
    if (storeItems.length) renderStoreResults();
    else loadStoreItems();
    setTimeout(() => $('storeSearch').focus(), 30);
  });
  $('closeStore').addEventListener('click', closeStoreImport);
  $('storeImport').addEventListener('click', e => { if (e.target.closest('[data-close-store]')) closeStoreImport(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('storeImport').hidden) closeStoreImport(); });
  $('storeRefresh').addEventListener('click', () => loadStoreItems(true));
  $('storeSearch').addEventListener('input', () => {
    renderStoreResults();
    const raw = $('storeSearch').value.trim();
    if (isStoreLink(raw)) pickStoreProduct(raw);
  });
  $('storeResults').addEventListener('click', e => {
    const card = e.target.closest('[data-store-slug]');
    if (card) pickStoreProduct(card.dataset.storeSlug);
  });
  $('storeForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!storeProduct) return;
    $('storeSubmit').disabled = true;
    try { await submitStoreProduct(); } catch (err) { storeMessage(err.message, true); }
    $('storeSubmit').disabled = false;
  });
}

async function init() {
  const me = await api('/api/me');
  if (me.user.role !== 'admin') {
    window.location.href = '/';
    return;
  }
  $('adminUserLabel').textContent = `${me.user.name || me.user.username}`;
  await refreshLabels();
  products = (await api('/api/admin/products')).products;
  catalogs = (await api('/api/admin/catalogs')).catalogs || [];
  fillArgentinaCatalogPick();
  updateProductScopeUI();
  fillCatalogFilters();
  await refreshLists();
  await loadList(currentListId);
  await refreshUsers();
  loadLupohubStatus();
  renderProducts();
  renderCatalogs();
  bindCatalogBuilder();
  bindActivity();
  bindOrdersBrasil();
  bindStoreImport();
  refreshCustomCatalogs().catch(err => showFlash(err.message, true));

  document.querySelectorAll('.admin-tabs [data-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('logoutBtn').addEventListener('click', logout);
  $('newLabelForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/labels', {
        method: 'POST',
        body: {
          name: $('newLabelName').value.trim(),
          color: $('newLabelColor').value,
          promoTab: $('newLabelPromoTab').checked
        }
      });
      $('newLabelName').value = '';
      $('newLabelPromoTab').checked = true;
      await refreshLabels();
      renderProducts();
      showFlash('Etiqueta creada.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('labelRows')?.addEventListener('click', async e => {
    const saveBtn = e.target.closest('[data-save-label]');
    const deleteBtn = e.target.closest('[data-delete-label]');
    const row = e.target.closest('tr[data-label]');
    if (!row) return;
    const id = row.dataset.label;
    if (saveBtn) {
      try {
        await api(`/api/admin/labels/${id}`, {
          method: 'PATCH',
          body: {
            name: row.querySelector('[data-label-name]').value.trim(),
            color: row.querySelector('[data-label-color]').value,
            promoTab: row.querySelector('[data-label-promo]').checked
          }
        });
        await refreshLabels();
        renderProducts();
        showFlash('Etiqueta actualizada.');
      } catch (err) { showFlash(err.message, true); }
      return;
    }
    if (deleteBtn) {
      if (!confirm('¿Eliminar esta etiqueta? Se la quita de los productos que la tengan.')) return;
      try {
        await api(`/api/admin/labels/${id}`, { method: 'DELETE' });
        await refreshLabels();
        products = (await api('/api/admin/products')).products;
        renderProducts();
        showFlash('Etiqueta eliminada.');
      } catch (err) { showFlash(err.message, true); }
    }
  });
  $('productSearch').addEventListener('input', renderProducts);
  $('productCatalogFilter').addEventListener('change', renderProducts);
  $('productFobFilter')?.addEventListener('change', renderProducts);
  $('priceCatalogFilter').addEventListener('change', renderPrices);
  $('selectAllProducts').addEventListener('change', () => {
    setVisibility(filteredProducts().map(p => p.id), $('selectAllProducts').checked)
      .catch(err => showFlash(err.message, true));
  });
  $('productRows').addEventListener('change', e => {
    const box = e.target.closest('input[type="checkbox"][data-id]');
    if (box) {
      setVisibility([box.dataset.id], box.checked).catch(err => showFlash(err.message, true));
      return;
    }
    const sortInput = e.target.closest('input[data-sort]');
    if (sortInput) {
      const raw = sortInput.value.trim();
      const sortOrder = raw === '' ? null : Number(raw);
      api(`/api/admin/products/${sortInput.dataset.sort}`, { method: 'PATCH', body: { sortOrder } })
        .then(data => {
          upsertProduct(data.product);
          renderProducts();
          showFlash('Orden actualizado.');
        })
        .catch(err => showFlash(err.message, true));
      return;
    }
    const badgeSel = e.target.closest('select[data-badge]');
    if (!badgeSel) return;
    api(`/api/admin/products/${badgeSel.dataset.badge}`, { method: 'PATCH', body: { badge: badgeSel.value } })
      .then(data => {
        upsertProduct(data.product);
        renderProducts();
        showFlash('Etiqueta actualizada.');
      })
      .catch(err => showFlash(err.message, true));
  });
  $('productRows').addEventListener('click', e => {
    const remove = e.target.closest('[data-remove-argentina]');
    if (remove) {
      applyArgentinaCatalog([remove.dataset.removeArgentina], '')
        .then(data => { if (data) showFlash('Producto quitado de Argentina.'); })
        .catch(err => showFlash(err.message, true));
      return;
    }
    const deleteStore = e.target.closest('[data-delete-store]');
    if (deleteStore) {
      deleteStoreProduct(deleteStore.dataset.deleteStore).catch(err => showFlash(err.message, true));
      return;
    }
    const edit = e.target.closest('[data-edit]');
    if (edit) openEditor(edit.dataset.edit);
  });
  $('applyBulkBadge').addEventListener('click', async () => {
    const ids = filteredProducts().map(p => p.id);
    if (!ids.length) return showFlash('No hay productos filtrados.', true);
    try {
      await api('/api/admin/products/badges', { method: 'PATCH', body: { ids, badge: $('bulkBadge').value, badgeText: '' } });
      const badge = $('bulkBadge').value;
      products.forEach(p => {
        if (ids.includes(p.id)) {
          p.badge = badge;
          if (!badge) p.badgeText = '';
        }
      });
      renderProducts();
      showFlash('Etiqueta aplicada a los productos filtrados.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('closeEditor').addEventListener('click', closeEditor);
  $('productEditor').addEventListener('click', e => {
    if (e.target.closest('[data-close-editor]')) closeEditor();
  });
  $('editorFile').addEventListener('change', async () => {
    const file = $('editorFile').files[0];
    if (!file || !editingId) return;
    if (file.size > 6 * 1024 * 1024) return showFlash('La imagen no puede superar 6 MB.', true);
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('No se pudo leer el archivo'));
        reader.readAsDataURL(file);
      });
      const data = await api(`/api/admin/products/${editingId}/image`, { method: 'POST', body: { dataUrl } });
      upsertProduct(data.product);
      renderProducts();
      showFlash('Foto actualizada.');
    } catch (err) { showFlash(err.message, true); }
    $('editorFile').value = '';
  });
  $('addColorForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    if (!editingId) return;
    const name = $('newColorName')?.value.trim() || '';
    if (!name) return showFlash('Ingresá el nombre del color.', true);
    const code = $('newColorCode')?.value.trim() || '';
    const hexInput = $('newColorHex');
    const hex = hexInput && hexInput.value !== '#cccccc' ? hexInput.value : '';
    try {
      const data = await api(`/api/admin/products/${editingId}/colors`, { method: 'POST', body: { name, code, hex } });
      $('newColorName').value = '';
      if ($('newColorCode')) $('newColorCode').value = '';
      if (hexInput) hexInput.value = '#cccccc';
      upsertProduct(data.product);
      renderProducts();
      showFlash('Color agregado.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('addSizeForm')?.addEventListener('submit', e => {
    e.preventDefault();
    if (!editingId) return;
    addEditorSizes($('newSizeName')?.value);
    if ($('newSizeName')) $('newSizeName').value = '';
  });
  $('quickSizes')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-add-size]');
    if (btn) addEditorSizes(btn.dataset.addSize);
  });
  $('editorSizes')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-remove-size]');
    const p = products.find(x => x.id === editingId);
    if (!btn || !p) return;
    const sizes = editorSizesList(p).filter(s => s !== btn.dataset.removeSize);
    if (!sizes.length) return;
    saveEditorSizes(sizes, 'Talle quitado.');
  });
  $('restoreSizesBtn')?.addEventListener('click', () => saveEditorSizes(null, 'Volvieron los talles del catálogo.'));
  $('brasilColorsWrap')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-brasil-color]');
    if (!btn || !editingId || btn.disabled) return;
    btn.disabled = true;
    try {
      const data = await api(`/api/admin/products/${editingId}/colors`, {
        method: 'POST',
        body: { fromProduct: btn.dataset.brasilProduct, fromColor: btn.dataset.brasilColor }
      });
      upsertProduct(data.product);
      renderProducts();
      showFlash(data.message || 'Color agregado.');
    } catch (err) {
      btn.disabled = false;
      showFlash(err.message, true);
    }
  });
  $('editorColorPhotos')?.addEventListener('change', async e => {
    if (e.target.closest('[data-color-available]')) {
      syncEditorColorsCount();
      await saveEditorColorAvailability();
      return;
    }
    const input = e.target.closest('[data-color-file]');
    if (!input || !editingId) return;
    const file = input.files?.[0];
    const code = input.dataset.colorFile;
    input.value = '';
    if (!file || !code) return;
    if (file.size > 6 * 1024 * 1024) return showFlash('La imagen no puede superar 6 MB.', true);
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('No se pudo leer el archivo'));
        reader.readAsDataURL(file);
      });
      const data = await api(`/api/admin/products/${editingId}/colors/${encodeURIComponent(code)}/image`, {
        method: 'POST',
        body: { dataUrl }
      });
      upsertProduct(data.product);
      renderProducts();
      showFlash('Foto del color actualizada.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('editorColorPhotos')?.addEventListener('click', async e => {
    const allBtn = e.target.closest('[data-colors-all]');
    if (allBtn) {
      const on = allBtn.dataset.colorsAll === '1';
      $('editorColorPhotos').querySelectorAll('input[data-color-available]').forEach(b => { b.checked = on; });
      syncEditorColorsCount();
      if (on) await saveEditorColorAvailability();
      else showFlash('Ahora tildá los colores que tenés.');
      return;
    }
    const btn = e.target.closest('[data-color-restore]');
    const removeBtn = e.target.closest('[data-color-remove]');
    if (removeBtn && editingId) {
      const code = removeBtn.dataset.colorRemove;
      if (!confirm('¿Quitar este color del producto?')) return;
      try {
        const data = await api(`/api/admin/products/${editingId}/colors/${encodeURIComponent(code)}`, { method: 'DELETE' });
        upsertProduct(data.product);
        renderProducts();
        showFlash('Color quitado.');
      } catch (err) { showFlash(err.message, true); }
      return;
    }
    if (!btn || !editingId || btn.disabled) return;
    const code = btn.dataset.colorRestore;
    try {
      const data = await api(`/api/admin/products/${editingId}/colors/${encodeURIComponent(code)}/image`, {
        method: 'DELETE'
      });
      upsertProduct(data.product);
      renderProducts();
      showFlash('Se restauró la foto original del color.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('restoreNameBtn').addEventListener('click', async () => {
    if (!editingId) return;
    const p = products.find(x => x.id === editingId);
    if (!p) return;
    try {
      const data = await api(`/api/admin/products/${editingId}`, { method: 'PATCH', body: { name: p.originalName || '' } });
      upsertProduct(data.product);
      renderProducts();
      showFlash('Se restauró el título original.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('restoreImageBtn').addEventListener('click', async () => {
    if (!editingId) return;
    try {
      const data = await api(`/api/admin/products/${editingId}/image`, { method: 'DELETE' });
      upsertProduct(data.product);
      renderProducts();
      showFlash('Se restauró la foto original.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('saveEditorBtn').addEventListener('click', async () => {
    if (!editingId) return;
    try {
      const name = $('editorName').value.trim();
      if (!name) return showFlash('El título no puede quedar vacío.', true);
      const p = products.find(x => x.id === editingId);
      const body = {
        name,
        badge: $('editorBadge').value,
        badgeText: $('editorBadgeText').value,
        ...($('editorDiscontinued') ? { discontinued: Boolean($('editorDiscontinued').checked) } : {}),
        sortOrder: $('editorSortOrder')?.value.trim() === '' ? null : Number($('editorSortOrder').value)
      };
      const hiddenColors = readEditorHiddenColors();
      if (hiddenColors) {
        const total = document.querySelectorAll('#editorColorPhotos input[data-color-available]').length;
        if (hiddenColors.length && hiddenColors.length === total) {
          return showFlash('Dejá al menos un color disponible.', true);
        }
        body.hiddenColors = hiddenColors;
      }
      const fromBrasil = p && productOrigin(p) === 'brasil';
      if (fromBrasil) body.argentinaCatalog = $('editorArgentinaCatalog')?.value || '';
      const sellable = fromBrasil ? Boolean(body.argentinaCatalog) : Boolean(p?.inArgentina);
      if (sellable) {
        body.stock = readEditorStock();
        body.published = Boolean($('editorPublished')?.checked);
        if ($('editorShowStock')) body.showStock = Boolean($('editorShowStock').checked);
      }
      const data = await api(`/api/admin/products/${editingId}`, {
        method: 'PATCH',
        body
      });
      upsertProduct(data.product);
      fillCatalogFilters();
      renderProducts();
      renderCatalogs();
      showFlash('Cambios guardados.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('publishFiltered').addEventListener('click', () => {
    setVisibility(filteredProducts().map(p => p.id), true).catch(err => showFlash(err.message, true));
  });
  $('hideFiltered').addEventListener('click', () => {
    // Ocultar es para todos los clientes a la vez: pedir confirmación con la cantidad.
    const ids = filteredProducts().filter(p => p.published && !onlyInOwnCatalog(p)).map(p => p.id);
    if (!ids.length) return showFlash('No hay productos visibles en esta vista.', true);
    if (!confirm(`¿Ocultar ${ids.length} producto${ids.length === 1 ? '' : 's'} a todos tus clientes? Dejan de verse en el catálogo hasta que los vuelvas a publicar.`)) return;
    setVisibility(ids, false).catch(err => showFlash(err.message, true));
  });
  $('selectBrasilProducts')?.addEventListener('change', () => {
    const checked = $('selectBrasilProducts').checked;
    document.querySelectorAll('#productRows input[data-pick]').forEach(box => { box.checked = checked; });
  });
  $('editorArgentinaCatalog')?.addEventListener('change', () => {
    const p = products.find(x => x.id === editingId);
    if (!p) return;
    const chosen = $('editorArgentinaCatalog').value;
    const show = Boolean(chosen);
    if ($('editorStockField')) $('editorStockField').hidden = !show;
    if ($('editorPublishedWrap')) $('editorPublishedWrap').hidden = !show;
    if (show) renderEditorStock({ ...p, inArgentina: true });
    else if ($('editorStockWrap')) $('editorStockWrap').innerHTML = '';
  });
  $('addToArgentina')?.addEventListener('click', async () => {
    const catalog = $('argentinaCatalogPick')?.value || '';
    if (!catalog) return showFlash('Elegí el catálogo de Argentina.', true);
    try {
      const data = await applyArgentinaCatalog(pickedBrasilIds(), catalog);
      if (!data) return;
      const n = data.products.length;
      showFlash(`${n} producto${n === 1 ? '' : 's'} agregado${n === 1 ? '' : 's'} a ${catalogLabel(catalog)}. Quedan ocultos hasta que los publiques.`);
    } catch (err) { showFlash(err.message, true); }
  });
  $('removeFromArgentina')?.addEventListener('click', async () => {
    const ids = pickedBrasilIds().filter(id => products.find(p => p.id === id)?.inArgentina);
    if (!ids.length) return showFlash('Seleccioná productos que ya estén en Argentina.', true);
    if (!confirm('¿Quitar los productos seleccionados del catálogo de Argentina?')) return;
    try {
      const data = await applyArgentinaCatalog(ids, '');
      if (!data) return;
      showFlash('Productos quitados de Argentina.');
    } catch (err) { showFlash(err.message, true); }
  });

  ['importFile', 'importText', 'importTarget', 'importName', 'importReplaceAll'].forEach(id => {
    $(id).addEventListener(id === 'importText' || id === 'importName' ? 'input' : 'change', resetImportPreview);
  });
  $('importTarget').addEventListener('change', () => { $('importNameField').hidden = Boolean($('importTarget').value); });
  $('importPreviewBtn').addEventListener('click', async () => {
    const btn = $('importPreviewBtn');
    btn.disabled = true;
    btn.textContent = 'Revisando…';
    try {
      const data = await api('/api/admin/lists/import', { method: 'POST', body: await importRequestBody(true) });
      renderImportSummary(data.preview, false);
      $('importApplyBtn').hidden = !data.preview.pricedProducts;
    } catch (err) {
      resetImportPreview();
      showFlash(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Revisar';
    }
  });
  $('importApplyBtn').addEventListener('click', async () => {
    if (Object.keys(dirtyPrices).length && !confirm('Hay precios sin guardar en la lista abierta. ¿Importar igual?')) return;
    const btn = $('importApplyBtn');
    btn.disabled = true;
    try {
      const data = await api('/api/admin/lists/import', { method: 'POST', body: await importRequestBody(false) });
      renderImportSummary(data.imported, true);
      btn.hidden = true;
      await refreshLists();
      await loadList(data.list.id);
      $('importTarget').value = data.list.id;
      $('importNameField').hidden = true;
      $('importFile').value = '';
      $('importText').value = '';
      showFlash(`Lista “${data.list.name}” importada: ${data.list.pricedCount} productos con precio.`);
    } catch (err) {
      showFlash(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('newListForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const name = $('newListName').value.trim();
      const created = await api('/api/admin/lists', { method: 'POST', body: { name } });
      $('newListName').value = '';
      await refreshLists();
      await loadList(created.list.id);
      showFlash('Lista creada.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('listSelect').addEventListener('change', async () => {
    if (Object.keys(dirtyPrices).length && !confirm('Hay precios sin guardar. ¿Cambiar de lista igual?')) {
      $('listSelect').value = currentListId;
      return;
    }
    try { await loadList($('listSelect').value); }
    catch (err) { showFlash(err.message, true); }
  });
  $('renameListBtn').addEventListener('click', async () => {
    try {
      const name = $('listRename').value.trim();
      await api(`/api/admin/lists/${currentListId}`, { method: 'PATCH', body: { name } });
      await refreshLists();
      showFlash('Lista renombrada.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('deleteListBtn').addEventListener('click', async () => {
    if (!confirm('¿Eliminar esta lista? Los usuarios pasarán a otra lista.')) return;
    try {
      await api(`/api/admin/lists/${currentListId}`, { method: 'DELETE' });
      currentListId = '';
      await refreshLists();
      await loadList(currentListId);
      await refreshUsers();
      showFlash('Lista eliminada.');
    } catch (err) { showFlash(err.message, true); }
  });
  ['fobEnabled', 'fobRate', 'fobCoef', 'fobRounding', 'fobBaseList', 'fobIncludeBrasil'].forEach(id => {
    $(id).addEventListener('input', updateFobPreview);
    $(id).addEventListener('change', updateFobPreview);
  });
  $('fobSaveBtn').addEventListener('click', async () => {
    const btn = $('fobSaveBtn');
    btn.disabled = true;
    try {
      const data = await api(`/api/admin/lists/${currentListId}/fob`, { method: 'PUT', body: fobFormValues() });
      await refreshLists();
      applyListData(data.list);
      showFlash(data.list.fobActive
        ? `Cálculo FOB guardado: ${data.list.pricedCount} artículos con precio.`
        : 'Cálculo FOB desactivado.');
    } catch (err) {
      showFlash(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  $('priceSearch').addEventListener('input', renderPrices);
  $('priceRows').addEventListener('input', e => {
    const input = e.target.closest('[data-price]');
    if (!input) return;
    const parsed = parseArs(input.value);
    dirtyPrices[input.dataset.price] = parsed;
    $('listStats').textContent = `${Object.values({ ...currentPrices, ...dirtyPrices }).filter(v => Number.isFinite(v)).length} con precio · ${Object.keys(dirtyPrices).length} cambios sin guardar`;
  });
  $('applyBulkPrice').addEventListener('click', () => {
    const parsed = parseArs($('bulkPrice').value);
    filteredPriceProducts().forEach(p => {
      dirtyPrices[p.id] = parsed;
    });
    renderPrices();
  });
  $('savePricesBtn').addEventListener('click', async () => {
    if (!Object.keys(dirtyPrices).length) return showFlash('No hay cambios para guardar.');
    try {
      await api(`/api/admin/lists/${currentListId}/prices`, { method: 'PATCH', body: { prices: dirtyPrices } });
      Object.assign(currentPrices, dirtyPrices);
      for (const [id, value] of Object.entries(dirtyPrices)) {
        if (value == null) delete currentPrices[id];
      }
      dirtyPrices = {};
      await refreshLists();
      await loadList(currentListId);
      showFlash('Precios guardados.');
    } catch (err) { showFlash(err.message, true); }
  });

  $('userForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: {
          name: $('userNameInput').value,
          username: $('userUsername').value,
          password: $('userPassword').value,
          role: $('userRole').value,
          priceListId: $('userList').value,
          discountPercent: $('userDiscount').value,
          showStock: Boolean($('userShowStock')?.checked),
          brasilAccess: Boolean($('userBrasilAccess')?.checked),
          brasilPriceListId: $('userBrasilList')?.value || ''
        }
      });
      $('userForm').reset();
      if ($('userDiscount')) $('userDiscount').value = '0';
      await refreshUsers();
      showFlash('Usuario creado.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('userRows').addEventListener('click', async e => {
    const row = e.target.closest('tr[data-user]');
    if (!row) return;
    const id = row.dataset.user;
    try {
      if (e.target.closest('[data-save-user]')) {
        const body = {
          name: row.querySelector('[data-name]').value,
          role: row.querySelector('[data-role]').value,
          priceListId: row.querySelector('[data-user-list]').value,
          discountPercent: row.querySelector('[data-discount]').value
        };
        const showStock = row.querySelector('[data-show-stock]');
        if (showStock) body.showStock = showStock.checked;
        const brasilAccess = row.querySelector('[data-brasil-access]');
        if (brasilAccess) {
          body.brasilAccess = brasilAccess.checked;
          body.brasilPriceListId = row.querySelector('[data-brasil-list]').value;
        }
        const pass = row.querySelector('[data-pass]').value;
        if (pass) body.password = pass;
        await api(`/api/admin/users/${id}`, { method: 'PATCH', body });
        await refreshUsers();
        showFlash('Usuario actualizado.');
      }
      if (e.target.closest('[data-delete-user]')) {
        if (!confirm('¿Eliminar este usuario?')) return;
        await api(`/api/admin/users/${id}`, { method: 'DELETE' });
        await refreshUsers();
        showFlash('Usuario eliminado.');
      }
    } catch (err) { showFlash(err.message, true); }
  });

  try {
    const [settingsRes, listsRes] = await Promise.allSettled([api('/api/admin/settings'), api('/api/admin/lists')]);
    const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : {};
    const lists = listsRes.status === 'fulfilled' ? (listsRes.value.lists || []) : [];
    $('whatsappNumber').value = settings.whatsappNumber || '';
    for (const id of ['botListAmba', 'botListInterior']) {
      const sel = $(id);
      sel.innerHTML = '<option value="">— Elegí una lista —</option>' +
        lists.map(l => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join('');
      sel.value = settings[id] || '';
    }
    $('botKey').value = settings.botKey || '';
    if ($('apiKey')) {
      $('apiKey').value = settings.apiKey || '';
      $('apiUrl').textContent = settings.apiUrl || '/api/v1/brasil/products';
      if (settings.apiKeyFromEnv) {
        $('apiKey').readOnly = true;
        $('saveApiKey').hidden = true;
        $('apiKeyHelp').insertAdjacentText('beforeend', ' (Viene de la variable CATALOG_API_KEY: para cambiarla, cambiala ahí.)');
      }
    }
    $('solicitudEmail').value = settings.solicitudEmail || '';
    $('solicitudUrl').value = settings.solicitudUrl || '';
    if (settings.botKeyFromEnv) $('botKeyHelp').insertAdjacentText('beforeend', ' (Viene de la variable BOT_API_KEY de Vercel.)');
    const problem = settingsRes.status === 'rejected' ? settingsRes.reason : listsRes.status === 'rejected' ? listsRes.reason : null;
    if (settings.botKeyError) showFlash(settings.botKeyError, true);
    else if (problem) showFlash(`No se pudo cargar la configuración del bot: ${problem.message}`, true);
  } catch {}
  $('copyBotKey').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('botKey').value); showFlash('Clave copiada.'); }
    catch { $('botKey').select(); }
  });
  $('saveApiKey')?.addEventListener('click', async () => {
    try {
      const saved = await api('/api/admin/settings', { method: 'PATCH', body: { apiKey: $('apiKey').value } });
      $('apiKey').value = saved.apiKey || $('apiKey').value;
      showFlash('Clave de la API guardada. La anterior deja de funcionar.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('copyApiKey')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('apiKey').value); showFlash('Clave copiada.'); }
    catch { $('apiKey').select(); }
  });
  $('botForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/settings', {
        method: 'PATCH',
        body: { whatsappNumber: $('whatsappNumber').value, botListAmba: $('botListAmba').value, botListInterior: $('botListInterior').value }
      });
      showFlash('Listas guardadas. Los mayoristas nuevos del bot van a ver esos precios.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('solicitudForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/admin/settings', { method: 'PATCH', body: { solicitudEmail: $('solicitudEmail').value } });
      showFlash('Email guardado.');
    } catch (err) { showFlash(err.message, true); }
  });
  $('settingsForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const saved = await api('/api/admin/settings', {
        method: 'PATCH',
        body: { whatsappNumber: $('whatsappNumber').value }
      });
      $('whatsappNumber').value = saved.whatsappNumber || '';
      showFlash('WhatsApp guardado. Los pedidos te van a llegar ahí con el Excel.');
    } catch (err) { showFlash(err.message, true); }
  });
}

/* ---------- Pedidos Brasil (historial de todos los administradores) ---------- */

const ordersBrasil = { list: [], open: '', details: new Map(), loading: false, loaded: false };

function orderAuthor(o) {
  return o.userName || o.username || 'Sin usuario';
}

function orderDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('es-AR', { timeZone: AR_TZ, hourCycle: 'h23', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function orderUsd(n) {
  return Number.isFinite(n) ? `USD ${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
}

function orderAuthorKey(o) {
  return o.userId || `u:${String(o.username || '').toLowerCase()}`;
}

function filteredOrdersBrasil() {
  const who = $('ordersBrasilUser')?.value || '';
  const q = normalizeText($('ordersBrasilSearch')?.value || '');
  const status = $('ordersBrasilStatus')?.value || '';
  return ordersBrasil.list.filter(o => {
    if (who && orderAuthorKey(o) !== who) return false;
    if (status && (o.status || 'enviado') !== status) return false;
    if (!q) return true;
    return normalizeText(`${orderAuthor(o)} ${o.username} ${o.notes} ${o.search || ''}`).includes(q);
  });
}

function orderDetailHtml(o) {
  const detail = ordersBrasil.details.get(o.token);
  if (!detail) return '<p class="muted">Cargando líneas…</p>';
  const items = detail.items || [];
  const rows = items.map(i => {
    const fob = Number.isFinite(i.fobUsd) ? i.fobUsd : null;
    const photo = i.image
      ? `<a href="${escapeHtml(i.image)}" target="_blank" rel="noopener" class="order-line-photo"><img src="${escapeHtml(i.image)}" alt="${escapeHtml(`${i.code} ${i.colorName || ''}`.trim())}" loading="lazy"></a>`
      : '<span class="order-line-photo empty" aria-hidden="true"></span>';
    return `<tr>
      <td>${photo}</td>
      <td><b>${escapeHtml(i.code)}</b></td>
      <td>${escapeHtml(translateText(i.name || ''))}</td>
      <td>${escapeHtml(i.size || '')}</td>
      <td>${escapeHtml([i.colorCode, i.colorName].filter(Boolean).join(' · '))}</td>
      <td class="num">${Number(i.qty) || 0}</td>
      <td class="num">${fob != null ? escapeHtml(orderUsd(fob)) : '—'}</td>
      <td class="num">${fob != null ? escapeHtml(orderUsd(fob * (Number(i.qty) || 0))) : '—'}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="8" class="muted">Este pedido no tiene líneas guardadas.</td></tr>';
  return `${detail.notes ? `<p class="order-notes"><b>Notas:</b> ${escapeHtml(detail.notes)}</p>` : ''}
    <table class="admin-table order-lines">
      <thead><tr><th>Foto</th><th>Código</th><th>Producto</th><th>Talle</th><th>Color</th><th class="num">Cant.</th><th class="num">FOB</th><th class="num">Total</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td colspan="5"><b>Total</b></td><td class="num"><b>${o.units}</b></td><td></td><td class="num"><b>${escapeHtml(orderUsd(o.totalUsd))}</b></td></tr></tfoot>
    </table>`;
}

function renderOrdersBrasil() {
  const tbody = $('ordersBrasilRows');
  if (!tbody) return;
  const rows = filteredOrdersBrasil();
  tbody.innerHTML = rows.map(o => {
    const open = o.token === ordersBrasil.open;
    const sub = o.userName && o.username ? o.username : '';
    return `<tr data-order-brasil="${escapeHtml(o.token)}" class="${open ? 'selected' : ''}">
      <td>${escapeHtml(orderDate(o.createdAt))}${o.imported ? '<span class="sub" title="Pedido enviado antes de que existiera esta lista; se leyó de su Excel.">Importado del Excel</span>' : ''}</td>
      <td>${o.status === 'guardado'
        ? `<span class="order-status saved" title="${o.updatedAt ? `Último guardado: ${escapeHtml(orderDate(o.updatedAt))}` : ''}">Guardado</span>`
        : '<span class="order-status sent">Enviado</span>'}</td>
      <td><b>${escapeHtml(orderAuthor(o))}</b>${sub ? `<span class="sub">${escapeHtml(sub)}</span>` : ''}</td>
      <td class="num">${o.lines}</td>
      <td class="num">${o.units}</td>
      <td class="num">${escapeHtml(orderUsd(o.totalUsd))}</td>
      <td class="order-notes-cell">${escapeHtml(o.notes || '')}</td>
      <td class="actions">
        <button type="button" class="btn btn-ghost btn-sm" data-order-toggle>${open ? 'Cerrar' : 'Ver'}</button>
        <a class="btn btn-ghost btn-sm" href="/pedido/${encodeURIComponent(o.token)}" data-order-excel>Excel</a>
      </td>
    </tr>${open ? `<tr class="order-detail-row"><td colspan="8">${orderDetailHtml(o)}</td></tr>` : ''}`;
  }).join('') || `<tr><td colspan="8" class="muted">${ordersBrasil.loaded ? 'No hay pedidos Brasil para mostrar.' : 'Cargando pedidos…'}</td></tr>`;
  const units = rows.reduce((sum, o) => sum + o.units, 0);
  const usd = rows.reduce((sum, o) => sum + (Number.isFinite(o.totalUsd) ? o.totalUsd : 0), 0);
  $('ordersBrasilStats').textContent = rows.length
    ? `${rows.length} pedido${rows.length === 1 ? '' : 's'} · ${units} unidades · ${orderUsd(usd)}`
    : '';
}

function fillOrdersBrasilUsers() {
  const select = $('ordersBrasilUser');
  if (!select) return;
  const current = select.value;
  const authors = new Map();
  for (const o of ordersBrasil.list) {
    const key = orderAuthorKey(o);
    const a = authors.get(key) || { label: orderAuthor(o), count: 0 };
    a.count++;
    authors.set(key, a);
  }
  select.innerHTML = '<option value="">Todos los administradores</option>' + [...authors.entries()]
    .sort((a, b) => a[1].label.localeCompare(b[1].label, 'es'))
    .map(([key, a]) => `<option value="${escapeHtml(key)}">${escapeHtml(a.label)} (${a.count})</option>`).join('');
  select.value = authors.has(current) ? current : '';
}

async function loadOrdersBrasil() {
  if (ordersBrasil.loading) return;
  ordersBrasil.loading = true;
  if (!ordersBrasil.loaded) renderOrdersBrasil();
  try {
    const data = await api('/api/admin/orders-brasil');
    ordersBrasil.list = data.orders || [];
    ordersBrasil.loaded = true;
    fillOrdersBrasilUsers();
    renderOrdersBrasil();
  } catch (err) {
    showFlash(err.message || 'No se pudieron cargar los pedidos Brasil.', true);
  } finally {
    ordersBrasil.loading = false;
  }
}

async function toggleOrderBrasil(token) {
  ordersBrasil.open = ordersBrasil.open === token ? '' : token;
  renderOrdersBrasil();
  if (!ordersBrasil.open || ordersBrasil.details.has(token)) return;
  try {
    const data = await api(`/api/admin/orders-brasil/${encodeURIComponent(token)}`);
    ordersBrasil.details.set(token, data.order);
    renderOrdersBrasil();
  } catch (err) {
    showFlash(err.message || 'No se pudo abrir el pedido.', true);
  }
}

function bindOrdersBrasil() {
  $('ordersBrasilSearch')?.addEventListener('input', renderOrdersBrasil);
  $('ordersBrasilUser')?.addEventListener('change', renderOrdersBrasil);
  $('ordersBrasilStatus')?.addEventListener('change', renderOrdersBrasil);
  $('ordersBrasilRefresh')?.addEventListener('click', () => loadOrdersBrasil());
  $('ordersBrasilRows')?.addEventListener('click', e => {
    if (e.target.closest('[data-order-excel]') || e.target.closest('.order-detail-row')) return;
    const row = e.target.closest('[data-order-brasil]');
    if (row) toggleOrderBrasil(row.dataset.orderBrasil);
  });
}

init().catch(err => {
  if (err.message !== 'No autenticado') {
    console.error(err);
    showFlash(err.message || 'No se pudo cargar el panel', true);
  }
});
