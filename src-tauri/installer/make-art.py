"""Draws the Windows installer art in this folder: the NSIS header and sidebar,
and the WiX banner and dialog picture, at the sizes each installer expects.

    python src-tauri/installer/make-art.py            writes the four .bmp files
    python src-tauri/installer/make-art.py --preview=sheet.png  also draws all four on one sheet

Needs Pillow, and node_modules for the app's font (Inter). Star is drawn from
the same numbers as src/components/Mascot/art.ts: six round arms around a
large center, the eyes cut out of the body so the background shows through.
The logo is the one the app shows beside its name, whose tile fills its
square, unlike the platform icons in src-tauri/icons. Everything is drawn 8
times larger and scaled down, for smooth edges.
"""

import math
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SS = 8

LOGO = ROOT / 'public/titlebaricon2.png'


def package(name: str) -> Path:
    """A package in node_modules, found as Node finds it: here or in a folder
    above, so a git worktree inside the checkout uses the checkout's."""
    for d in (ROOT, *ROOT.parents):
        if (d / 'node_modules' / name).is_dir():
            return d / 'node_modules' / name
    sys.exit(f'{name} is not installed: run npm install first.')


INTER = package('@fontsource/inter') / 'files/inter-latin-{}-normal.woff'

# The app's graphite, top to bottom, and its light text.
PANEL_TOP, PANEL_BOTTOM = (18, 18, 20), (28, 28, 30)
LIGHT = (237, 237, 237)

# The table's lines, in px. The installers stretch this art by the display's
# scale, 125 or 150% on many laptops, and a 1px line then comes out 1 or 2px
# wide by where it falls.
GRID_LINE = 2

# Star, in its own 64x64 units (art.ts).
ARMS = [90, 30, -30, -90, -150, 150]
ARM_LENGTH = 23
CORE = 14.6
EYES = [(27.6, 31.0), (36.4, 31.0)]
EYE_R = (2.3, 3.2)
OUTLINE_W, BODY_W = 10.8, 8.6
PEEK = 44
HANDS = [12.1, 51.9]
STAR_COLORS = {
    # body, outline (rgb, alpha)
    'white': ((237, 237, 237), ((16, 16, 18), 0.3)),
    'graphite': ((43, 43, 47), ((237, 237, 237), 0.4)),
}


def font(weight: int, px: float) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(str(INTER).format(weight), round(px * SS))


def gradient(w: int, h: int, top, bottom) -> Image.Image:
    im = Image.new('RGB', (w, h))
    px = im.load()
    for y in range(h):
        t = y / max(1, h - 1)
        c = tuple(round(a + (b - a) * t) for a, b in zip(top, bottom))
        for x in range(w):
            px[x, y] = c
    return im


