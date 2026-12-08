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
            # Nombre, descripción y tecnología se distinguen por fuente, tamaño y color de letra.
            sp = l["spans"][0]
            out.append((text, (sp["font"], round(sp["size"], 1), sp["color"])))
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
        if (out.count("(") > out.count(")") or out.rstrip().endswith("•")
                or nxt.lstrip().startswith(("(", "•")) or nxt.lstrip()[:1].islower()):
            out = f"{out} {nxt}"
        else:
            break
    return re.sub(r"\s+", " ", out).strip()


CAPTION_RE = re.compile(r"^(.+?)\s+([0-9]{4})$")


def is_product_page(texts):
    return any(CODE_RE.match(t) for t in texts) and any(t in ("Tamanho", "Tamanhos") for t in texts)


def join_words(parts):
    """Une renglones cortados con guión ("Ver-" + "dadeiro")."""
    out = []
    for t in parts:
        t = t.strip()
        if out and out[-1].endswith("-"):
            out[-1] = out[-1][:-1] + t
        else:
            out.append(t)
    return out


def colors_on_page(lines, product_page):
    """Colores de una página: "Cor" (código y nombre), leyenda "Preta 9990" o código arriba del nombre."""
    texts = [t for t, _ in lines]
    out = []
    for i, t in enumerate(texts):
        if COLOR_CODE_RE.match(t) and t.isdigit() and i + 1 < len(texts):
            name = texts[i + 1].strip()
            if name and not COLOR_CODE_RE.match(name) and not re.search(r"\d+%|^Tamanho", name):
                out.append({"code": t, "name": name})
        elif product_page:
            m = CAPTION_RE.match(t)
            if m and not re.search(r"%|\ba\b", t) and not CODE_RE.match(t):
                out.append({"code": m.group(2), "name": m.group(1).strip()})
    return out


def parse_page(page):
    lines = page_lines(page)
    texts = [t for t, _ in lines]
    if not is_product_page(texts):
        return None
    idx = next(i for i, t in enumerate(texts) if CODE_RE.match(t))
    code = texts[idx]
    header = texts[0] if not texts[0].isdigit() else ""
    header = re.sub(r"^LUPO\s*-\s*", "", header).strip()
    # Nombre: las líneas siguientes con la misma fuente que la primera.
    name_font = lines[idx + 1][1] if idx + 1 < len(lines) else None
    name_parts, j = [], idx + 1
    while j < len(lines) and lines[j][1] == name_font and lines[j][0] not in HEADERS:
        name_parts.append(lines[j][0])
        j += 1
    desc_font = lines[j][1] if j < len(lines) else None
    desc_parts = []
    while j < len(lines) and lines[j][1] == desc_font and lines[j][0] not in HEADERS:
        desc_parts.append(lines[j][0])
        j += 1
    rest = []
    while j < len(lines) and lines[j][0] not in ("Tamanho", "Tamanhos", "Cor", "Cores"):
        if lines[j][0] not in HEADERS:
            rest.append(lines[j][0])
        j += 1
    sizes = section(lines, "Tamanho" if "Tamanho" in texts else "Tamanhos", HEADERS)
    desc = " ".join(join_words(desc_parts))
    if "." not in desc and len(desc) < 60:
        # Sin descripción (ej. pijamas): lo que vino son etiquetas de tecnología.
        rest = desc_parts + rest
        desc = ""
    tech = section(lines, "Tecnologia", HEADERS) if "Tecnologia" in texts else join_words(rest)
    return {
        "code": code,
        "name": re.sub(r"\s+", " ", " ".join(join_words(name_parts))).strip(),
        "description": re.sub(r"\s+", " ", desc).strip(),
        "tech": [re.sub(r"\s+", " ", t).strip() for t in tech if t.strip()],
        "linha": header or " ".join(section(lines, "Linha", HEADERS)).strip(),
        "colors": colors_on_page(lines, True),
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
    parsed = []
    for i, page in enumerate(doc):
        info = parse_page(page)
        if info:
            info["_page"] = i
            parsed.append(info)
        elif parsed:
            # Página de colores del artículo anterior.
            for c in colors_on_page(page_lines(page), False):
                parsed[-1]["colors"].append(c)
    out, seen = [], set()
    for info in parsed:
        i, page = info["_page"], doc[info["_page"]]
        uniq = {}
        for c in info["colors"]:
            uniq.setdefault(c["code"], c)
        info["colors"] = sorted(uniq.values(), key=lambda c: c["code"])
        if norm(info["code"]) in seen:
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
