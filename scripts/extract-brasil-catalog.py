"""Saca los artículos de un catálogo nuevo de Lupo Brasil (PDF) para cargarlos con merge-catalog.js.

Cada artículo ocupa una página con: código (ej. 15676-002), nombre, descripción, "Tecnologia",
"Linha", "Cor" (código + nombre de cada color) y "Tamanho". Las páginas siguientes traen fotos por
color, que acá no se usan.

- Artículo que ya está en data.js (mismo código y catálogo): se conservan nombre, descripción,
  categoría, tecnología, fotos y muestras (ya traducidos y retocados). Se actualizan PDF, página,
  talles y se suman los colores nuevos.
- Artículo nuevo: se guarda la foto principal de la página en assets/products/<slug>-<pagina>.jpg.

Uso:
  python3 scripts/extract-brasil-catalog.py PDF_DEL_REPO --catalog "Lupo Meias Esportivas PV 2026" \
      --slug lupo-meias-esportivas-oi27 > nuevos.json
  node scripts/merge-catalog.js --catalog "Lupo Meias Esportivas PV 2026" nuevos.json
"""
import argparse
import json
import os
import re
import sys

import pymupdf

DATA = "data.js"
CODE_RE = re.compile(r"^\d{5}-\d{2,3}$")
COLOR_CODE_RE = re.compile(r"^[0-9A-Z]{4}$")
HEADERS = {"Tecnologia", "Linha", "Cor", "Cores", "Tamanho", "Tamanhos", "Esporte"}


def load_products():
    raw = open(DATA, encoding="utf-8").read().strip()
    return json.loads(re.sub(r"^window\.PRODUCTS\s*=\s*", "", raw).rstrip(";"))


def page_lines(page):
    """Líneas de texto con su tamaño de letra, en orden de lectura."""
    out = []
    for b in page.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            text = "".join(s["text"] for s in l["spans"]).strip()
            if not text:
                continue
            # Las fuentes son Type3 con tamaño escalado: se distingue nombre y descripción por la fuente.
            out.append((text, l["spans"][0]["font"]))
    return out


def section(lines, start, stops):
    """Textos después del encabezado `start` hasta el próximo encabezado de `stops`."""
    texts = [t for t, _ in lines]
    if start not in texts:
        return []
    out = []
    for t in texts[texts.index(start) + 1:]:
        if t in stops:
            break
        out.append(t)
    return out


def join_sizes(parts):
    """Talles: la primera línea y las que la continúan (cuando quedó un paréntesis abierto o termina en •)."""
    if not parts:
        return ""
    out = parts[0]
    for nxt in parts[1:]:
        if out.count("(") > out.count(")") or out.rstrip().endswith("•"):
            out = f"{out} {nxt}"
        else:
            break
    return re.sub(r"\s+", " ", out).strip()


def parse_page(page):
    lines = page_lines(page)
    texts = [t for t, _ in lines]
    if "Tamanho" not in texts and "Tamanhos" not in texts:
        return None
    if not any(t in ("Cor", "Cores") for t in texts):
        return None
    idx = next((i for i, t in enumerate(texts) if CODE_RE.match(t)), None)
    if idx is None:
        return None
    code = texts[idx]
    # Nombre: las líneas siguientes con la misma fuente que la primera.
    name_font = lines[idx + 1][1] if idx + 1 < len(lines) else None
    name_parts, j = [], idx + 1
    while j < len(lines) and lines[j][1] == name_font and lines[j][0] not in HEADERS:
        name_parts.append(lines[j][0])
        j += 1
    desc_parts = []
    while j < len(lines) and lines[j][0] not in HEADERS:
        desc_parts.append(lines[j][0])
        j += 1
    color_tokens = section(lines, "Cor" if "Cor" in texts else "Cores", HEADERS)
    colors = []
    k = 0
    while k + 1 < len(color_tokens):
        c, n = color_tokens[k], color_tokens[k + 1]
        if COLOR_CODE_RE.match(c) and not COLOR_CODE_RE.match(n):
            colors.append({"code": c, "name": n})
            k += 2
        else:
            k += 1
    sizes = section(lines, "Tamanho" if "Tamanho" in texts else "Tamanhos", HEADERS)
    tech = section(lines, "Tecnologia", HEADERS)
    linha = section(lines, "Linha", HEADERS)
    return {
        "code": code,
        "name": " ".join(name_parts).strip(),
        "description": " ".join(desc_parts).strip(),
        "tech": tech,
        "linha": " ".join(linha).strip(),
        "colors": colors,
        "sizes": join_sizes(sizes),
    }


def main_photo(page):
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


def save_photo(doc, page, path):
    xref = main_photo(page)
    if not xref:
        return False
    info = doc.extract_image(xref)
    if info.get("ext") in ("jpeg", "jpg"):
        with open(path, "wb") as f:
            f.write(info["image"])
        return True
    pix = pymupdf.Pixmap(doc, xref)
    if pix.n - pix.alpha >= 4:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    if pix.alpha:
        pix = pymupdf.Pixmap(pix, 0)
    pix.save(path, jpg_quality=88)
    return True


def norm(code):
    return re.sub(r"[^0-9A-Z-]", "", str(code or "").upper())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--slug", required=True)
    args = ap.parse_args()

    existing_all = load_products()
    existing = {norm(p["code"]): p for p in existing_all if p["catalog"] == args.catalog}
    family = {}
    for p in existing_all:
        family.setdefault(norm(p["code"])[:5], p)
    doc = pymupdf.open(args.pdf)
    os.makedirs("assets/products", exist_ok=True)
    out, seen = [], set()
    for i, page in enumerate(doc):
        info = parse_page(page)
        if not info or norm(info["code"]) in seen:
            continue
        seen.add(norm(info["code"]))
        page_no = i + 1
        old = existing.get(norm(info["code"]))
        if old:
            item = {k: v for k, v in old.items() if k not in ("id", "discontinued", "autoPublish")}
            known = {str(c.get("code")) for c in old.get("colors") or []}
            item["colors"] = list(old.get("colors") or []) + [c for c in info["colors"] if c["code"] not in known]
            if info["sizes"]:
                item["sizes"] = info["sizes"]
            item["pdf"] = args.pdf
            item["page"] = page_no
        else:
            img = f"assets/products/{args.slug}-{page_no:03d}.jpg"
            has_img = save_photo(doc, page, img)
            sibling = family.get(norm(info["code"])[:5])
            item = {
                "code": info["code"],
                "name": info["name"],
                "category": (sibling or {}).get("category") or info["linha"] or "",
                "pdf": args.pdf,
                "page": page_no,
                "image": img if has_img else "",
                "colors": info["colors"],
                "sizes": info["sizes"],
                "description": info["description"],
                "tech": info["tech"],
                "fobUsd": None,
            }
        out.append(item)
    json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
    new = sum(1 for o in out if norm(o["code"]) not in existing)
    print(f"{len(out)} artículos ({len(out) - new} ya estaban, {new} nuevos)", file=sys.stderr)


if __name__ == "__main__":
    main()