def star_layer(w: int, h: int, x: float, edge: float, scale: float, angle: float,
                color: str = 'white', gaze=(0.0, 0.0)) -> Image.Image:
    """Star as an RGBA layer of w x h, peeking over a horizontal edge at y =
    edge, its middle at x, `scale` px per unit, its eyes moved by `gaze` units.
    As in the app (Star.tsx), the edge is 44 units down its 64, it leans
    `angle` degrees clockwise about the foot of its box, 20 units below the
    edge, and everything below the edge is cut away."""
    W, H = w * SS, h * SS
    k = scale * SS
    a = math.radians(angle)
    cos_a, sin_a = math.cos(a), math.sin(a)
    foot_x, foot_y = x * SS, (edge + (64 - PEEK) * scale) * SS

    def at(u: float, v: float):
        du, dv = u - 32, v - 64
        return (foot_x + (du * cos_a - dv * sin_a) * k, foot_y + (du * sin_a + dv * cos_a) * k)

    def shape(width: float, core: float) -> Image.Image:
        m = Image.new('L', (W, H), 0)
        d = ImageDraw.Draw(m)
        r = width / 2 * k
        for deg in ARMS:
            t = math.radians(deg)
            ex, ey = 32 + ARM_LENGTH * math.cos(t), 32 - ARM_LENGTH * math.sin(t)
            p0, p1 = at(32, 32), at(ex, ey)
            d.line([p0, p1], fill=255, width=round(width * k))
            for px, py in (p0, p1):
                d.ellipse([px - r, py - r, px + r, py + r], fill=255)
        px, py = at(32, 32)
        cr = core * k
        d.ellipse([px - cr, py - cr, px + cr, py + cr], fill=255)
        return m

    outline, body = shape(OUTLINE_W, CORE + 1.1), shape(BODY_W, CORE)
    cut = Image.new('L', (W, H), 0)
    d = ImageDraw.Draw(cut)
    for ex, ey in EYES:
        pts = [at(ex + gaze[0] + EYE_R[0] * math.cos(t), ey + gaze[1] + EYE_R[1] * math.sin(t))
               for t in (i / 64 * 2 * math.pi for i in range(64))]
        d.polygon(pts, fill=255)
    d.rectangle([0, round(edge * SS), W, H], fill=255)

    fill, (line, line_alpha) = STAR_COLORS[color]
    layer = Image.new('RGBA', (W, H), (*line, 0))
    rim = ImageChops.subtract(outline, body).point(lambda v: round(v * line_alpha))
    layer.putalpha(rim)
    solid = Image.new('RGBA', (W, H), (*fill, 255))
    solid.putalpha(body)
    layer = Image.alpha_composite(layer, solid)
    layer.putalpha(ImageChops.subtract(layer.getchannel('A'), cut))
    return layer.resize((w, h), Image.LANCZOS)


def hands_layer(w: int, h: int, x: float, edge: float, scale: float, color: str = 'white',
                shade: float = 0.6, ring: bool = True) -> Image.Image:
    """Star's fingertips over the edge, and their faint shadows on the surface
    below it: .star-hand and .star-shadow in index.css, at `scale` px per px.
    The hairline round each fingertip stays 1px, as on screen, unless `ring`
    is off."""
    W, H = w * SS, h * SS
    k = scale * SS
    fill, (line, line_alpha) = STAR_COLORS[color]
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    px = layer.load()
    for hx in HANDS:
        cx = (x + (hx - 32) * scale) * SS
        # The shadow: a radial fade, 14 x 5, from 1 below the edge.
        rx, ry = 7 * k, 2.5 * k
        cy = edge * SS + 3.5 * k
        for yy in range(max(0, int(cy - ry)), min(H, int(cy + ry) + 1)):
            for xx in range(max(0, int(cx - rx)), min(W, int(cx + rx) + 1)):
                r = math.hypot((xx - cx) / rx, (yy - cy) / ry)
                if r < 1:
                    px[xx, yy] = (0, 0, 0, round(255 * shade * (1 - r)))
    for hx in HANDS:
        cx = (x + (hx - 32) * scale) * SS
        top, bottom = edge * SS - 4 * k, edge * SS + 2 * k
        box = [cx - 4.5 * k, top, cx + 4.5 * k, bottom]
        pill = Image.new('L', (W, H), 0)
        ImageDraw.Draw(pill).rounded_rectangle(box, radius=3 * k, fill=255)
        solid = Image.new('RGBA', (W, H), (*fill, 255))
        solid.putalpha(pill)
        layer = Image.alpha_composite(layer, solid)
        if not ring:
            continue
        inner = Image.new('L', (W, H), 0)
        ImageDraw.Draw(inner).rounded_rectangle([box[0] + SS, box[1] + SS, box[2] - SS, box[3] - SS], radius=3 * k - SS, fill=255)
        rim = Image.new('RGBA', (W, H), (*line, 255))
        rim.putalpha(ImageChops.subtract(pill, inner).point(lambda v: round(v * line_alpha)))
        layer = Image.alpha_composite(layer, rim)
    return layer.resize((w, h), Image.LANCZOS)


