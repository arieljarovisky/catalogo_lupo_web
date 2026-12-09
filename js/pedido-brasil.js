(() => {
  const { escapeHtml, translateText, normalizeText, formatFob, formatArs, api, logout } = window.LupoCommon;
  // El admin pide en FOB USD; un cliente con permiso, en pesos con su lista para Brasil.
  let fobPricing = true;
  const $ = id => document.getElementById(id);
  const SURTIDO_COLOR = 'SURTIDO';

  let currentUser = null;
  let products = [];
  let cart = [];
  let cartNotes = '';
  let productById = new Map();
  let productByCode = new Map();

  function cartStorageKey() {
    return `lupo-cart-v2-brasil-${currentUser?.username || 'anon'}`;
  }
  function notesStorageKey() {
    return `lupo-cart-notes-v1-brasil-${currentUser?.username || 'anon'}`;
  }
  function assetUrl(src) {
    const value = String(src || '').trim();
    if (!value) return '';
    if (/^(https?:|data:|blob:)/i.test(value)) return value;
    const path = value.startsWith('/') ? value : `/${value}`;
    return path.includes('?') ? path : `${path}?v=5`;
  }
  function normalizeCodeKey(code) {
    return String(code || '').trim().toUpperCase().replace(/^0+/, '').replace(/[^A-Z0-9]/g, '');
  }
  function loadCart() {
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
    saveCartLocal();
    cartSync?.changed();
  }
  // Pedido compartido: si el mismo usuario está en otra compu, los cambios llegan solos.
  let cartSync = null;
  function applyRemoteCart({ items, notes, updatedAt, initial }) {
    cart = (items || []).filter(item => item && item.code && item.qty > 0);
    cartNotes = String(notes || '').slice(0, 800);
    enrichCartImages();
    if ($('pedidoNotes').value !== cartNotes) $('pedidoNotes').value = cartNotes;
    render();
    if (initial) return;
    const when = updatedAt ? new Date(updatedAt) : new Date();
    const time = when.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
    showFlash(`Pedido actualizado desde otra compu · ${time}`);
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
  function showFlash(text, err = false) {
    const el = $('flash');
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
    el.classList.toggle('err', err);
  }
  function findProduct(item) {
    if (item.productId && productById.has(item.productId)) return productById.get(item.productId);
    const key = normalizeCodeKey(item.code);
    if (key && productByCode.has(key)) return productByCode.get(key);
    return findProductByName(item.name);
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
  // Los "colores" sacados de los PDF de Brasil (assets/colors/<catálogo>-<código>-NN.jpg, fuera de
  // assets/colors/white/) son recortes de la grilla de muestras ("Cor 0540 2143 …"), no fotos del
  // producto: nunca se usan como foto de la línea. Las fotos subidas a mano sí.
  function isSwatchCrop(src) {
    return /(^|\/)assets\/colors\/(?!white\/)[^/]+$/i.test(String(src || '').split('?')[0]);
  }
  function colorPhoto(color) {
    if (!color?.image) return '';
    if (!color.hasCustomImage && isSwatchCrop(color.image)) return '';
    return color.image;
  }
  function colorKey(value) {
    return normalizeText(translateText(String(value || '')));
  }
  // Fotos de cada color por código de artículo, juntando todos los catálogos que lo traen
  // (p. ej. LSport Varejo y Conjuntos repiten el mismo artículo con fotos de colores distintos).
  let photoByCodeColor = new Map();
  function buildPhotoIndex() {
    photoByCodeColor = new Map();
    for (const p of products) {
      const key = normalizeCodeKey(p.code);
      if (!key) continue;
      for (const c of p.colors || []) {
        const src = colorPhoto(c);
        if (!src) continue;
        for (const k of [`${key}|#${c.code}`, `${key}|${colorKey(c.name)}`]) {
          if (!photoByCodeColor.has(k)) photoByCodeColor.set(k, src);
        }
      }
    }
  }
  function findLineColor(product, item) {
    const code = String(item.colorCode || '');
    const name = colorKey(item.colorName);
    const colors = product?.colors || [];
    return colors.find(c => String(c.code) === code)
      || (name ? colors.find(c => colorKey(c.name) === name) : null)
      || null;
  }
  /** Foto de la línea: la del color pedido; si ese color no tiene foto, la principal del artículo. */
  function lineImageInfo(item) {
    const product = findProduct(item);
    const code = String(item.colorCode || '');
    const hasColor = code && code !== SURTIDO_COLOR && code !== '-';
    if (hasColor) {
      const own = colorPhoto(findLineColor(product, item));
      if (own) return { src: assetUrl(own), exact: true };
      const key = normalizeCodeKey(product?.code || item.code);
      const shared = photoByCodeColor.get(`${key}|#${code}`) || photoByCodeColor.get(`${key}|${colorKey(item.colorName)}`);
      if (shared) return { src: assetUrl(shared), exact: true };
    }
    const fallback = [product?.image, item.image].find(src => src && !isSwatchCrop(src));
    return { src: fallback ? assetUrl(fallback) : '', exact: !hasColor };
  }
  function lineImage(item) {
    return lineImageInfo(item).src;
  }
  function lineSwatch(item) {
    const color = findLineColor(findProduct(item), item);
    return color?.hex || '';
  }
  function enrichCartImages() {
    cart = cart.map(item => {
      const src = lineImage(item);
      if (!src) return { ...item, image: '' };
      return { ...item, image: src.replace(/\?v=\d+$/, '').replace(/^\//, '') };
    });
    saveCartLocal();
  }
  function updateSummary() {
    const total = cartTotalQty();
    const money = cartTotalMoney();
    $('pedidoSummary').textContent = total
      ? `${cart.length} línea${cart.length === 1 ? '' : 's'} · ${total} unidad${total === 1 ? '' : 'es'} · ${fobPricing ? formatFob(money) : `${formatArs(money)} + IVA`}`
      : 'Sin artículos';
    $('sendBtn').disabled = !cart.length;
    $('clearBtn').disabled = !cart.length;
  }
  function render() {
    updateSummary();
    const grid = $('pedidoGrid');
    if (!cart.length) {
      grid.innerHTML = `<div class="pedido-empty">
        <p>Todavía no hay productos en el pedido Brasil.</p>
        <a class="btn btn-black" href="/brasil">Ir al catálogo Brasil</a>
      </div>`;
      return;
    }
    grid.innerHTML = cart.map((item, index) => {
      const { src, exact } = lineImageInfo(item);
      const img = src
        ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.name || item.code)}" loading="lazy">`
        : `<div class="pedido-thumb-empty">Sin foto</div>`;
      // Si no hay foto de este color se ve la del artículo, avisando que es de otro color.
      const hex = !exact ? lineSwatch(item) : '';
      const note = src && !exact
        ? `<span class="pedido-thumb-note">${hex ? `<i style="background:${escapeHtml(hex)}"></i>` : ''}Sin foto de este color</span>`
        : '';
      return `<article class="pedido-card" data-index="${index}">
        <div class="pedido-thumb">${img}${note}</div>
        <div class="pedido-card-body">
          <strong class="pedido-code">${escapeHtml(item.code)}</strong>
          <h3>${escapeHtml(item.name || '')}</h3>
          <div class="pedido-meta">
            <span>Talle <b>${escapeHtml(item.size || '—')}</b></span>
            <span>Color <b>${escapeHtml(item.colorName || item.colorCode || '—')}</b></span>
            ${fobPricing
              ? `<span>FOB <b>${escapeHtml(Number.isFinite(item.fobUsd) ? formatFob(item.fobUsd) : 'Consultar')}</b></span>`
              : `<span>Precio <b>${escapeHtml(Number.isFinite(item.priceArs) ? formatArs(item.priceArs) : 'Consultar')}</b></span>`}
          </div>
          <div class="pedido-card-actions">
            <label class="cart-qty-label">
              Cant.
              <input type="number" min="1" step="1" value="${item.qty}" data-qty="${index}">
            </label>
            <button type="button" class="btn btn-ghost" data-remove="${index}">Quitar</button>
          </div>
        </div>
      </article>`;
    }).join('');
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

  function downloadExcelFile(data) {
    const bytes = excelBytesFromResponse(data);
    if (!bytes) return;
    const blob = new Blob([bytes], { type: data.mime || XLSX_MIME });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = data.filename || 'pedido-brasil.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }
  async function sendOrder() {
    if (!cart.length) return;
    $('sendBtn').disabled = true;
    try {
      // Si el pedido se guardó antes con "Guardar pedido", se envía ese mismo.
      const draftKey = `lupo-brasil-draft-v1-${currentUser?.username || 'anon'}`;
      let draftToken = '';
      try { draftToken = localStorage.getItem(draftKey) || ''; } catch {}
      const data = await api('/api/admin/orders-brasil', {
        method: 'POST',
        body: { items: cart, notes: cartNotes, draftToken }
      });
      try { localStorage.removeItem(draftKey); } catch {}
      if (data.whatsappUrl) {
        window.open(data.whatsappUrl, '_blank', 'noopener');
        return;
      }
      const bytes = excelBytesFromResponse(data);
      if (bytes) {
        const file = new File([bytes], data.filename || 'pedido-brasil.xlsx', { type: data.mime || XLSX_MIME });
        try {
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: 'Pedido Brasil Lupo', text: data.message });
            return;
          }
        } catch (err) {
          if (err.name === 'AbortError') return;
        }
        downloadExcelFile(data);
      }
      window.open(`https://wa.me/?text=${encodeURIComponent(data.message || 'Pedido Brasil Lupo')}`, '_blank', 'noopener');
      showFlash('Configurá WhatsApp en Administración para envío directo.', true);
    } catch (err) {
      showFlash(err.message || 'No se pudo enviar el pedido.', true);
    } finally {
      $('sendBtn').disabled = !cart.length;
    }
  }

  async function init() {
    const me = await api('/api/me');
    currentUser = me.user;
    if (currentUser.role !== 'admin' && !currentUser.brasilAccess) {
      window.location.href = '/';
      return;
    }
    const catalog = await api('/api/admin/catalog-brasil');
    fobPricing = catalog.currency !== 'ARS';
    if (!fobPricing && $('pedidoCurrency')) $('pedidoCurrency').textContent = 'Precios en pesos + IVA';
    products = catalog.products || [];
    productById = new Map(products.map(p => [p.id, p]));
    buildPhotoIndex();
    productByCode = new Map();
    for (const p of products) {
      const key = normalizeCodeKey(p.code);
      if (key && !productByCode.has(key)) productByCode.set(key, p);
    }
    cart = loadCart();
    cartNotes = loadNotes();
    enrichCartImages();
    $('pedidoNotes').value = cartNotes;
    render();
    if (window.LupoCartSync) {
      cartSync = window.LupoCartSync.create({
        mode: 'brasil',
        getState: () => ({ items: cart, notes: cartNotes }),
        onRemote: applyRemoteCart
      });
      cartSync.start();
    }

    $('pedidoNotes').addEventListener('input', () => {
      cartNotes = $('pedidoNotes').value.slice(0, 800);
      saveCart();
    });
    $('pedidoGrid').addEventListener('click', e => {
      const btn = e.target.closest('[data-remove]');
      if (!btn) return;
      const index = Number(btn.dataset.remove);
      if (!Number.isInteger(index)) return;
      cart.splice(index, 1);
      saveCart();
      render();
    });
    $('pedidoGrid').addEventListener('change', e => {
      const input = e.target.closest('[data-qty]');
      if (!input) return;
      const index = Number(input.dataset.qty);
      if (!Number.isInteger(index) || !cart[index]) return;
      cart[index].qty = Math.max(1, parseInt(input.value, 10) || 1);
      input.value = cart[index].qty;
      saveCart();
      updateSummary();
    });
    $('clearBtn').addEventListener('click', () => {
      if (!cart.length || !confirm('¿Vaciar todo el pedido Brasil?')) return;
      cart = [];
      saveCart();
      render();
    });
    $('sendBtn').addEventListener('click', sendOrder);
  }

  init().catch(err => {
    showFlash(err.message || 'No se pudo abrir la vista del pedido.', true);
  });
})();
