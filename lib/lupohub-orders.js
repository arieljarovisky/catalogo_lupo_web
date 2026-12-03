/**
 * Carga los pedidos del catálogo en LupoHub (POST /api/catalog-orders), además de mandarlos por WhatsApp.
 * Usa las mismas variables que el stock (LUPOHUB_API_URL y LUPOHUB_API_KEY).
 * Se apaga con LUPOHUB_ORDERS=off. Si LupoHub falla, el pedido igual sale por WhatsApp como siempre.
 */
const { USE_LUPOHUB, API_URL, API_KEY, getLupohubItems, indexItems, variantIdFor } = require('./lupohub-stock');

const ORDERS_OFF = /^(0|off|false|no)$/i.test(String(process.env.LUPOHUB_ORDERS || '').trim());
const USE_LUPOHUB_ORDERS = USE_LUPOHUB && !ORDERS_OFF;
const TIMEOUT_MS = 15000;

/**
 * items: líneas del pedido del catálogo { code, size, colorCode, colorName, qty, priceArs, name }.
 * colorsFor(item): colores del producto en el catálogo, para cruzar con LupoHub igual que el stock.
 */
async function sendOrderToLupohub({ externalId, user, items, notes, colorsFor }) {
  if (!USE_LUPOHUB_ORDERS) return { skipped: true };
  const lupoItems = await getLupohubItems();
  const index = lupoItems ? indexItems(lupoItems) : null;
  const lines = items.map(item => ({
    variantId: index ? variantIdFor(index, item.code, colorsFor(item), item.colorCode, item.size) : null,
    sku: item.code,
    colorCode: item.colorCode,
    colorName: item.colorName,
    size: item.size,
    quantity: item.qty,
    price: Number.isFinite(item.priceArs) ? item.priceArs : null,
    name: item.name
  }));
  const body = {
    externalId,
    customer: {
      username: user.username || '',
      name: user.name || '',
      local: user.local || '',
      phone: user.phone || '',
      email: user.email || '',
      provincia: user.provincia || ''
    },
    notes,
    items: lines
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${API_URL}/api/catalog-orders`, {
      method: 'POST',
      headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json?.message || `LupoHub respondió ${res.status}`);
    return {
      id: json.id,
      unmatched: lines.filter(l => !l.variantId).length,
      warnings: Array.isArray(json.warnings) ? json.warnings : []
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { USE_LUPOHUB_ORDERS, sendOrderToLupohub };