def text_layer(w: int, h: int, x: float, y: float, text: str, px: float, color, weight=600) -> Image.Image:
    """Text with its left edge at x and its cap height centered on y."""
    layer = Image.new('RGBA', (w * SS, h * SS), (*color, 0))
    f = font(weight, px)
    top = f.getbbox('L')[1]
    cap = f.getbbox('L')[3] - top
    ImageDraw.Draw(layer).text((x * SS, y * SS - top - cap / 2), text, font=f, fill=(*color, 255))
    return layer.resize((w, h), Image.LANCZOS)


def logo_layer(w: int, h: int, x: float, y: float, size: float) -> Image.Image:
    """The app icon, size px square, its top-left at (x, y)."""
    layer = Image.new('RGBA', (w * SS, h * SS), (0, 0, 0, 0))
    icon = Image.open(LOGO).convert('RGBA').resize((round(size * SS),) * 2, Image.LANCZOS)
    layer.alpha_composite(icon, (round(x * SS), round(y * SS)))
    return layer.resize((w, h), Image.LANCZOS)


def lockup(im: Image.Image, x: float, y: float, tile: float, px: float, color) -> None:
    """The app icon and the name beside it, both centered on y."""
    w, h = im.size
    im.alpha_composite(logo_layer(w, h, x, y - tile / 2, tile))
    im.alpha_composite(text_layer(w, h, x + tile + tile * 0.36, y, 'LiteDB', px, color))


def card_layer(w: int, h: int, x0: float, x1: float, top: float, radius: float, fill, line,
               grid=None) -> Image.Image:
    """A card from x0 to x1 that rises from below the picture to y = top, with a
    hairline round it. `grid` draws a table on it: a header row, row and
    column hairlines, and a bar for each cell where its text would be."""
    W, H = w * SS, h * SS
    S = lambda v: round(v * SS)
    box = [S(x0), S(top), S(x1), H + S(radius) + SS]
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle(box, radius=S(radius), fill=(*line[0], 255))
    d.rounded_rectangle([box[0] + SS, box[1] + SS, box[2] - SS, box[3] - SS], radius=S(radius - 1), fill=(*fill, 255))
    # The hairline is the line color over the card's own fill.
    rim = Image.new('RGBA', (W, H), (*fill, 255))
    rim.putalpha(layer.getchannel('A'))
    tint = Image.new('RGBA', (W, H), (*line[0], round(255 * line[1])))
    ring = ImageChops.subtract(layer.getchannel('A'), _inset(W, H, box, S(radius), SS))
    tint.putalpha(ring.point(lambda v: round(v * line[1])))
    out = Image.alpha_composite(rim, tint)
    if grid:
        out = Image.alpha_composite(out, grid(W, H, S, box))
    return out.resize((w, h), Image.BOX)


def _inset(W, H, box, radius, by):
    m = Image.new('L', (W, H), 0)
    ImageDraw.Draw(m).rounded_rectangle([box[0] + by, box[1] + by, box[2] - by, box[3] - by], radius=radius - by, fill=255)
    return m


def table(header, rows, cols, row_h, head, line, bar, head_bar):
    """A grid for card_layer: column edges at `cols` px from the card's left,
    rows of row_h px, and in each cell a bar `rows[r][c]` px wide."""
    def draw(W, H, S, box):
        layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        left, top = box[0], box[1] + SS
        d.rectangle([left + SS, top, box[2] - SS, top + S(row_h) - 1], fill=head)
        edges = [0] + cols
        # Each line straddles its edge, so the bars keep their place in the cells.
        before, width = GRID_LINE // 2 * SS, GRID_LINE * SS
        for c in cols:
            x = left + S(c) - before
            d.rectangle([x, top, x + width - 1, H], fill=line)
        y = top + S(row_h)
        n = 0
        while y < H:
            d.rectangle([left + SS, y - before, box[2] - SS, y - before + width - 1], fill=line)
            y += S(row_h)
            n += 1
        for r, widths in enumerate([header] + rows):
            mid = top + S(row_h * r + row_h / 2)
            for c, bw in enumerate(widths):
                x = left + S(edges[c] + 9)
                d.rounded_rectangle([x, mid - S(2), x + S(bw), mid + S(2)], radius=S(2),
                                    fill=head_bar if r == 0 else bar)
        return layer
    return draw


