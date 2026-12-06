(() => {
  const { escapeHtml, translateText, normalizeText, formatFob, api, logout } = window.LupoCommon;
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
      if (!Number.isFinite(item.fobUsd)) return sum;
      return sum + item.fobUsd * Number(item.qty || 0);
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
  function lineImage(item) {
    const product = findProduct(item);
    const code = String(item.colorCode || '');
    if (product && code && code !== SURTIDO_COLOR && code !== '-') {
      const color = (product.colors || []).find(c => String(c.code) === code)
        || (product.colors || []).find(c => normalizeText(c.name) === normalizeText(item.colorName || ''))
        || (product.colors || []).find(c => normalizeText(translateText(c.name || '')) === normalizeText(translateText(item.colorName || '')));
      if (color?.image) return assetUrl(color.image);
    }
    if (item.image) return assetUrl(item.image);
    if (product?.image) return assetUrl(product.image);
    return '';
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
      ? `${cart.length} línea${cart.length === 1 ? '' : 's'} · ${total} unidad${total === 1 ? '' : 'es'} · ${formatFob(money)}`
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
      const src = lineImage(item);
      const img = src
        ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.name || item.code)}" loading="lazy">`
        : `<div class="pedido-thumb-empty">Sin foto</div>`;
      return `<article class="pedido-card" data-index="${index}">
        <div class="pedido-thumb">${img}</div>
        <div class="pedido-card-body">
          <strong class="pedido-code">${escapeHtml(item.code)}</strong>
          <h3>${escapeHtml(item.name || '')}</h3>
          <div class="pedido-meta">
            <span>Talle <b>${escapeHtml(item.size || '—')}</b></span>
            <span>Color <b>${escapeHtml(item.colorName || item.colorCode || '—')}</b></span>
            <span>FOB <b>${escapeHtml(Number.isFinite(item.fobUsd) ? formatFob(item.fobUsd) : 'Consultar')}</b></span>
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
      const data = await api('/api/admin/orders-brasil', {
        method: 'POST',
        body: { items: cart, notes: cartNotes }
      });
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
    if (currentUser.role !== 'admin') {
      window.location.href = '/';
      return;
    }
    const catalog = await api('/api/admin/catalog-brasil');
    products = catalog.products || [];
    productById = new Map(products.map(p => [p.id, p]));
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
