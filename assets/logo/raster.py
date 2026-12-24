"""Generate platform icons from the Higgsfield vector symbol (Pillow required).

Only the graphic symbol is rasterized; the app's lettering stays unchanged.
Curves are sampled before supersampling, including Recraft's cubic paths.
Run from any directory: python3 assets/logo/raster.py.
"""
import os
import re
import sys
from pathlib import Path
from PIL import Image, ImageDraw

SP = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.dirname(SP)  # assets/
os.makedirs(OUT, exist_ok=True)

GROUND = (11, 11, 18)          # #0B0B12
SVG = open(os.path.join(SP, 'airchat-mark.svg'), encoding='utf-8').read()
G_FROM, G_TO = (0xA5, 0x94, 0xFF), (0x6A, 0x56, 0xEE)
G1 = (float(re.search(r'x1="([\d.]+)"', SVG)[1]), float(re.search(r'y1="([\d.]+)"', SVG)[1]))
G2 = (float(re.search(r'x2="([\d.]+)"', SVG)[1]), float(re.search(r'y2="([\d.]+)"', SVG)[1]))
VIEW = float(re.search(r'viewBox="0 0 (\d+)', SVG)[1])
PATHS = re.findall(r'<path d="([^"]+)"', SVG)

# Габарит чернил: марка кадрируется по нему, а не по полям файла.
INK = (46.08, 81.571, 465.92, 430.429)
CENTER = ((INK[0] + INK[2]) / 2, (INK[1] + INK[3]) / 2)
SPAN = max(INK[2] - INK[0], INK[3] - INK[1])


def contours(d, steps=48):
    """Подконтуры `d` как списки точек. Команды: M, L, H, V, Q, C, Z."""
    tokens = re.findall(r'[A-Za-z]|-?\d+(?:\.\d+)?', d)
    subs, pts, cur, start, cmd, i = [], [], None, None, None, 0
    def num():
        nonlocal i
        i += 1
        return float(tokens[i - 1])
    while i < len(tokens):
        if tokens[i].isalpha():
            cmd = tokens[i]
            i += 1
        if cmd == 'Z':
            if pts:
                subs.append(pts)
                pts = []
            cur = start
            if i < len(tokens) and not tokens[i].isalpha():
                cmd = 'L'
            else:
                continue
        if cmd == 'M':
            cur = start = (num(), num())
            pts.append(cur)
            cmd = 'L'
        elif cmd == 'L':
            cur = (num(), num())
            pts.append(cur)
        elif cmd == 'H':
            cur = (num(), cur[1])
            pts.append(cur)
        elif cmd == 'V':
            cur = (cur[0], num())
            pts.append(cur)
        elif cmd == 'Q':
            cx, cy, ex, ey = num(), num(), num(), num()
            x0, y0 = cur
            for k in range(1, steps + 1):
                t = k / steps
                pts.append(((1 - t) ** 2 * x0 + 2 * (1 - t) * t * cx + t * t * ex,
                            (1 - t) ** 2 * y0 + 2 * (1 - t) * t * cy + t * t * ey))
            cur = (ex, ey)
        elif cmd == 'C':
            cx1, cy1, cx2, cy2, ex, ey = (num() for _ in range(6))
            x0, y0 = cur
            for k in range(1, steps + 1):
                t = k / steps
                u = 1 - t
                pts.append((u**3*x0 + 3*u*u*t*cx1 + 3*u*t*t*cx2 + t**3*ex,
                            u**3*y0 + 3*u*u*t*cy1 + 3*u*t*t*cy2 + t**3*ey))
            cur = (ex, ey)
        else:
            raise ValueError('неизвестная команда контура: %r' % cmd)
    if pts:
        subs.append(pts)
    return subs


def place(n, scale):
    """Преобразование координат SVG в пиксели буфера n×n."""
    f = n * scale / SPAN
    return lambda p: (n / 2 + (p[0] - CENTER[0]) * f, n / 2 + (p[1] - CENTER[1]) * f)


def build_mask(n, scale):
    P = place(n, scale)
    m = Image.new("L", (n, n), 0)
    d = ImageDraw.Draw(m)
    for path in PATHS:
        for k, sub in enumerate(contours(path)):
            d.polygon([P(p) for p in sub], fill=0 if k % 2 else 255)
    return m


def gradient(n, scale):
    P = place(n, scale)
    ax, ay = P(G1)
    bx, by = P(G2)
    dx, dy = bx - ax, by - ay
    den = dx * dx + dy * dy
    img = Image.new("RGB", (n, n))
    px = img.load()
    for y in range(n):
        wy = (y - ay) * dy
        for x in range(n):
            t = ((x - ax) * dx + wy) / den
            t = 0.0 if t < 0 else (1.0 if t > 1 else t)
            px[x, y] = (round(G_FROM[0] + (G_TO[0] - G_FROM[0]) * t),
                        round(G_FROM[1] + (G_TO[1] - G_FROM[1]) * t),
                        round(G_FROM[2] + (G_TO[2] - G_FROM[2]) * t))
    return img