def panel(w: int, h: int) -> Image.Image:
    """The dark picture beside the welcome and finish pages: the name at the
    top, and Star leaning over the top of a table, holding its edge, looking
    across at the page's text, as it peeks over the edge of a panel in the app."""
    im = gradient(w, h, PANEL_TOP, PANEL_BOTTOM).convert('RGBA')
    lockup(im, 20, 36, 26, 18, LIGHT)
    edge = h - 106
    grid = table(
        header=[8, 26, 30],
        rows=[[6, 38, 22], [7, 26, 34], [7, 44, 18], [6, 30, 28], [7, 36, 24]],
        cols=[30, 92], row_h=22,
        head=(255, 255, 255, 10), line=(255, 255, 255, 13),
        bar=(255, 255, 255, 24), head_bar=(255, 255, 255, 44),
    )
    im.alpha_composite(card_layer(w, h, 14, w + 12, edge, 8, (30, 30, 33), ((255, 255, 255), 0.11), grid))
    x, scale = 82, 2.2
    im.alpha_composite(star_layer(w, h, x, edge, scale, 8, 'white', gaze=(2.4, -1.2)))
    # Without the hairline round the fingertips: stretched to 125 or 150%, a
    # 1px ring comes out uneven, and the shadows already set the white hands
    # off the table. The strips keep it, as there it is what parts the
    # graphite fingertips from the arms.
    im.alpha_composite(hands_layer(w, h, x, edge, scale, 'white', ring=False))
    return im


def strip(w: int, h: int, x: float, look: float) -> Image.Image:
    """A white header strip with a small graphite Star leaning over the edge of
    a ledge, toward the page's title: right in NSIS, which puts this picture
    left of the title, and left in WiX, which writes the title over the left
    of the banner."""
    im = Image.new('RGBA', (w, h), (255, 255, 255, 255))
    edge, scale = h - 10, 1.1
    im.alpha_composite(card_layer(w, h, x - 42, x + 42, edge, 5, (244, 244, 246), ((0, 0, 0), 0.09)))
    im.alpha_composite(star_layer(w, h, x, edge, scale, 8 * look, 'graphite', gaze=(2.4 * look, -1.2)))
    im.alpha_composite(hands_layer(w, h, x, edge, scale, 'graphite', shade=0.3))
    return im


def build():
    dialog = Image.new('RGBA', (493, 312), (255, 255, 255, 255))
    dialog.alpha_composite(panel(164, 312))
    return {
        'nsis-header': strip(150, 57, 100, 1),
        'nsis-sidebar': panel(164, 314),
        'wix-banner': strip(493, 58, 443, -1),
        'wix-dialog': dialog,
    }


def sheet(art) -> Image.Image:
    """All four on a grey sheet, at twice the size."""
    gap = 16
    parts = list(art.values())
    out = Image.new('RGBA', (max(p.width for p in parts) + gap * 2, sum(p.height for p in parts) + gap * (len(parts) + 1)), (200, 200, 204, 255))
    y = gap
    for p in parts:
        out.alpha_composite(p, (gap, y))
        y += p.height + gap
    return out.resize((out.width * 2, out.height * 2), Image.NEAREST)


if __name__ == '__main__':
    art = build()
    for name, im in art.items():
        im.convert('RGB').save(HERE / f'{name}.bmp')
    for arg in sys.argv[1:]:
        if arg.startswith('--preview='):
            sheet(art).save(arg.split('=', 1)[1])
