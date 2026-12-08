"""Igual que extract-brasil-catalog.py pero desde el texto del PDF (cuando el PDF no se pudo bajar).

Sirve para actualizar los artículos que ya están y marcar discontinuados. Los nuevos quedan sin foto
ni página de PDF hasta tener el PDF.

Uso: python3 scripts/extract-brasil-text.py TEXTO.txt --catalog "Lupo Lingerie PV 2026" > nuevos.json
"""
import argparse
import json
import re
import sys

DATA = "data.js"
CODE_RE = re.compile(r"^\d{5}-\d{2,3}$")
CAPTION_RE = re.compile(r"^(.+?)\s+([0-9]{4})$")


def load_products():
    raw = open(DATA, encoding="utf-8").read().strip()
    return json.loads(re.sub(r"^window\.PRODUCTS\s*=\s*", "", raw).rstrip(";"))


def norm(code):
    return re.sub(r"[^0-9A-Z-]", "", str(code or "").upper())


def pages(text):
    text = text.replace("\r", "").replace("\x02", "")
    for block in re.split(r"\n\s*\n", text):
        lines = [re.sub(r"\s+", " ", l).strip() for l in block.split("\n")]
        lines = [l for l in lines if l]
        if lines:
            yield lines


def colors_in(lines, product_page):
    out = []
    for i, t in enumerate(lines):
        if re.fullmatch(r"\d{4}", t) and i + 1 < len(lines):
            name = lines[i + 1]
            if not re.search(r"\d+ ?%|^\d{4}$|^Tamanho", name):
                out.append({"code": t, "name": name})
        elif product_page:
            m = CAPTION_RE.match(t)
            if m and not re.search(r"%|\ba\b|•", t) and not CODE_RE.match(t):
                out.append({"code": m.group(2), "name": m.group(1).strip()})
    return out


def parse(lines):
    if not any(CODE_RE.match(t) for t in lines) or "Tamanhos" not in lines:
        return None
    idx = next(i for i, t in enumerate(lines) if CODE_RE.match(t))
    t_idx = lines.index("Tamanhos")
    body = lines[idx + 2:t_idx]
    last = max((i for i, t in enumerate(body) if t.endswith(".")), default=-1)
    sizes = []
    for t in lines[t_idx + 1:]:
        if sizes and not (sizes[-1].endswith("•") or t.startswith(("(", "•")) or sizes[-1].count("(") > sizes[-1].count(")") or t[:1].islower()):
            break
        sizes.append(t)
    header = re.sub(r"\s*\d+$", "", lines[0]).strip()
    return {
        "code": lines[idx],
        "name": lines[idx + 1] if idx + 1 < len(lines) else "",
        "description": " ".join(body[:last + 1]).strip(),
        "tech": body[last + 1:],
        "category": header,
        "colors": colors_in(lines, True),
        "sizes": " ".join(sizes).strip(),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("txt")
    ap.add_argument("--catalog", required=True)
    args = ap.parse_args()
    existing = {norm(p["code"]): p for p in load_products() if p["catalog"] == args.catalog}
    parsed = []
    for lines in pages(open(args.txt, encoding="utf-8", errors="replace").read()):
        info = parse(lines)
        if info:
            parsed.append(info)
        elif parsed:
            parsed[-1]["colors"].extend(colors_in(lines, False))
    out, seen = [], set()
    for info in parsed:
        key = norm(info["code"])
        if key in seen:
            continue
        seen.add(key)
        uniq = {}
        for c in info["colors"]:
            uniq.setdefault(c["code"], c)
        colors = sorted(uniq.values(), key=lambda c: c["code"])
        old = existing.get(key)
        if old:
            item = {k: v for k, v in old.items() if k not in ("id", "discontinued", "autoPublish")}
            known = {str(c.get("code")) for c in old.get("colors") or []}
            item["colors"] = list(old.get("colors") or []) + [c for c in colors if c["code"] not in known]
            if info["sizes"]:
                item["sizes"] = info["sizes"]
        else:
            item = {"code": info["code"], "name": info["name"], "category": info["category"], "pdf": "", "page": None,
                    "image": "", "colors": colors, "sizes": info["sizes"], "description": info["description"],
                    "tech": info["tech"], "fobUsd": None}
        out.append(item)
    json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
    new = sum(1 for o in out if norm(o["code"]) not in existing)
    gone = len([k for k in existing if k not in seen])
    print(f"{len(out)} artículos ({len(out) - new} ya estaban, {new} nuevos, {gone} dejan de venir)", file=sys.stderr)


if __name__ == "__main__":
    main()