def render(name, size, scale, bg=None, flat=None, ss=4, output_dir=OUT):
    n = size * ss
    if scale <= 0:
        img = Image.new("RGBA", (size, size), bg + (255,))
        img.save(os.path.join(output_dir, name + ".png"))
        return
    mask = build_mask(n, scale).resize((size, size), Image.LANCZOS)
    fill = (Image.new("RGB", (size, size), flat) if flat
            else gradient(size, scale))
    img = Image.new("RGBA", (size, size), (bg + (255,)) if bg else (0, 0, 0, 0))
    img.paste(fill.convert("RGBA"), (0, 0), mask)
    if bg:
        img = img.convert("RGB")  # Store icons must have no alpha channel.
    target = os.path.join(output_dir, name + ".png")
    img.save(target)
    print(name, size, os.path.getsize(target))


# Static glass artwork for launcher surfaces; flat vector for content/notifications.
# Full-source framing keeps the key inside adaptive/PWA safe zones.
PUBLIC = os.path.join(OUT, '..', 'public')
Path(PUBLIC, 'brand-wordmark.svg').write_bytes(Path(SP, 'airchat-wordmark.svg').read_bytes())
glass = Image.open(os.path.join(SP, 'glass-key-source.png')).convert('RGB')
icon = glass.crop((240, 270, 1775, 1805)).resize((1024, 1024), Image.Resampling.LANCZOS)
icon.save(os.path.join(OUT, 'icon.png'))
# One flattened foreground avoids duplicating the key across parallax layers.
glass.resize((1024, 1024), Image.Resampling.LANCZOS).convert('RGBA').save(os.path.join(OUT, 'android-icon-foreground.png'))
Image.new('RGB', (1024, 1024), (219, 219, 244)).save(os.path.join(OUT, 'android-icon-background.png'))
render("android-icon-monochrome", 1024, 0.43, flat=(0, 0, 0))
render("splash-icon", 1024, 0.58)
render("favicon", 196, 0.70, bg=GROUND, ss=8)
render("logo/airchat-mark", 512, 0.94, ss=6)
for size in (180, 192, 512):
    icon.resize((size, size), Image.Resampling.LANCZOS).save(os.path.join(PUBLIC, f'icon-{size}.png'))
glass.resize((512, 512), Image.Resampling.LANCZOS).save(os.path.join(PUBLIC, 'icon-maskable-512.png'))
Image.open(os.path.join(OUT, 'favicon.png')).convert('RGB').save(os.path.join(PUBLIC, 'favicon.ico'), sizes=[(16, 16), (32, 32), (48, 48)])

if '--sync-native' in sys.argv:
    # Refresh existing generated projects without running a destructive prebuild.
    root = Path(OUT).parent
    images = root / 'ios/airchat/Images.xcassets'
    app_icon = images / 'AppIcon.appiconset/App-Icon-1024x1024@1x.png'
    if app_icon.exists():
        icon.save(app_icon)
    splash = Image.open(Path(OUT) / 'splash-icon.png')
    for path in (images / 'SplashScreenLegacy.imageset').glob('*.png'):
        with Image.open(path) as old:
            size = old.size
        splash.resize(size, Image.Resampling.LANCZOS).save(path)
    res = root / 'android/app/src/main/res'
    sources = {
        'ic_launcher': icon,
        'ic_launcher_foreground': Image.open(Path(OUT) / 'android-icon-foreground.png'),
        'ic_launcher_background': Image.open(Path(OUT) / 'android-icon-background.png'),
        'ic_launcher_monochrome': Image.open(Path(OUT) / 'android-icon-monochrome.png'),
    }
    for path in res.glob('mipmap-*/*.webp'):
        key = path.stem
        if key not in sources and key != 'ic_launcher_round':
            continue
        with Image.open(path) as old:
            size = old.size
        image = sources.get(key, icon).resize(size, Image.Resampling.LANCZOS)
        if key == 'ic_launcher_round':
            mask = Image.new('L', size, 0)
            ImageDraw.Draw(mask).ellipse((0, 0, size[0] - 1, size[1] - 1), fill=255)
            image = image.convert('RGBA')
            image.putalpha(mask)
        image.save(path, lossless=True)
    for path in res.glob('drawable-*/splashscreen_logo.png'):
        with Image.open(path) as old:
            size = old.size
        splash.resize(size, Image.Resampling.LANCZOS).save(path)
    notification = res / 'drawable/ic_notification.xml'
    if notification.parent.exists():
        notification.write_bytes((Path(OUT) / 'android/res/drawable/ic_notification.xml').read_bytes())
