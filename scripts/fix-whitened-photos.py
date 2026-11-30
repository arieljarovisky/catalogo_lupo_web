"""Rehace las fotos limpias de Lencería y Medias en las que el blanqueo del fondo se comió la prenda.

clean-local-photos.py llevaba a blanco puro los tonos casi blancos que tocan el borde de la foto.
En prendas blancas o claras (medias blancas, kits con una media crema) eso borraba la prenda a
bloques. Este script repite la extracción de cada foto, compara la versión blanqueada con la que
no lo está y, si el blanqueo cambió una parte visible de la prenda, reemplaza el archivo por la
versión sin blanquear (agrandada con Real-ESRGAN como el resto). No toca data.js.

Uso: python3 scripts/fix-whitened-photos.py realesr-general-x4v3.pth
"""
import importlib.util
import os
import sys

import numpy as np
from PIL import Image, ImageChops

LIMIT = 0.02  # parte de la prenda que el blanqueo puede cambiar sin que se note


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def whitened_fraction(im):
    """Qué parte de lo que no es fondo blanco cambia al blanquear."""
    before = np.asarray(im.convert("RGB"), dtype=np.int16)
    after = np.asarray(clp.whiten(im.convert("RGB").copy()), dtype=np.int16)
    garment = before.min(axis=2) < 250
    changed = np.abs(after - before).max(axis=2) > 6
    return (changed & garment).sum() / max(1, garment.sum())


clp = load("clp", "scripts/clean-local-photos.py")
ups = load("ups", "scripts/upscale-photos.py")


class Pending:
    def __init__(self, im):
        self.im = im
        self.masked = last["smask"]

    def save(self, out, *args, **kwargs):
        if not os.path.exists(out):
            return
        frac = whitened_fraction(self.im)
        if frac <= LIMIT:
            return
        # Con máscara (smask) el fondo ya queda blanco al apoyar la foto: no hace falta blanquear.
        # Sin máscara el blanqueo sacaba restos del fondo del PDF: esas se revisan a mano.
        (fixes if self.masked else review)[out] = (self.im, frac)


fixes, review, last = {}, {}, {"smask": 0}
_visible_photo = clp.visible_photo


def visible_photo(doc, c):
    last["smask"] = c["smask"]
    return _visible_photo(doc, c)


def main(model_path):
    clp.framed = lambda im, clean_background=True: Pending(im)
    clp.save = lambda products: None
    clp.visible_photo = visible_photo
    clp.main()
    for out, (_im, frac) in sorted(review.items()):
        print(f"REVISAR (sin máscara) {out}  {frac:.0%}")
    if "--dry" in sys.argv:
        for out, (_im, frac) in sorted(fixes.items()):
            print(f"{out}  {frac:.0%}")
        return
    if not fixes:
        print("No hay fotos para rehacer.")
        return
    import torch
    from spandrel import ModelLoader
    torch.set_num_threads(4)
    model = ModelLoader().load_from_file(model_path).eval()

    def upscale(im):
        x = torch.from_numpy(np.array(im)).permute(2, 0, 1).float().div(255)[None]
        with torch.no_grad():
            y = model(x)[0].clamp(0, 1).mul(255).byte().permute(1, 2, 0).numpy()
        return Image.fromarray(y)

    for out, (im, frac) in sorted(fixes.items()):
        im = ups.trim(im.convert("RGB"))
        if max(im.size) < ups.SMALL:
            im = upscale(im)
        if max(im.size) > ups.MAX_SIDE:
            im.thumbnail((ups.MAX_SIDE, ups.MAX_SIDE), Image.LANCZOS)
        ups.frame(im).save(out, "JPEG", quality=93, optimize=True)
        print(f"{out}  (blanqueo cambiaba {frac:.0%} de la prenda)", flush=True)
    print(f"Fotos rehechas: {len(fixes)}.")


if __name__ == "__main__":
    main(sys.argv[1])
