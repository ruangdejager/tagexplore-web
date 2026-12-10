"""Draws the phone app's home-screen icons from the FarmRanger master icon.

The master is the brand's own full-colour icon PNG (transparent background,
from the FarmRanger logo pack). It is placed on a white square, as in the
brand's own icon files, so the green ring and the orange pin read on every
launcher.
Maskable icons keep the artwork inside the central safe zone.

Needs Pillow. Run from the repository root:

    python apps/mobile/scripts/make-icons.py "<path to>/FarmRanger icon Full Colour PNG 3.png"

The output is committed under apps/mobile/public/icons, and the desktop app
serves copies of the 192px and Apple icons from apps/web/public.
"""

import sys
from pathlib import Path

from PIL import Image

WHITE = (255, 255, 255, 255)
OUT = Path(__file__).resolve().parent.parent / 'public' / 'icons'


def icon(master: Image.Image, size: int, scale: float) -> Image.Image:
    canvas = Image.new('RGBA', (size, size), WHITE)
    side = round(size * scale)
    art = master.resize((side, side), Image.LANCZOS)
    offset = (size - side) // 2
    canvas.alpha_composite(art, (offset, offset))
    return canvas.convert('RGB')


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    master = Image.open(sys.argv[1]).convert('RGBA')
    OUT.mkdir(parents=True, exist_ok=True)
    files = {
        'apple-touch-icon.png': icon(master, 180, 0.8),
        'icon-192.png': icon(master, 192, 0.8),
        'icon-512.png': icon(master, 512, 0.8),
        'icon-maskable-512.png': icon(master, 512, 0.62),
    }
    for name, img in files.items():
        img.save(OUT / name, optimize=True)
        print(f'wrote {name}')


if __name__ == '__main__':
    main()
