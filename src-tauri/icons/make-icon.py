"""Draws the app icon and writes the icon files that tauri.conf.json lists for
macOS and Linux, all from one 1024 px picture.

    python src-tauri/icons/make-icon.py

writes app-icon.png, then runs the Tauri CLI (from node_modules) on it for
icon.icns and the PNGs, keeps only the files the app uses, and checks them.
Needs Pillow. The CLI puts the pictures in icon.icns in no fixed order, so a
run can change its bytes without changing any picture in it.

The picture is the logo the app shows beside its name (public/titlebaricon2.png):
a white tile with round corners and a black asterisk, its outline measured from
that 256 px picture, so the two match when one is scaled over the other. Here
the tile is 824 px of the 1024, with 100 px clear on every side as on Apple's
grid for macOS icons, so in the Dock it is the size of the icons around it,
and Linux launchers do not show it edge to edge either. icon.ico is not made
here: on Windows the tile still fills its square, as in every release so far.
"""

import math
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SS = 8
SIZE = 1024

# Apple's grid for macOS app icons, in px of the 1024: the tile, and the space
# clear of it on each side.
TILE, INSET = 824, 100

# The logo in the units of its 256 px picture, where the tile fills the
# square: the radius of the tile's corners, and the asterisk clockwise from
# the top arm's left corner. Both were fitted to that picture.
RADIUS = 75.83
ASTERISK = [
    (112.82, 72.05), (140.97, 72.05), (140.96, 111.45), (174.48, 100.73), (183.00, 124.57),
    (148.17, 135.39), (170.73, 167.48), (149.98, 182.40), (126.84, 151.98), (104.45, 182.39),
    (83.21, 167.45), (105.79, 135.49), (71.38, 124.57), (79.27, 100.73), (112.82, 111.56),
]

# The CLI's files the app uses: icon.icns and the PNGs that tauri.conf.json
# lists, and icon.png (512 px), the MCP bundle's icon (mcp/scripts/build-mcpb.mjs).
KEEP = ['icon.icns', '32x32.png', '128x128.png', '128x128@2x.png', 'icon.png']

# Each PNG's size in px. The CLI makes no 256x256.png: it is a copy of
# 128x128@2x.png, first in tauri.conf.json because Linux takes the first PNG
# there as the window icon, which so stays 256 px as before, and the Linux
# packages keep a 256 px icon among their sizes.
SIZES = {'32x32.png': 32, '128x128.png': 128, '128x128@2x.png': 256, '256x256.png': 256, 'icon.png': 512}


def rounded_square(x0: float, y0: float, x1: float, y1: float, r: float, steps: int = 256) -> list:
    """The outline of a square with round corners of radius r, as points,
    clockwise from the end of its top edge."""
    pts = []
    for cx, cy, start in ((x1 - r, y0 + r, -90), (x1 - r, y1 - r, 0), (x0 + r, y1 - r, 90), (x0 + r, y0 + r, 180)):
        for i in range(steps + 1):
            t = math.radians(start + 90 * i / steps)
            pts.append((cx + r * math.cos(t), cy + r * math.sin(t)))
    return pts


def draw() -> Image.Image:
    """The 1024 px icon: the white tile, the black asterisk on it, and
    nothing outside the tile."""
    W = SIZE * SS
    k = TILE / 256
    # Pillow also fills the pixels an edge runs through, so the tile is drawn
    # half a pixel in from each side to come out exactly TILE px wide.
    a, b = INSET * SS + 0.5, (INSET + TILE) * SS - 0.5
    tile = Image.new('L', (W, W), 0)
    ImageDraw.Draw(tile).polygon(rounded_square(a, a, b, b, RADIUS * k * SS - 0.5), fill=255)
    star = Image.new('L', (W, W), 0)
    ImageDraw.Draw(star).polygon([((INSET + u * k) * SS, (INSET + v * k) * SS) for u, v in ASTERISK], fill=255)
    tile = tile.resize((SIZE, SIZE), Image.BOX)
    ink = star.resize((SIZE, SIZE), Image.BOX).point(lambda v: 255 - v)
    return Image.merge('RGBA', [ink, ink, ink, tile])


def tauri_cli() -> list:
    """The Tauri CLI, found as Node finds packages: in node_modules here or in
    a folder above, so a git worktree inside the checkout uses its packages."""
    for d in (ROOT, *ROOT.parents):
        cli = d / 'node_modules/@tauri-apps/cli/tauri.js'
        if cli.exists():
            return ['node', str(cli)]
    sys.exit('The Tauri CLI is not installed: run npm install first.')


def check() -> None:
    """Stops unless icon.icns is an icns file and each PNG is the size its
    name says. In 2.10.0 neither held: icon.icns had no icns header, and the
    four PNGs were one 256 px picture."""
    icns = HERE / 'icon.icns'
    head = icns.read_bytes()[:8]
    if head[:4] != b'icns' or int.from_bytes(head[4:], 'big') != icns.stat().st_size:
        sys.exit('icon.icns is not an icns file.')
    with Image.open(icns) as im:
        if (512, 512, 2) not in im.info['sizes']:
            sys.exit('icon.icns has no 1024 px picture.')
    for name, px in SIZES.items():
        with Image.open(HERE / name) as im:
            if im.size != (px, px):
                sys.exit(f'{name} is {im.width}x{im.height} px, not {px}x{px}.')


if __name__ == '__main__':
    master = HERE / 'app-icon.png'
    draw().save(master)
    with tempfile.TemporaryDirectory() as tmp:
        # The CLI also makes Windows Store, Android and iOS icons and an .ico.
        # The app ships none of those from here, so they stay behind.
        subprocess.run([*tauri_cli(), 'icon', str(master), '--output', tmp], check=True)
        for name in KEEP:
            shutil.copyfile(Path(tmp) / name, HERE / name)
        shutil.copyfile(Path(tmp) / '128x128@2x.png', HERE / '256x256.png')
    check()
    print('wrote', ', '.join(['app-icon.png', *KEEP, '256x256.png']))
