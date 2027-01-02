"""Usa las fotos de la tienda lupo.ar (Tiendanube) en el catálogo, una por color.

data/tiendanube-fotos.txt trae, para cada artículo de la tienda, la foto de cada color (leída de
las fichas). data/tiendanube-galeria.txt trae todas las fotos de cada color: si la foto elegida
está en una de esas galerías, el color muestra la galería entera (la elegida primero). Se cruza con el catálogo por código de artículo (los primeros dígitos del SKU) y por
nombre de color. La foto de la grilla pasa a ser la del primer color que tenga foto.

OJO: no volver a correrlo sin regenerar antes esos dos archivos. Muchas de esas fotos se borraron de la
tienda en diciembre de 2026 y 54 artículos ya usan copias propias en assets/store/.

Uso: python3 scripts/tiendanube-photos.py
"""
import json
import re
import unicodedata

DATA = "data.js"
FOTOS = "data/tiendanube-fotos.txt"
GALERIA = "data/tiendanube-galeria.txt"
URL = "https://acdn-us.mitiendanube.com/stores/004/204/456/products/{}-1024-1024.webp"
CATALOGS = {"Lencería 2026", "Medias 2026", "Boxers y Slips 2026", "Lupo Pijamas Invierno", "Lupo Pijamas Verano"}

# Nombre del color en el catálogo -> nombres posibles en la tienda, en orden de preferencia.
SYNONYMS = {
    "nude": ["nude", "natural", "beige", "marron"],
    "natural": ["natural", "nude", "beige"],
    "chocolate": ["chocolate", "marron"],
    "capuccino": ["marron", "natural", "nude"], "capuchino": ["marron", "natural", "nude"], "capiccino": ["marron", "natural", "nude"],
    "negro": ["negro"], "preto": ["negro"], "preta": ["negro"],
    "blanco": ["blanco"], "branca": ["blanco"], "off white": ["blanco"], "balnco": ["blanco"],
    "azul marino": ["azul marino", "marino"], "marino": ["marino", "azul marino"], "marinho": ["marino", "azul marino"],
    "azul": ["azul"], "azul acero": ["azul acero"], "celeste": ["celeste"],
    "gris": ["gris"], "gris oscuro": ["gris oscuro", "grafito"], "gris mezcla": ["gris"], "gris plomo": ["gris plomo", "gris"],
    "cinza mescla": ["gris"], "chumbo mescla": ["gris"],
    "bordo": ["bordo"], "marsala": ["bordo"], "vinho": ["bordo"],
    "rosa": ["rosa"], "rose": ["rosa"], "rojo": ["rojo"], "verde": ["verde"], "cacto": ["verde"],
    "azul marino y blanco": ["azul marino y blanco"],
}


def norm(s):
    s = unicodedata.normalize("NFKD", str(s)).encode("ascii", "ignore").decode().lower().strip()
    return re.sub(r"\s+", " ", s)


def load_fotos():
    out = {}
    for line in open(FOTOS, encoding="utf-8"):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        sku, rest = line.split(" ", 1)
        colors = {}
        for part in rest.split("|"):
            name, _, file = part.partition("=")
            colors.setdefault(norm(name), URL.format(file))
        out[sku] = colors
    return out


def load_galleries():
    """Archivo de foto -> lista de archivos de la misma galería (mismo SKU y color)."""
    out = {}
    for line in open(GALERIA, encoding="utf-8"):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        _, rest = line.split(" ", 1)
        for part in rest.split("|"):
            files = [f for f in part.partition("=")[2].split(",") if f]
            for f in files:
                out.setdefault(URL.format(f), [URL.format(x) for x in files])
    return out


def gallery(url, galleries):
    files = galleries.get(url) or [url]
    return [url] + [f for f in files if f != url]


def sku_keys(code):
    """Prefijos de SKU posibles para un código del catálogo (40354-01, 523-02, 03290-114...)."""
    base, _, var = code.partition("-")
    base = base.lstrip("0")
    keys = []
    if var:
        n = int(var)
        keys = [f"{base}{n:02d}", f"{base}{n:03d}"]
    # Sin variante que coincida, sólo con números de artículo de 5 cifras (únicos, ej. pijamas).
    if len(base) == 5 or not var:
        keys.append(base)
    return keys


def main():
    raw = open(DATA, encoding="utf-8").read().strip()
    products = json.loads(re.sub(r"^window\.PRODUCTS\s*=\s*", "", raw).rstrip(";"))
    fotos = load_fotos()
    galleries = load_galleries()
    hits = prods = multi = 0
    for p in products:
        if p.get("catalog") not in CATALOGS:
            continue
        store = None
        for key in sku_keys(p["code"]):
            matches = [s for s in fotos if s.startswith(key)]
            if matches:
                store = fotos[matches[0]]
                break
        if not store:
            continue
        first = None
        for c in p.get("colors") or []:
            for name in SYNONYMS.get(norm(c["name"]), [norm(c["name"])]):
                if name in store:
                    c["image"] = store[name]
                    c["images"] = gallery(store[name], galleries)
                    multi += len(c["images"]) > 1
                    first = first or store[name]
                    hits += 1
                    break
        if not p.get("colors"):
            first = next(iter(store.values()))
            p["images"] = gallery(first, galleries)
        if first:
            p["image"] = first
            prods += 1
    with open(DATA, "w", encoding="utf-8") as f:
        f.write("window.PRODUCTS = ")
        json.dump(products, f, ensure_ascii=False)
        f.write(";\n")
    print(f"Artículos con fotos de la tienda: {prods}. Colores: {hits} ({multi} con varias fotos).")


if __name__ == "__main__":
    main()
