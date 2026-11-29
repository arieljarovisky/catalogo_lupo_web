"""Saca el color real de cada muestra de los PDF de Brasil y lo guarda como `hex` en data.js.

En cada página, debajo de cada cuadradito de color está su código (ej. 2753). Se busca el
cuadrado relleno que está justo arriba del código y se toma su color de relleno. Si la muestra
es una imagen (estampados, mesclas) se toma el color promedio de esa zona renderizada.

Uso: python3 scripts/extract-color-swatches.py   (requiere `pip install pymupdf`)
"""
import json
import re

import pymupdf

DATA = "data.js"


def load():
    raw = open(DATA, encoding="utf-8").read().strip()
    return json.loads(re.sub(r"^window\.PRODUCTS\s*=\s*", "", raw).rstrip(";"))


def save(products):
    with open(DATA, "w", encoding="utf-8") as f:
        f.write("window.PRODUCTS = ")
        json.dump(products, f, ensure_ascii=False)
        f.write(";\n")


def to_hex(rgb):
    return "#" + "".join(f"{max(0, min(255, round(v * 255))):02x}" for v in rgb)


def code_boxes(page):
    out = {}
    for b in page.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            t = "".join(s["text"] for s in l["spans"]).strip()
            if re.fullmatch(r"[0-9A-Z]{3,6}", t):
                out.setdefault(t, []).append(pymupdf.Rect(l["bbox"]))
    return out


def swatch_for(page, fills, text_rect):
    cx = (text_rect.x0 + text_rect.x1) / 2
    best = None
    for rect, fill in fills:
        if not (rect.x0 - 2 <= cx <= rect.x1 + 2):
            continue
        gap = text_rect.y0 - rect.y1
        if -2 <= gap <= 12 and (best is None or gap < best[0]):
            best = (gap, rect, fill)
    if best:
        return to_hex(best[2]), "vector"
    # Sin rectángulo relleno: muestra hecha con imagen. Promedio del centro de la zona de arriba.
    clip = pymupdf.Rect(cx - 6, text_rect.y0 - 22, cx + 6, text_rect.y0 - 10)
    pix = page.get_pixmap(clip=clip, dpi=144, colorspace=pymupdf.csRGB, alpha=False)
    n = pix.width * pix.height
    s = pix.samples
    avg = [sum(s[i::3]) / n / 255 for i in range(3)]
    if min(avg) > 0.97:  # zona en blanco: no hay muestra
        return None, None
    return to_hex(avg), "image"


def main():
    products = load()
    docs = {}
    stats = {"vector": 0, "image": 0, "missing": 0}
    for p in products:
        pdf = p.get("pdf") or ""
        if "nuevos-catalogos" in pdf or not p.get("page") or not pdf.startswith("pdfs/lupo-"):
            continue
        if pdf not in docs:
            docs[pdf] = pymupdf.open(pdf)
        page = docs[pdf][p["page"] - 1]
        boxes = code_boxes(page)
        fills = [
            (d["rect"], d["fill"])
            for d in page.get_drawings()
            if d.get("fill") and 8 <= d["rect"].width <= 45 and 8 <= d["rect"].height <= 45
        ]
        for c in p.get("colors") or []:
            code = str(c.get("code") or "").strip()
            hexv = kind = None
            for r in boxes.get(code, []):
                hexv, kind = swatch_for(page, fills, r)
                if hexv:
                    break
            if hexv:
                c["hex"] = hexv
                stats[kind] += 1
            else:
                c.pop("hex", None)
                stats["missing"] += 1
    save(products)
    print(stats)


if __name__ == "__main__":
    main()
