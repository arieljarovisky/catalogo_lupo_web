/**
 * Importar una lista de precios desde un archivo: Excel (.xlsx), CSV, el PDF de la lista Lupo
 * o texto pegado. Devuelve filas { code, name, price } y las cruza con los artículos del catálogo
 * por código, con la misma lógica que usaban los scripts import_agosto_prices.py e
 * import_octubre_prices.py.
 */
const zlib = require('zlib');

// Códigos de la lista que en el catálogo AR figuran con otro sufijo.
const CODE_ALIASES = {
  '18471-01': ['18471-02'],
  '40460-01': ['40460-003', '40460-03'],
  '5694-01': ['5694-003', '5694-03'],
  '3290-11': ['03290-114', '3290-114']
};

/* ---------- Lectura de archivos ---------- */

function unzip(buffer) {
  const files = new Map();
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('El archivo no parece un Excel (.xlsx) válido.');
  const count = buffer.readUInt16LE(eocd + 10);
  let ptr = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(ptr + 10);
    const compSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buffer.slice(start, start + compSize);
    files.set(name, { method, raw });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return name => {
    const f = files.get(name);
    if (!f) return null;
    const data = f.method === 8 ? zlib.inflateRawSync(f.raw) : f.raw;
    return data.toString('utf8');
  };
}

function decodeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function textOf(xml) {
  return decodeXml((String(xml).match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [])
    .map(t => t.replace(/<t\b[^>]*>|<\/t>/g, '')).join(''));
}

function colIndex(ref) {
  const letters = String(ref).replace(/[^A-Z]/gi, '').toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Filas de la primera hoja de un .xlsx, como arrays de strings. */
function readXlsxRows(buffer) {
  const read = unzip(buffer);
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const workbook = read('xl/workbook.xml');
  const rels = read('xl/_rels/workbook.xml.rels');
  if (workbook && rels) {
    const first = workbook.match(/<sheet\b[^>]*r:id="([^"]+)"/);
    if (first) {
      const rel = (rels.match(/<Relationship\b[^>]*>/g) || []).find(r => r.includes(`Id="${first[1]}"`));
      const target = rel && (rel.match(/Target="([^"]+)"/) || [])[1];
      if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    }
  }
  const sheet = read(sheetPath);
  if (!sheet) throw new Error('No se encontró la hoja dentro del Excel.');
  const sharedXml = read('xl/sharedStrings.xml') || '';
  const shared = (sharedXml.match(/<si\b[\s\S]*?<\/si>/g) || []).map(textOf);
  const rows = [];
  for (const rowXml of sheet.match(/<row\b[\s\S]*?<\/row>/g) || []) {
    const row = [];
    for (const cell of rowXml.match(/<c\b[^>]*\/>|<c\b[\s\S]*?<\/c>/g) || []) {
      const attrs = cell.match(/^<c\b([^>]*)/)[1];
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || 'n';
      const v = (cell.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      let value = '';
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = textOf(cell);
      else if (v != null) value = decodeXml(v);
      const idx = ref ? colIndex(ref) : row.length;
      row[idx] = String(value).trim();
    }
    rows.push(Array.from(row, c => c ?? ''));
  }
  return rows;
}

/** Filas de un CSV (separado por ; , o tabulación). */
function readCsvRows(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const firstLines = src.split(/\r?\n/).slice(0, 10).join('\n');
  const counts = { '\t': 0, ';': 0, ',': 0 };
  for (const ch of firstLines) if (ch in counts) counts[ch]++;
  const sep = counts['\t'] ? '\t' : (counts[';'] >= counts[','] ? ';' : ',');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell.trim()); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows;
}

/** Líneas de texto de un PDF, armadas por posición (como pdftotext -layout). */
async function readPdfLines(buffer) {
  const { getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const lines = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const rows = [];
    for (const item of content.items) {
      if (!item.str || !item.str.trim()) continue;
      const x = item.transform[4];
      const y = item.transform[5];
      let r = rows.find(row => Math.abs(row.y - y) < 3);
      if (!r) { r = { y, items: [] }; rows.push(r); }
      r.items.push({ x, s: item.str });
    }
    rows.sort((a, b) => b.y - a.y);
    for (const r of rows) {
      r.items.sort((a, b) => a.x - b.x);
      lines.push(r.items.map(it => it.s).join('  ').replace(/\s+/g, ' ').trim());
    }
    lines.push('');
  }
  return lines;
}

