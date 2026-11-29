"""Calidad y encuadre de las fotos limpias (Lencería, Medias) y con fondo blanco (Brasil, Pijamas...).

Las fotos de cada color de los PDF de Argentina vienen chicas (unos 300 px): se agrandan x4 con
Real-ESRGAN (modelo realesr-general-x4v3) para que no se vean borrosas en el detalle. Además se
re-encuadran todas con poco margen, así la prenda ocupa la tarjeta como en la foto original.

Uso:
  pip install torch spandrel pillow numpy
  curl -LO https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth
  python3 scripts/upscale-photos.py realesr-general-x4v3.pth
"""
import glob
import sys

import numpy as np
import torch
from PIL import Image, ImageChops
from spandrel import ModelLoader

FOLDERS = ["assets/products/clean", "assets/colors/clean", "assets/products/white"]
SMALL = 1100  # lado mayor de la prenda por debajo del cual se agranda
MAX_SIDE = 1400
MARGIN = 0.03
RATIO = 4 / 5


def trim(im):
    diff = ImageChops.difference(im, Image.new("RGB", im.size, "white")).convert("L").point(lambda v: 255 if v > 10 else 0)
    box = diff.getbbox()
    return im.crop(box) if box else im


def frame(im):
    w, h = im.size
    cw = max(w / (1 - 2 * MARGIN), h / (1 - 2 * MARGIN) * RATIO)
    ch = cw / RATIO
    canvas = Image.new("RGB", (round(cw), round(ch)), "white")
    canvas.paste(im, ((canvas.width - w) // 2, (canvas.height - h) // 2))
    return canvas


def main(model_path):
    torch.set_num_threads(4)
    model = ModelLoader().load_from_file(model_path).eval()

    def upscale(im):
        x = torch.from_numpy(np.array(im)).permute(2, 0, 1).float().div(255)[None]
        with torch.no_grad():
            y = model(x)[0].clamp(0, 1).mul(255).byte().permute(1, 2, 0).numpy()
        return Image.fromarray(y)

    up = 0
    files = sorted(f for folder in FOLDERS for f in glob.glob(f"{folder}/*.jpg"))
    for f in files:
        im = trim(Image.open(f).convert("RGB"))
        if max(im.size) < SMALL:
            im = upscale(im)
            up += 1
        if max(im.size) > MAX_SIDE:
            im.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
        frame(im).save(f, "JPEG", quality=93, optimize=True)
        print(f, im.size, flush=True)
    print(f"Fotos: {len(files)}. Agrandadas: {up}.")


if __name__ == "__main__":
    main(sys.argv[1])
