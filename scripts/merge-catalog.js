#!/usr/bin/env node
/**
 * Carga un catálogo nuevo en data.js SIN borrar los artículos que ya no vienen.
 *
 *   node scripts/merge-catalog.js --catalog "Medias 2026" nuevos.json [--dry-run]
 *
 * nuevos.json: lista de artículos extraídos del PDF nuevo (mismo formato que data.js:
 * code, name, category, pdf, page, image, images, colors, sizes, description, tech, fobUsd).
 *
 * - Artículo que ya estaba (mismo código en ese catálogo): se actualiza con los datos nuevos y
 *   conserva su id, así no se pierden precios, fotos, etiquetas ni stock cargados en el admin.
 * - Artículo nuevo: se agrega y se publica solo la primera vez (autoPublish).
 * - Artículo que ya no viene: se queda, con discontinued: true (se ve con la marca "Discontinuado"
 *   y va al final). Si vuelve en un catálogo futuro, se le saca la marca.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data.js');

function parseArgs(argv) {
  const out = { dryRun: false, file: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--catalog') out.catalog = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else out.file = a;
  }
  return out;
}

function loadProducts() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(DATA, 'utf8'), context);
  return JSON.parse(JSON.stringify(context.window.PRODUCTS || []));
}

function normCode(code) {
  return String(code || '').toUpperCase().replace(/[\s.·]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

function slug(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 80);
}

const KEEP_IF_MISSING = ['image', 'images', 'description', 'tech', 'colors', 'sizes', 'fobUsd'];

function mergeCatalog(products, catalog, incoming) {
  const existing = products.filter(p => p.catalog === catalog);
  const byCode = new Map();
  for (const p of existing) {
    const key = normCode(p.code);
    if (!byCode.has(key)) byCode.set(key, p);
  }
  const ids = new Set(products.map(p => p.id));
  const seen = new Set();
  const report = { updated: [], added: [], discontinued: [], back: [] };

  for (const raw of incoming) {
    const key = normCode(raw.code);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const current = byCode.get(key);
    if (current) {
      const wasDiscontinued = Boolean(current.discontinued);
      for (const [field, value] of Object.entries(raw)) {
        if (field === 'id' || field === 'catalog') continue;
        const empty = value == null || value === '' || (Array.isArray(value) && !value.length);
        if (empty && KEEP_IF_MISSING.includes(field)) continue;
        current[field] = value;
      }
      delete current.discontinued;
      (wasDiscontinued ? report.back : report.updated).push(current.code);
    } else {
      let id = raw.id || `${slug(catalog)}-${slug(raw.code)}`;
      for (let n = 2; ids.has(id); n++) id = `${slug(catalog)}-${slug(raw.code)}-${n}`;
      ids.add(id);
      const product = { ...raw, id, catalog, autoPublish: true };
      delete product.discontinued;
      products.push(product);
      report.added.push(product.code);
    }
  }

  for (const p of existing) {
    if (seen.has(normCode(p.code))) continue;
    if (!p.discontinued) report.discontinued.push(p.code);
    p.discontinued = true;
  }
  return report;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.catalog || !args.file) {
    console.error('Uso: node scripts/merge-catalog.js --catalog "Nombre del catálogo" nuevos.json [--dry-run]');
    process.exit(1);
  }
  const incoming = JSON.parse(fs.readFileSync(args.file, 'utf8'));
  if (!Array.isArray(incoming) || !incoming.length) {
    console.error('El archivo no tiene artículos.');
    process.exit(1);
  }
  const products = loadProducts();
  if (!products.some(p => p.catalog === args.catalog)) {
    console.warn(`Ojo: no había artículos en "${args.catalog}", se carga como catálogo nuevo.`);
  }
  const report = mergeCatalog(products, args.catalog, incoming);
  console.log(`Actualizados: ${report.updated.length}`);
  console.log(`Nuevos: ${report.added.length}${report.added.length ? ` (${report.added.join(', ')})` : ''}`);
  console.log(`Vuelven (se les saca "discontinuado"): ${report.back.length}${report.back.length ? ` (${report.back.join(', ')})` : ''}`);
  console.log(`Discontinuados: ${report.discontinued.length}${report.discontinued.length ? ` (${report.discontinued.join(', ')})` : ''}`);
  if (args.dryRun) return console.log('(prueba: no se escribió data.js)');
  fs.writeFileSync(DATA, `window.PRODUCTS = ${JSON.stringify(products)};\n`);
  console.log('data.js actualizado.');
}

if (require.main === module) main();
module.exports = { mergeCatalog, normCode };
