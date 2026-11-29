"""Fotos limpias para los catálogos de Argentina (Lencería y Medias).

Las fotos de estos catálogos eran recortes de la página del PDF: traían el fondo con figuras,
varios colores juntos y etiquetas tipo "614 · Nude". Cada página trae embebidas las fotos de
producto recortadas (con transparencia). Este script:
  - toma la foto más grande de la página como foto principal (un solo color),
  - para cada color toma la foto que está justo arriba de su etiqueta en la página,
  - las apoya sobre fondo blanco, recorta el blanco sobrante y las centra en un lienzo 4:5.

Uso: python3 scripts/clean-local-photos.py   (requiere `pip install pymupdf pillow`)
"""
import collections
import io
import json
import re

import pymupdf
from PIL import Image, ImageChops

DATA = "data.js"
CATALOGS = {"Lencería 2026", "Medias 2026"}
RATIO = 4 / 5  # ancho / alto del lienzo, igual para todas


def load():
    raw = open(DATA, encoding="utf-8").read().strip()
    return json.loads(re.sub(r"^window\.PRODUCTS\s*=\s*", "", raw).rstrip(";"))


def save(products):
    with open(DATA, "w", encoding="utf-8") as f:
        f.write("window.PRODUCTS = ")
        json.dump(products, f, ensure_ascii=False)
        f.write(";\n")


