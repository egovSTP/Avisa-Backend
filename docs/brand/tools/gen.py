"""Generate the Avisa logo and icon SVGs from the visual identity canvas.

Usage: py -I gen.py <InterDisplay-ExtraBold.ttf> <out_dir>
Geometry follows the canvas (104 px reference): tile radius 28, bell 56 px
(Lucide bell, stroke 2.1), dot 22 px + 4 px ring at top 17 / right 19;
wordmark Inter 800, letter-spacing -0.035em, orange dot on a dotless i.
"""
import json
import os
import sys

import uharfbuzz as hb
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

FONT, OUT = sys.argv[1], sys.argv[2]
os.makedirs(os.path.join(OUT, "svg"), exist_ok=True)

NAVY, ORANGE, INK, WHITE = "#0B2559", "#F96302", "#0F172A", "#FFFFFF"
BELL = "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"
CLAPPER = "M10.3 21a1.94 1.94 0 0 0 3.4 0"

font = TTFont(FONT)
UPM = font["head"].unitsPerEm
ASC = font["hhea"].ascent / UPM
DESC = -font["hhea"].descent / UPM
GS = font.getGlyphSet()
ORDER = font.getGlyphOrder()
hbfont = hb.Font(hb.Face(hb.Blob.from_file_path(FONT)))


def _i_dot_centre():
    """Centre (font units) of the dot contour of Inter's 'i', relative to its origin."""
    from fontTools.pens.recordingPen import DecomposingRecordingPen
    rp = DecomposingRecordingPen(GS)
    GS[font.getBestCmap()[ord("i")]].draw(rp)
    contours, cur = [], []
    for op, args in rp.value:
        cur.extend(args)
        if op in ("closePath", "endPath"):
            contours.append(cur)
            cur = []
    top = max(contours, key=lambda c: min(p[1] for p in c))
    xs, ys = [p[0] for p in top], [p[1] for p in top]
    return (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2


I_DOT = _i_dot_centre()


def f(n):
    return f"{n:.2f}".rstrip("0").rstrip(".")


def wordmark(em, x0, baseline, color, dot):
    """Outlined 'avisa' at font size em. dot=None draws a plain i (one-colour)."""
    text = "avısa" if dot else "avisa"
    buf = hb.Buffer()
    buf.add_str(text)
    buf.guess_segment_properties()
    hb.shape(hbfont, buf, {"kern": True, "liga": True})
    s = em / UPM
    ls = -0.035 * UPM
    pen_x = 0.0
    paths, xmin, xmax, ymin, ymax = [], None, None, 0.0, 0.0
    dot_svg = ""
    for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
        name = ORDER[info.codepoint]
        gx = pen_x + pos.x_offset
        sp = SVGPathPen(GS)
        GS[name].draw(TransformPen(sp, (s, 0, 0, -s, x0 + gx * s, baseline)))
        paths.append(sp.getCommands())
        bp = BoundsPen(GS)
        GS[name].draw(bp)
        if bp.bounds:
            bx0, by0, bx1, by1 = bp.bounds
            gx0, gx1 = x0 + (gx + bx0) * s, x0 + (gx + bx1) * s
            xmin = gx0 if xmin is None else min(xmin, gx0)
            xmax = gx1 if xmax is None else max(xmax, gx1)
            ymin = min(ymin, baseline - by1 * s)
            ymax = max(ymax, baseline - by0 * s)
        if dot and name in ("dotlessi", "uni0131"):
            # The orange dot takes the place of Inter's own i dot: same centre,
            # canvas size (21px at 104px).
            _, iy = I_DOT
            cx = x0 + (gx + (bx0 + bx1) / 2) * s  # over the stem of the dotless i
            r = 10.5 / 104 * em
            cy = baseline - iy * s
            dot_svg = f'<circle cx="{f(cx)}" cy="{f(cy)}" r="{f(r)}" fill="{dot}"/>'
            ymin = min(ymin, cy - r)
        pen_x += pos.x_advance + ls
    body = f'<path fill="{color}" d="{" ".join(paths)}"/>' + dot_svg
    return body, (xmin, ymin, xmax, ymax)


def bell(x, y, size, color, stroke, clapper=True):
    k = size / 24
    d = BELL + (" " + CLAPPER if clapper else "")
    return (f'<path transform="translate({f(x)} {f(y)}) scale({f(k)})" d="{d}" fill="none" '
            f'stroke="{color}" stroke-width="{stroke}" stroke-linecap="round" stroke-linejoin="round"/>')


def symbol(x, y, t, tile, glyph, dot, ring, radius=True, scale=1.0):
    """The app symbol in a t-by-t box. scale shrinks the bell+dot (maskable safe zone)."""
    u = t / 104
    out = []
    if tile:
        rx = f' rx="{f(28 * u)}"' if radius else ""
        out.append(f'<rect x="{f(x)}" y="{f(y)}" width="{f(t)}" height="{f(t)}"{rx} fill="{tile}"/>')
    c = 52 * u
    def p(v):  # map a 104-grid coordinate through the content scale
        return c + (v * u - c) * scale
    bs = 56 * u * scale
    out.append(bell(x + p(24), y + p(24), bs, glyph, 2.1))
    out.append(f'<circle cx="{f(x + p(70))}" cy="{f(y + p(32))}" r="{f(15 * u * scale)}" fill="{ring}"/>')
    out.append(f'<circle cx="{f(x + p(70))}" cy="{f(y + p(32))}" r="{f(11 * u * scale)}" fill="{dot}"/>')
    return "".join(out)


def svg(w, h, body, title):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{f(w)}" height="{f(h)}" '
            f'viewBox="0 0 {f(w)} {f(h)}" role="img" aria-label="{title}"><title>{title}</title>{body}</svg>\n')


