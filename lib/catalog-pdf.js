/**
 * Arma el PDF de un catálogo propio (los que se crean desde /admin → Catálogos PDF)
 * con las fotos y datos de los productos elegidos, en el estilo del catálogo web:
 * fondo blanco, letra Inter, negro y gris.
 */
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const sharp = require('sharp');

const FONT_DIR = path.join(__dirname, 'fonts');
const FONTS = {
  regular: path.join(FONT_DIR, 'Inter-400.woff'),
  medium: path.join(FONT_DIR, 'Inter-500.woff'),
  semibold: path.join(FONT_DIR, 'Inter-600.woff'),
  bold: path.join(FONT_DIR, 'Inter-700.woff')
};

const INK = '#111111';
const TEXT = '#1c1c1c';
const MUTED = '#7a7a7a';
const LINE = '#e6e6e6';
const SOFT = '#f6f6f4';

// Logo Lupo: los mismos trazos de logo.svg (viewBox 137.48 × 39.07).
const LOGO_W = 137.48;
const LOGO_PATHS = (() => {
  try {
    const svg = fs.readFileSync(path.join(__dirname, '..', 'logo.svg'), 'utf8');
    return [...svg.matchAll(/\sd="([^"]+)"/g)].map(m => m[1]);
  } catch {
    return [];
  }
})();

const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 36;
const COLS = 3;
const ROWS = 2;
const GAP_X = 16;
const GAP_Y = 22;
const HEADER_H = 46;
const FOOTER_H = 30;

function drawLogo(doc, paths, x, y, width) {
  const scale = width / LOGO_W;
  doc.save();
  doc.translate(x, y).scale(scale);
  for (const d of paths) doc.path(d).fill(INK);
  doc.restore();
}

/** Normaliza cualquier foto (jpg, png, webp) a JPEG liviano para el PDF. */
async function toJpeg(buffer, maxSide) {
  if (!buffer || !buffer.length) return null;
  try {
    return await sharp(buffer, { failOn: 'none' })
      .rotate()
      .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i], i);
      } catch {
        out[i] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function fitText(doc, text, width, maxLines) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (doc.widthOfString(test) <= width) {
      current = test;
      continue;
    }
    if (current) lines.push(current);
    current = word;
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && current) lines.push(current);
  if (lines.length > maxLines) lines.length = maxLines;
  const used = lines.join(' ').split(/\s+/).filter(Boolean).length;
  if (used < words.length && lines.length) {
    let last = lines[lines.length - 1];
    while (last && doc.widthOfString(`${last}…`) > width) last = last.slice(0, -1).trimEnd();
    lines[lines.length - 1] = `${last}…`;
  }
  return lines;
}