def decoration_xrefs(doc):
    """Imágenes que se repiten en muchas páginas (fondos, logos): no son fotos de producto."""
    count = collections.Counter()
    for page in doc:
        for xref in {i[0] for i in page.get_images(full=True)}:
            count[xref] += 1
    limit = max(3, len(doc) // 5)
    return {x for x, n in count.items() if n >= limit}


def candidates(page, skip):
    out = []
    for info in page.get_images(full=True):
        xref, smask, w, h = info[0], info[1], info[2], info[3]
        if xref in skip or w < 120 or h < 120:
            continue
        for r in page.get_image_rects(xref):
            out.append({"xref": xref, "smask": smask, "rect": r, "area": r.width * r.height})
    return out


def photo_on_white(doc, xref, smask):
    pix = pymupdf.Pixmap(doc, xref)
    if pix.colorspace is None or pix.colorspace.n != 3:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    if pix.alpha:
        pix = pymupdf.Pixmap(pix, 0)
    im = Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB")
    if smask:
        mask = pymupdf.Pixmap(doc, smask)
        alpha = Image.open(io.BytesIO(mask.tobytes("png"))).convert("L").resize(im.size)
        im = Image.composite(im, Image.new("RGB", im.size, "white"), alpha)
    return im


def whiten(im):
    """Lleva a blanco puro los tonos casi blancos del fondo (restos de figuras celestes del PDF)."""
    px = im.load()
    w, h = im.size
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            if min(r, g, b) >= 228 and max(r, g, b) - min(r, g, b) <= 30:
                px[x, y] = (255, 255, 255)
    return im


def framed(im):
    """Recorta el blanco sobrante y centra en un lienzo blanco 4:5 con margen."""
    im = whiten(im.copy())
    bg = Image.new("RGB", im.size, "white")
    diff = ImageChops.difference(im, bg).convert("L").point(lambda v: 255 if v > 18 else 0)
    box = diff.getbbox()
    if box:
        im = im.crop(box)
    w, h = im.size
    margin = 0.08
    cw = max(w / (1 - 2 * margin), h / (1 - 2 * margin) * RATIO)
    ch = cw / RATIO
    canvas = Image.new("RGB", (round(cw), round(ch)), "white")
    canvas.paste(im, ((canvas.width - w) // 2, (canvas.height - h) // 2))
    return canvas


def split_items(im, n):
    """Separa una foto con n prendas una al lado de la otra (de izquierda a derecha)."""
    bg = Image.new("RGB", im.size, "white")
    mask = ImageChops.difference(im, bg).convert("L").point(lambda v: 255 if v > 18 else 0)
    w, h = im.size
    cols = [any(mask.getpixel((x, y)) for y in range(0, h, 2)) for x in range(w)]
    runs, start = [], None
    for x, filled in enumerate(cols + [False]):
        if filled and start is None:
            start = x
        elif not filled and start is not None:
            if x - start > w * 0.05:
                runs.append((start, x))
            start = None
    if len(runs) != n:
        return None
    return [im.crop((a, 0, b, h)) for a, b in runs]


def product_half(page, code):
    """Si la página tiene más de un "ART." devuelve la mitad (izq./der.) donde está este código."""
    arts = page.search_for("ART.")
    if len(arts) < 2:
        return None
    hits = page.search_for(code)
    if not hits:
        return None
    mid = page.rect.width / 2
    r = page.rect
    left = (hits[0].x0 + hits[0].x1) / 2 < mid
    return pymupdf.Rect(r.x0, r.y0, mid, r.y1) if left else pymupdf.Rect(mid, r.y0, r.x1, r.y1)


def label_rects(page, code):
    out = []
    for b in page.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            t = "".join(s["text"] for s in l["spans"]).strip()
            if re.match(rf"^0*{re.escape(code.lstrip('0') or code)}\b", t):
                out.append(pymupdf.Rect(l["bbox"]))
    return out


def photo_above(cands, label, exclude=None):
    """La foto que está sobre la etiqueta del color. Los rectángulos de las fotos incluyen el borde
    transparente, así que se toma la más chica que cubre la etiqueta en horizontal y empieza arriba."""
    cx = (label.x0 + label.x1) / 2
    best = None
    for c in cands:
        r = c["rect"]
        if exclude is not None and c is exclude:
            continue
        if not (r.x0 - 5 <= cx <= r.x1 + 5):
            continue
        if not (r.y0 < label.y0 and r.y1 > label.y0 - 60):
            continue
        if best is None or c["area"] < best["area"]:
            best = c
    return best


def main():
    products = load()
    docs, skips = {}, {}
    done_main = done_colors = 0
    for p in products:
        if p.get("catalog") not in CATALOGS or not str(p.get("image", "")).startswith("assets/"):
            continue
        pdf = p["pdf"]
        if pdf not in docs:
            docs[pdf] = pymupdf.open(pdf)
            skips[pdf] = decoration_xrefs(docs[pdf])
        doc = docs[pdf]
        page = doc[p["page"] - 1]
        cands = candidates(page, skips[pdf])
        # Páginas con dos artículos (uno por mitad): quedarse con la mitad del código del artículo.
        half = product_half(page, p["code"])
        if half:
            cands = [c for c in cands if half.contains(pymupdf.Point((c["rect"].x0 + c["rect"].x1) / 2, (c["rect"].y0 + c["rect"].y1) / 2))]
        if not cands:
            continue
        main_c = max(cands, key=lambda c: c["area"])
        out = f"assets/products/clean/{p['id']}.jpg"
        framed(photo_on_white(doc, main_c["xref"], main_c["smask"])).save(out, "JPEG", quality=90, optimize=True)
        p["image"] = out
        done_main += 1
        hits = {}
        for i, c in enumerate(p.get("colors") or []):
            if not str(c.get("image") or "").startswith("assets/colors/"):
                continue
            for r in label_rects(page, str(c.get("code") or "")):
                if half and not half.intersects(r):
                    continue
                hit = photo_above(cands, r, exclude=main_c if len(cands) > 1 else None)
                if hit:
                    hits[i] = (hit, (r.x0 + r.x1) / 2, r)
                    break
        # Una misma foto con varias prendas (ej. corpiño nude y negro juntos): se separa en partes.
        by_xref = collections.defaultdict(list)
        for i, (hit, cx, _label) in hits.items():
            by_xref[hit["xref"]].append((cx, i))
        for i, c in enumerate(p.get("colors") or []):
            if not str(c.get("image") or "").startswith("assets/colors/"):
                continue
            if i not in hits:
                # Sin foto propia del color: se usa la principal (mejor que un recorte de página).
                c["image"] = out
                continue
            hit, _cx, label = hits[i]
            im = photo_on_white(doc, hit["xref"], hit["smask"])
            # En la página, lo que queda debajo de la etiqueta está tapado: no se usa.
            r = hit["rect"]
            if r.y1 > label.y0 and r.height > 0:
                keep = (label.y0 - r.y0) / r.height
                if 0.2 < keep < 1:
                    im = im.crop((0, 0, im.width, round(im.height * keep)))
            group = sorted(by_xref[hit["xref"]])
            if len(group) > 1:
                parts = split_items(im, len(group))
                if parts:
                    im = parts[[j for _, j in group].index(i)]
            cout = f"assets/colors/clean/{p['id']}-{i + 1:02d}.jpg"
            framed(im).save(cout, "JPEG", quality=90, optimize=True)
            c["image"] = cout
            done_colors += 1
    save(products)
    print(f"Fotos principales: {done_main}. Fotos de color: {done_colors}.")


if __name__ == "__main__":
    main()
