"""Foto de la prenda en cada color, para los catálogos de Brasil.

En los PDF de Brasil, después de la página del artículo vienen páginas con una foto por color,
con la etiqueta "2760 / Azul" pegada a la derecha de la foto. Este script busca, para cada color
del artículo, la foto que tiene su código al lado, la recorta con fondo blanco (igual que
white-background.py), la agranda si es chica y la guarda en assets/colors/white/.
Así, al elegir un color en el catálogo, se ve la prenda en ese color.

Uso: python3 scripts/color-photos.py realesr-general-x4v3.pth
"""
import json
import os
import re
import sys
from importlib import import_module

import pymupdf
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
clean = import_module("clean-local-photos")
wb = import_module("white-background")
up = import_module("upscale-photos")

OUT = "assets/colors/white"
CODE = re.compile(r"\b\d{5}-\d{3}\b")


def product_pages(doc, p):
    """La página del artículo y las siguientes, hasta que aparece otro artículo."""
    first = p["page"] - 1
    pages = [first]
    for n in range(first + 1, min(first + 6, len(doc))):
        codes = set(CODE.findall(doc[n].get_text()))
        if codes - {p["code"]}:
            break
        pages.append(n)
    return pages


def photo_for(page, cands, code):
    """La foto que tiene el código del color pegado a su derecha."""
    best = None
    for w in page.get_text("words"):
        if w[4].strip() != code:
            continue
        label = pymupdf.Rect(w[:4])
        for c in cands:
            r = c["rect"]
            gap = label.x0 - r.x1
            if not (-80 <= gap <= 40):
                continue
            if not (r.y0 - 15 <= label.y0 <= r.y1):
                continue
            # La etiqueta va arriba a la derecha de la foto de cada color.
            score = abs(gap) + abs(label.y0 - r.y0) * 0.5
            if best is None or score < best[0]:
                best = (score, c)
    return best[1] if best else None


def main(model_path):
    os.makedirs(OUT, exist_ok=True)
    products = wb.load()
    sessions = [wb.new_session(name) for name in wb.MODELS]
    import torch
    from spandrel import ModelLoader
    torch.set_num_threads(4)
    model = ModelLoader().load_from_file(model_path).eval()

    def upscale(im):
        import numpy as np
        x = torch.from_numpy(np.array(im)).permute(2, 0, 1).float().div(255)[None]
        with torch.no_grad():
            y = model(x)[0].clamp(0, 1).mul(255).byte().permute(1, 2, 0).numpy()
        return Image.fromarray(y)

    docs, skips, made = {}, {}, {}
    found = total = 0
    for p in products:
        pdf = p.get("pdf")
        if not pdf or "nuevos-catalogos" in pdf or not p.get("page") or not os.path.exists(pdf):
            continue
        if pdf not in docs:
            docs[pdf] = pymupdf.open(pdf)
            skips[pdf] = clean.decoration_xrefs(docs[pdf])
        doc = docs[pdf]
        pages = [(n, clean.candidates(doc[n], skips[pdf])) for n in product_pages(doc, p)]
        for c in p.get("colors") or []:
            total += 1
            code = str(c.get("code") or "")
            hit = None
            for n, cands in pages:
                hit = photo_for(doc[n], cands, code)
                if hit:
                    break
            if not hit:
                continue
            key = (pdf, hit["xref"], round(hit["rect"].x0), round(hit["rect"].y0))
            if key not in made:
                out = f"{OUT}/{os.path.basename(pdf)[:-4]}-{hit['xref']}-{round(hit['rect'].x0)}-{round(hit['rect'].y0)}.jpg"
                img = clean.visible_photo(doc, hit)
                if wb.already_white(img):
                    cut = img
                else:
                    bad, _i, mask = wb.best(img, sessions)
                    cut = Image.new("RGB", img.size, "white")
                    cut.paste(img, mask=mask) if bad <= wb.MAX_BAD else cut.paste(img)
                im = up.trim(cut)
                if max(im.size) < up.SMALL:
                    im = upscale(im)
                if max(im.size) > up.MAX_SIDE:
                    im.thumbnail((up.MAX_SIDE, up.MAX_SIDE), Image.LANCZOS)
                up.frame(im).save(out, "JPEG", quality=93, optimize=True)
                made[key] = out
                print(len(made), p["code"], code, out, flush=True)
            c["image"] = made[key]
            found += 1
    wb.save(products)
    print(f"Colores con foto propia: {found} de {total}. Fotos nuevas: {len(made)}.")


if __name__ == "__main__":
    main(sys.argv[1])