def write(name, content):
    with open(os.path.join(OUT, "svg", name), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(content)


EM = 104  # reference size from the canvas
VARIANTS = {
    # name: tile, bell, dot, ring, word colour, word dot
    "": (NAVY, WHITE, ORANGE, NAVY, NAVY, ORANGE),
    "-inverse": (WHITE, NAVY, ORANGE, WHITE, WHITE, ORANGE),
    "-mono": (INK, WHITE, WHITE, INK, INK, None),
    "-mono-white": (WHITE, INK, INK, WHITE, WHITE, None),
}

for suffix, (tile, glyph, dot, ring, wc, wdot) in VARIANTS.items():
    label = {"": "", "-inverse": " (fundo escuro)", "-mono": " (uma cor)",
             "-mono-white": " (uma cor, branco)"}[suffix]

    # Horizontal lockup: tile, 26px gap, wordmark; tile centred on the line box.
    _, (bx0, by0, bx1, by1) = wordmark(EM, 0, 0, wc, wdot)
    line_mid = (DESC - ASC) / 2 * EM          # relative to baseline
    top = min(by0, line_mid - 52)
    bottom = max(by1, line_mid + 52)
    baseline = -top
    wx = 104 + 26 - bx0
    word, _ = wordmark(EM, wx, baseline, wc, wdot)
    sym = symbol(0, baseline + line_mid - 52, 104, tile, glyph, dot, ring)
    w = wx + bx1
    write(f"avisa-logo{suffix}.svg", svg(w, bottom - top, sym + word, "Avisa" + label))

    # Wordmark alone, trimmed.
    word, _ = wordmark(EM, -bx0, -by0, wc, wdot)
    write(f"avisa-wordmark{suffix}.svg", svg(bx1 - bx0, by1 - by0, word, "Avisa" + label))

    # Symbol alone (rounded tile).
    write(f"avisa-symbol{suffix}.svg", svg(104, 104, symbol(0, 0, 104, tile, glyph, dot, ring), "Avisa" + label))

# Small favicon (canvas 36px version): no clapper, heavier stroke, no ring.
fav = ('<rect width="36" height="36" rx="9" fill="#0B2559"/>'
       + bell(8, 8, 20, WHITE, 2.6, clapper=False)
       + f'<circle cx="25.5" cy="10.5" r="4.5" fill="{ORANGE}"/>')
write("favicon.svg", svg(36, 36, fav, "Avisa"))

# Below 24px only the bell remains (canvas rule).
tiny = bell(1, 1.5, 14, NAVY, 2.8, clapper=False) + f'<circle cx="12.4" cy="4" r="3" fill="{ORANGE}"/>'
write("avisa-bell-16.svg", svg(16, 16, tiny, "Avisa"))

# Full-bleed squares for platforms that apply their own mask.
write("app-icon-square.svg", svg(104, 104, symbol(0, 0, 104, NAVY, WHITE, ORANGE, NAVY, radius=False), "Avisa"))
write("app-icon-maskable.svg", svg(104, 104, symbol(0, 0, 104, NAVY, WHITE, ORANGE, NAVY, radius=False, scale=0.8), "Avisa"))

# Render list for the PNG step: (svg, png, width).
renders = [
    ("favicon.svg", "png/favicon-32.png", 32),
    ("favicon.svg", "png/favicon-48.png", 48),
    ("avisa-bell-16.svg", "png/favicon-16.png", 16),
    ("app-icon-square.svg", "png/apple-touch-icon.png", 180),
    ("avisa-symbol.svg", "png/icon-192.png", 192),
    ("avisa-symbol.svg", "png/icon-512.png", 512),
    ("app-icon-maskable.svg", "png/icon-maskable-512.png", 512),
    ("app-icon-square.svg", "png/app-store-1024.png", 1024),
    ("avisa-symbol.svg", "png/avisa-symbol-256.png", 256),
    ("avisa-symbol-inverse.svg", "png/avisa-symbol-inverse-256.png", 256),
]
for v in VARIANTS:
    for h in (48, 96, 192):
        renders.append((f"avisa-logo{v}.svg", f"png/avisa-logo{v}-h{h}.png", -h))
with open(os.path.join(OUT, "renders.json"), "w") as fh:
    json.dump(renders, fh)
print("svg done")