function ellipsize(doc, text, width) {
  let s = String(text || '');
  if (doc.widthOfString(s) <= width) return s;
  while (s && doc.widthOfString(`${s}…`) > width) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

function formatArs(value) {
  if (!Number.isFinite(value)) return '';
  const decimals = Number.isInteger(value) ? 0 : 2;
  return `$ ${value.toLocaleString('es-AR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

function drawImageContain(doc, img, x, y, w, h, { cover = false } = {}) {
  if (!img) {
    doc.rect(x, y, w, h).fill(SOFT);
    doc.font('regular').fontSize(8).fillColor(MUTED)
      .text('Sin foto', x, y + h / 2 - 4, { width: w, align: 'center' });
    return;
  }
  doc.save();
  doc.rect(x, y, w, h).clip();
  if (cover) doc.image(img, x, y, { cover: [w, h], align: 'center', valign: 'center' });
  else doc.image(img, x, y, { fit: [w, h], align: 'center', valign: 'center' });
  doc.restore();
}

function drawCover(doc, { title, subtitle, infoLine, priceNote, coverImages }) {
  const { width, height } = PAGE;
  drawLogo(doc, LOGO_PATHS, MARGIN, MARGIN + 6, 92);
  doc.font('medium').fontSize(9).fillColor(MUTED)
    .text('CATÁLOGO MAYORISTA', MARGIN, MARGIN + 12, { width: width - MARGIN * 2, align: 'right', characterSpacing: 1.2 });

  let y = 150;
  doc.font('bold').fontSize(38).fillColor(INK)
    .text(title, MARGIN, y, { width: width - MARGIN * 2, lineGap: -4 });
  y = doc.y + 10;
  if (subtitle) {
    doc.font('regular').fontSize(15).fillColor(TEXT).text(subtitle, MARGIN, y, { width: width - MARGIN * 2 });
    y = doc.y + 8;
  }
  doc.font('regular').fontSize(10).fillColor(MUTED).text(infoLine, MARGIN, y, { width: width - MARGIN * 2 });
  y = doc.y + 4;
  if (priceNote) {
    doc.font('regular').fontSize(10).fillColor(MUTED).text(priceNote, MARGIN, y, { width: width - MARGIN * 2 });
    y = doc.y;
  }

  const imgs = coverImages.filter(Boolean).slice(0, 4);
  const top = Math.max(y + 36, 330);
  const bottom = height - MARGIN - 40;
  const areaW = width - MARGIN * 2;
  const areaH = bottom - top;
  if (imgs.length === 1) {
    drawImageContain(doc, imgs[0], MARGIN, top, areaW, areaH, { cover: true });
  } else if (imgs.length > 1) {
    const cols = 2;
    const rows = imgs.length > 2 ? 2 : 1;
    const gap = 10;
    const cw = (areaW - gap) / cols;
    const ch = (areaH - gap * (rows - 1)) / rows;
    imgs.forEach((img, i) => {
      const cx = MARGIN + (i % cols) * (cw + gap);
      const cy = top + Math.floor(i / cols) * (ch + gap);
      drawImageContain(doc, img, cx, cy, cw, ch, { cover: true });
    });
  }
  doc.moveTo(MARGIN, height - MARGIN - 18).lineTo(width - MARGIN, height - MARGIN - 18).lineWidth(0.6).stroke(LINE);
  doc.font('medium').fontSize(9).fillColor(INK).text('catalogo.lupo.ar', MARGIN, height - MARGIN - 8, { lineBreak: false });
}

function drawPageHeader(doc, title) {
  const { width } = PAGE;
  drawLogo(doc, LOGO_PATHS, MARGIN, MARGIN, 52);
  doc.font('semibold').fontSize(10).fillColor(INK);
  doc.text(ellipsize(doc, title, 300), MARGIN, MARGIN + 3, { width: width - MARGIN * 2, align: 'right', lineBreak: false });
  doc.moveTo(MARGIN, MARGIN + HEADER_H - 16).lineTo(width - MARGIN, MARGIN + HEADER_H - 16).lineWidth(0.6).stroke(LINE);
}

function drawCard(doc, item, x, y, w, h, opts) {
  const imgH = Math.round(w * 1.22);
  drawImageContain(doc, item.img, x, y, w, imgH);

  let ty = y + imgH + 9;
  doc.font('semibold').fontSize(8).fillColor(MUTED)
    .text(ellipsize(doc, item.code, w), x, ty, { width: w, lineBreak: false, characterSpacing: 0.4 });
  ty += 12;

  doc.font('semibold').fontSize(10.5).fillColor(INK);
  const nameLines = fitText(doc, item.name, w, 2);
  for (const line of nameLines) {
    doc.text(line, x, ty, { width: w, lineBreak: false });
    ty += 13;
  }
  ty += 2;

  if (item.sizes.length) {
    doc.font('regular').fontSize(8).fillColor(MUTED);
    const sizesText = `Talles: ${item.sizes.join(' · ')}`;
    const sizeLines = fitText(doc, sizesText, w, 2);
    for (const line of sizeLines) {
      doc.text(line, x, ty, { width: w, lineBreak: false });
      ty += 10.5;
    }
    ty += 3;
  }

  const colors = item.colors || [];
  if (colors.length) {
    const sw = 15;
    const gap = 4;
    const perRow = Math.max(1, Math.floor((w + gap) / (sw + gap)));
    const withPhoto = colors.filter(c => c.img || c.hex);
    if (withPhoto.length) {
      const shown = withPhoto.slice(0, perRow);
      const extra = colors.length - shown.length;
      const maxShow = extra > 0 ? Math.max(1, perRow - 1) : perRow;
      shown.slice(0, maxShow).forEach((c, i) => {
        const sx = x + i * (sw + gap);
        if (c.img) {
          doc.save();
          doc.roundedRect(sx, ty, sw, sw, 2).clip();
          doc.image(c.img, sx, ty, { cover: [sw, sw], align: 'center', valign: 'center' });
          doc.restore();
        } else {
          doc.roundedRect(sx, ty, sw, sw, 2).fill(c.hex);
        }
        doc.roundedRect(sx, ty, sw, sw, 2).lineWidth(0.5).stroke(LINE);
      });
      const hidden = colors.length - Math.min(shown.length, maxShow);
      if (hidden > 0) {
        const sx = x + Math.min(shown.length, maxShow) * (sw + gap);
        doc.font('medium').fontSize(7.5).fillColor(MUTED).text(`+${hidden}`, sx + 1, ty + 4, { lineBreak: false });
      }
      ty += sw + 5;
    }
    doc.font('regular').fontSize(7.5).fillColor(MUTED);
    const names = colors.map(c => c.name).filter(Boolean).join(', ');
    if (names) {
      const colorLines = fitText(doc, `${colors.length === 1 ? 'Color' : `${colors.length} colores`}: ${names}`, w, 2);
      for (const line of colorLines) {
        doc.text(line, x, ty, { width: w, lineBreak: false });
        ty += 9.5;
      }
    }
  }

  if (opts.showPrices) {
    const priceY = y + h - 15;
    const label = Number.isFinite(item.priceArs) ? formatArs(item.priceArs) : 'Consultar';
    doc.font('bold').fontSize(12).fillColor(INK).text(label, x, priceY, { width: w, lineBreak: false });
  }
}

function drawFooters(doc, title) {
  const range = doc.bufferedPageRange();
  const total = range.count;
  for (let i = range.start; i < range.start + total; i++) {
    if (i === 0) continue;
    doc.switchToPage(i);
    const y = PAGE.height - MARGIN - 8;
    doc.moveTo(MARGIN, y - 10).lineTo(PAGE.width - MARGIN, y - 10).lineWidth(0.6).stroke(LINE);
    doc.font('medium').fontSize(8).fillColor(MUTED)
      .text('catalogo.lupo.ar', MARGIN, y, { lineBreak: false });
    doc.font('regular').fontSize(8).fillColor(MUTED)
      .text(`${i} / ${total - 1}`, MARGIN, y, { width: PAGE.width - MARGIN * 2, align: 'right', lineBreak: false });
  }
}

function validHex(value) {
  const v = String(value || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(v) ? v : '';
}

/**
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} [opts.subtitle]
 * @param {Array<{code,name,sizes:string[],colors:{name,hex,image}[],image,priceArs}>} opts.items
 * @param {(src: string) => Promise<Buffer|null>} opts.loadImage
 * @param {boolean} [opts.showPrices]
 * @param {string} [opts.priceNote]
 * @param {string} [opts.infoLine]
 */
async function buildCatalogPdf({ title, subtitle = '', items, loadImage, showPrices = false, priceNote = '', infoLine = '' }) {
  const main = await mapLimit(items, 8, async item => toJpeg(await loadImage(item.image), 900));
  const swatchJobs = [];
  items.forEach((item, i) => {
    (item.colors || []).slice(0, 8).forEach((c, j) => {
      if (c.image) swatchJobs.push({ i, j, src: c.image });
    });
  });
  const swatches = await mapLimit(swatchJobs, 12, async job => toJpeg(await loadImage(job.src), 80));
  const prepared = items.map((item, i) => ({
    ...item,
    img: main[i] || null,
    colors: (item.colors || []).map(c => ({ name: c.name, hex: validHex(c.hex), img: null }))
  }));
  swatchJobs.forEach((job, k) => {
    if (swatches[k]) prepared[job.i].colors[job.j].img = swatches[k];
  });
  // Sin foto principal (o en un formato que no se pudo leer): usar la del primer color.
  for (let i = 0; i < prepared.length; i++) {
    if (prepared[i].img) continue;
    const src = (items[i].colors || []).find(c => c.image)?.image;
    if (src) prepared[i].img = await toJpeg(await loadImage(src), 900);
  }

  const doc = new PDFDocument({
    size: 'A4',
    margin: 0,
    bufferPages: true,
    autoFirstPage: true,
    info: { Title: title, Author: 'Lupo', Creator: 'catalogo.lupo.ar' }
  });
  for (const [name, file] of Object.entries(FONTS)) doc.registerFont(name, file);

  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  drawCover(doc, {
    title,
    subtitle,
    infoLine,
    priceNote: showPrices ? priceNote : '',
    coverImages: prepared.map(p => p.img).filter(Boolean).slice(0, 4)
  });

  const cardW = (PAGE.width - MARGIN * 2 - GAP_X * (COLS - 1)) / COLS;
  const top = MARGIN + HEADER_H;
  const cardH = (PAGE.height - top - MARGIN - FOOTER_H - GAP_Y * (ROWS - 1)) / ROWS;
  const perPage = COLS * ROWS;
  for (let i = 0; i < prepared.length; i++) {
    const slot = i % perPage;
    if (slot === 0) {
      doc.addPage();
      drawPageHeader(doc, title);
    }
    const col = slot % COLS;
    const row = Math.floor(slot / COLS);
    const x = MARGIN + col * (cardW + GAP_X);
    const y = top + row * (cardH + GAP_Y);
    drawCard(doc, prepared[i], x, y, cardW, cardH, { showPrices });
  }

  drawFooters(doc, title);
  doc.end();
  return done;
}

// La tapa es la página 1; los productos empiezan en la 2, de a COLS × ROWS por hoja.
module.exports = { buildCatalogPdf, PRODUCTS_PER_PAGE: COLS * ROWS, FIRST_PRODUCT_PAGE: 2 };
