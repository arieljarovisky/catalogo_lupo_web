"""Reemplaza las fotos principales de los catálogos de Brasil por la foto original del PDF.

Las fotos en assets/products/<catalogo>-<pagina>.jpg salieron de renderizar la página en baja
resolución (230x366). Cada página del PDF trae la foto grande embebida (~732x1200, JPEG): este
script copia esos bytes tal cual, sin volver a comprimir ni agrandar.

Uso: python3 scripts/extract-hd-photos.py   (requiere `pip install pymupdf pillow`)
"""
import io
import json
import re

import pymupdf
from PIL import Image

DATA = "data.js"


def load_products():
    raw = open(DATA, encoding="utf-8").read().strip()
    return json.loads(re.sub(r"^window\.PRODUCTS\s*=\s*", "", raw).rstrip(";"))


def main_photo(page):
    """La imagen que ocupa más lugar en la página (sin contar fondos de página completa)."""
    pw, ph = page.rect.width, page.rect.height
    best = None
    for info in page.get_images(full=True):
        xref = info[0]
        for r in page.get_image_rects(xref):
            area = r.width * r.height
            if area > 0.95 * pw * ph:
                continue
            if best is None or area > best[0]:
                best = (area, xref)
    return best[1] if best else None


def main():
    docs = {}
    done = skipped = 0
    seen = set()
    for p in load_products():
        img = p.get("image") or ""
        if not img.startswith("assets/products/") or img in seen:
            continue
        pdf = p.get("pdf") or ""
        if "nuevos-catalogos" in pdf or not p.get("page"):
            continue  # los catálogos de Argentina ya tienen fotos grandes
        seen.add(img)
        if pdf not in docs:
            docs[pdf] = pymupdf.open(pdf)
        page = docs[pdf][p["page"] - 1]
        xref = main_photo(page)
        if not xref:
            skipped += 1
            continue
        current = Image.open(img).size
        ex = docs[pdf].extract_image(xref)
        data, ext = ex["image"], ex["ext"]
        size = (ex["width"], ex["height"])
        if size[0] <= current[0]:
            skipped += 1
            continue
        if ext not in ("jpeg", "jpg") or ex.get("smask") or ex.get("colorspace") != 3:
            # Caso raro: no es un JPEG RGB simple. Se convierte una sola vez con calidad alta.
            # Si trae transparencia (smask) se apoya sobre fondo blanco, como se ve en el PDF.
            pix = pymupdf.Pixmap(docs[pdf], xref)
            if pix.colorspace and pix.colorspace.n != 3:
                pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
            im = Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB")
            if ex.get("smask"):
                mask = pymupdf.Pixmap(docs[pdf], ex["smask"])
                alpha = Image.open(io.BytesIO(mask.tobytes("png"))).convert("L").resize(im.size)
                white = Image.new("RGB", im.size, "white")
                im = Image.composite(im, white, alpha)
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=92, optimize=True)
            data = buf.getvalue()
        with open(img, "wb") as f:
            f.write(data)
        done += 1
    print(f"Fotos reemplazadas: {done}. Sin cambios: {skipped}.")


if __name__ == "__main__":
    main()