/* ---------- Interpretar filas ---------- */

const CODE_CELL_RE = /^\d[\d/]*(?:-[\dA-Za-z/]+)?$/;
const TEXT_CODE_RE = /^(\d[\d/]*-\d[\d/]*)\s*(?:·|-|\s|$)/;
const MONEY_RE = /\$\s*([\d.]+(?:,\d{1,2})?)/;

function parseAmount(raw) {
  if (raw == null) return null;
  let s = String(raw).trim().replace(/\$/g, '').replace(/\s/g, '').replace(/ARS/gi, '');
  if (!s || !/^\d[\d.,]*$/.test(s)) return null;
  if (s.includes(',') && s.includes('.')) {
    // 12.351,97 (AR) o 12,351.97 (EN): el último separador es el decimal.
    s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (s.includes(',')) {
    // 2157,79 → decimal; 12,351 → miles.
    s = /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, '');
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

function isCodeCell(value) {
  const s = String(value || '').trim();
  return CODE_CELL_RE.test(s) && s.replace(/\D/g, '').length >= 3;
}

/** Filas de planilla (Excel/CSV/pegado con tabulaciones): código, descripción, precio. */
function entriesFromRows(rows) {
  let codeCol = -1;
  let priceCol = -1;
  let nameCol = -1;
  let headerIdx = -1;
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const norm = rows[i].map(c => String(c || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''));
    const c = norm.findIndex(v => /^(codigo|cod\.?|articulo|art\.?|code|sku)$/.test(v.trim()) || v.includes('codigo'));
    const p = norm.findIndex(v => v.includes('precio') || v.includes('price') || v.trim() === 'importe');
    if (c >= 0 && p >= 0) {
      codeCol = c;
      priceCol = p;
      nameCol = norm.findIndex(v => v.includes('descrip') || v.includes('nombre') || v.includes('producto'));
      headerIdx = i;
      break;
    }
  }
  const entries = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const cells = rows[i].map(c => String(c ?? '').trim());
    let code;
    let price;
    let name;
    if (codeCol >= 0) {
      code = cells[codeCol];
      price = parseAmount(cells[priceCol]);
      name = nameCol >= 0 ? cells[nameCol] : '';
    } else {
      const ci = cells.findIndex(isCodeCell);
      if (ci < 0) continue;
      code = cells[ci];
      const after = cells.slice(ci + 1);
      // El precio es el último número de la fila después del código.
      const pi = [...after.keys()].reverse().find(k => parseAmount(after[k]) != null);
      price = pi == null ? null : parseAmount(after[pi]);
      name = after.filter((v, k) => k !== pi && v && parseAmount(v) == null).join(' ');
    }
    if (!code || !isCodeCell(code) || price == null) continue;
    entries.push({ code: String(code).trim(), name: String(name || '').trim(), price });
  }
  return entries;
}

/** Texto suelto (PDF de la lista Lupo o pegado): "Nombre  $ 2.157,79" y abajo "1100-11 · talles". */
function entriesFromLines(lines) {
  const entries = [];
  const clean = lines.map(l => String(l || '').trim());
  for (let i = 0; i < clean.length; i++) {
    const line = clean[i];
    const money = line.match(MONEY_RE);
    const sameCode = line.match(TEXT_CODE_RE);
    if (money && sameCode) {
      // Todo en una línea: "1100-11 Media hombre ... $ 2.157,79"
      const price = parseAmount(money[1]);
      const name = line.replace(MONEY_RE, '').replace(TEXT_CODE_RE, '').replace(/^[·\s-]+/, '').trim();
      if (price != null) entries.push({ code: sameCode[1], name, price });
      continue;
    }
    if (!money) continue;
    const price = parseAmount(money[1]);
    if (price == null) continue;
    let name = line.replace(MONEY_RE, '').trim();
    for (let j = i + 1; j < clean.length && j <= i + 4; j++) {
      const next = clean[j];
      if (!next) continue;
      const cm = next.match(TEXT_CODE_RE);
      if (cm) {
        entries.push({ code: cm[1], name, price });
        i = j;
        break;
      }
      if (MONEY_RE.test(next) || /^Los precios|^LUPO|art\./.test(next)) break;
      name = name ? `${name} ${next}` : next;
    }
  }
  return entries;
}

