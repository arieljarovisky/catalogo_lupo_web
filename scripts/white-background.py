"""Fondo blanco para las fotos de estudio (Brasil, Pijamas, Boxers).

Recorta la persona o prenda del fondo con un modelo de IA (rembg), la apoya sobre blanco y la
centra en el mismo lienzo 4:5 que usan las fotos limpias de Lencería y Medias.
Guarda en assets/products/white/ y actualiza data.js.

Control de calidad: si el recorte se comió partes de la prenda o de la piel (píxeles que no se
parecen al fondo del estudio pero quedaron fuera de la máscara), se prueba con un segundo modelo.
Si tampoco sale bien, la foto queda como estaba y se lista para revisarla a mano.

Uso: pip install "rembg[cpu]" pillow numpy && python3 scripts/white-background.py
"""
import json
import os
import re
import sys
from importlib import import_module

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter
from rembg import new_session, remove

sys.path.insert(0, os.path.dirname(__file__))
framed = import_module("clean-local-photos").framed

DATA = "data.js"
OUT = "assets/products/white"
MODELS = ["isnet-general-use", "u2net_human_seg"]
# Revisadas a mano: la IA se come una prenda blanca y el fondo no es liso. Quedan como están.
KEEP = {"lupo-cuecas-pv2026-108.jpg"}
MAX_BAD = 0.3  # si hasta el mejor recorte pierde tanto, la foto queda como estaba


def load():
    raw = open(DATA, encoding="utf-8").read().strip()
    return json.loads(re.sub(r"^window\.PRODUCTS\s*=\s*", "", raw).rstrip(";"))


def save(products):
    with open(DATA, "w", encoding="utf-8") as f:
        f.write("window.PRODUCTS = ")
        json.dump(products, f, ensure_ascii=False)
        f.write(";\n")


def lost_fraction(img, mask):
    """Cuánto de lo que no es fondo de estudio quedó afuera del recorte.

    El color del fondo se mide fila por fila sobre lo que el modelo descartó; lo descartado que
    no se parece a ese fondo (piel, tela) es lo que se perdió. Se ignora el borde del recorte.
    """
    a = np.asarray(img).astype(int)
    m = np.asarray(mask)
    out = m < 128
    if out.sum() < 100:
        return 0.0
    far = np.asarray(mask.filter(ImageFilter.MaxFilter(15))) < 20  # fondo lejos del borde del recorte
    glob = np.median(a[far] if far.any() else a[out], axis=0)
    bg = np.empty((a.shape[0], 1, 3))
    for y in range(a.shape[0]):
        row = a[y][far[y]]
        bg[y, 0] = np.median(row, axis=0) if len(row) > 20 else glob
    differs = np.abs(a - bg).sum(axis=2) > 80
    lost = differs & far
    return lost.sum() / max(1, (~out).sum())


def cutout(img, session):
    small = img.copy()
    small.thumbnail((1024, 1024))  # alcanza para la máscara y no se queda sin memoria
    mask = remove(small, session=session, only_mask=True, post_process_mask=True).convert("L").resize(img.size)
    return mask, lost_fraction(img, mask)


def already_white(img):
    a = np.asarray(img).astype(int)
    border = np.concatenate([a[0], a[-1], a[:, 0], a[:, -1]])
    return (border.min(axis=1) >= 245).mean() > 0.97


def plain_background_mask(img):
    """Foto de producto sobre fondo liso: todo lo que no se conecta con el borde por tonos parecidos
    al fondo es producto. Rescata prendas blancas que la IA confunde con el fondo gris claro."""
    a = np.asarray(img).astype(int)
    border = np.concatenate([a[0], a[-1], a[:, 0], a[:, -1]])
    if border.std(axis=0).max() > 6:
        return None
    probe = img.copy()
    w, h = probe.size
    for x, y in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1), (w // 2, 0), (w // 2, h - 1), (0, h // 2), (w - 1, h // 2)]:
        if probe.getpixel((x, y)) != (255, 0, 255):
            ImageDraw.floodfill(probe, (x, y), (255, 0, 255), thresh=32)
    p = np.asarray(probe)
    bg = (p[..., 0] == 255) & (p[..., 1] == 0) & (p[..., 2] == 255)
    # Sólo lo que es tan claro como el fondo o más (la prenda blanca); las sombras son más oscuras.
    lum = a.mean(axis=2)
    light = lum >= border.mean() - 8
    return Image.fromarray(np.where(~bg & light, 255, 0).astype("uint8")).filter(ImageFilter.MedianFilter(5))


def best(img, sessions):
    """Prueba cada modelo y se queda con el que menos prenda o piel perdió."""
    results = []
    for i, session in enumerate(sessions):
        mask, bad = cutout(img, session)
        area = (np.asarray(mask) >= 128).mean()
        if area < 0.03:  # no encontró nada (p. ej. el modelo de personas con una media sola)
            bad = 1.0
        results.append((bad, i, mask))
    bad, i, mask = min(results, key=lambda r: (round(r[0], 3), -r[1]))
    plain = plain_background_mask(img)
    if plain is not None and i == 0:
        mask = ImageChops.lighter(mask, plain)
    return bad, i, mask


def main():
    products = load()
    sessions = [new_session(name) for name in MODELS]
    done, scores = {}, []
    for p in products:
        src = str(p.get("image") or "")
        if not src.startswith("assets/products/") or "/clean/" in src or "/white/" in src or os.path.basename(src) in KEEP:
            continue
        if src not in done:
            out = f"{OUT}/{os.path.basename(src)}"
            img = Image.open(src).convert("RGB")
            # el modelo general sirve para prendas solas; el de personas no se come la piel
            if already_white(img):  # la foto ya tiene fondo blanco: sólo se encuadra
                framed(img, clean_background=False).save(out, "JPEG", quality=90, optimize=True)
                done[src] = out
                print(len(done), out, "ya blanca", flush=True)
                p["image"] = out
                continue
            bad, i, mask = best(img, sessions)
            if bad > MAX_BAD:
                done[src] = src
                print("SIN CAMBIO", src, round(bad, 3), flush=True)
                continue
            white = Image.new("RGB", img.size, "white")
            white.paste(img, mask=mask)
            framed(white, clean_background=False).save(out, "JPEG", quality=90, optimize=True)
            done[src] = out
            scores.append((bad, out, MODELS[i]))
            print(len(done), out, MODELS[i], round(bad, 3), flush=True)
        p["image"] = done[src]
    save(products)
    print(f"Fotos con fondo blanco: {len(scores)}. Sin cambio: {sum(1 for s, o in done.items() if s == o)}")
    for bad, out, model in sorted(scores, reverse=True)[:60]:
        print("  revisar:", out, model, round(bad, 3))


if __name__ == "__main__":
    main()