function entriesFromText(text) {
  const src = String(text || '');
  const lines = src.split(/\r?\n/);
  if (lines.filter(l => l.includes('\t')).length >= 2) {
    const fromRows = entriesFromRows(lines.map(l => l.split('\t')));
    if (fromRows.length) return fromRows;
  }
  const fromLines = entriesFromLines(lines);
  if (fromLines.length) return fromLines;
  return entriesFromRows(readCsvRows(src));
}

/** Lee el archivo subido y devuelve las filas { code, name, price }. */
async function readPriceEntries({ buffer, filename, text }) {
  if (text != null && !buffer) return entriesFromText(text);
  const name = String(filename || '').toLowerCase();
  const isPdf = name.endsWith('.pdf') || buffer.slice(0, 5).toString('latin1') === '%PDF-';
  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (isPdf) return entriesFromLines(await readPdfLines(buffer));
  if (isZip || name.endsWith('.xlsx')) return entriesFromRows(readXlsxRows(buffer));
  if (name.endsWith('.xls')) throw new Error('Ese Excel es del formato viejo (.xls). Guardalo como .xlsx y probá de nuevo.');
  return entriesFromText(buffer.toString('utf8'));
}

/* ---------- Cruce con el catálogo ---------- */

function digits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function compact(value) {
  return digits(value).replace(/^0+/, '') || '0';
}

function productKeys(code) {
  const raw = String(code ?? '').trim();
  const keys = new Set([compact(raw)]);
  if (!raw.includes('-')) return keys;
  const dash = raw.indexOf('-');
  const base = raw.slice(0, dash).replace(/^0+/, '') || '0';
  const suffix = raw.slice(dash + 1).trim();
  keys.add(compact(base + suffix));
  keys.add(compact(base + suffix.replace(/^0+/, '')));
  if (suffix.length >= 2) keys.add(compact(base + suffix.slice(-2)));
  if (suffix.length >= 3 && suffix.startsWith('0')) keys.add(compact(base + suffix.slice(1)));
  keys.add(compact(base));
  keys.delete('');
  return keys;
}

/** 523-02/03 → dos códigos; 3270/3170-89 → dos bases. */
function expandCodes(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d+)-(\d+)\/(\d+)$/);
  if (m) return [`${m[1]}-${m[2]}`, `${m[1]}-${m[3]}`];
  m = s.match(/^(\d+)\/(\d+)-(\d+)$/);
  if (m) return [`${m[1]}-${m[3]}`, `${m[2]}-${m[3]}`];
  return [s];
}

function codesForEntry(raw) {
  const out = [];
  for (const code of expandCodes(raw)) {
    out.push(code, ...(CODE_ALIASES[code] || []));
  }
  return [...new Set(out)];
}

/**
 * Cruza las filas con los productos. Devuelve precios por id de producto, las filas del
 * archivo que no se encontraron y los artículos del catálogo que quedaron sin precio.
 */
function matchPriceEntries(entries, products) {
  const byKey = new Map();
  for (const p of products) {
    for (const key of productKeys(p.code)) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(p);
    }
  }
  const prices = {};
  const unmatched = [];
  const usedKeys = new Set();
  let matchedRows = 0;
  for (const entry of entries) {
    let hit = false;
    for (const code of codesForEntry(entry.code)) {
      const key = compact(code);
      const hits = byKey.get(key);
      if (!hits || !hits.length) continue;
      hit = true;
      usedKeys.add(key);
      for (const p of hits) prices[p.id] = entry.price;
    }
    if (hit) matchedRows++;
    else unmatched.push(entry);
  }
  const missing = products
    .filter(p => !(p.id in prices) && ![...productKeys(p.code)].some(k => usedKeys.has(k)))
    .map(p => ({ id: p.id, code: p.code, name: p.name }));
  return { prices, matchedRows, unmatched, missing };
}

module.exports = {
  readPriceEntries,
  matchPriceEntries,
  parseAmount,
  // para pruebas
  readXlsxRows,
  readCsvRows,
  entriesFromRows,
  entriesFromLines,
  entriesFromText
};
