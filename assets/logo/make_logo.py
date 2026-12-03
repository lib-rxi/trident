import sys, numpy as np
from PIL import Image, ImageDraw, ImageFilter
src, out = sys.argv[1], sys.argv[2]
im = Image.open(src).convert('L')
a = np.asarray(im).astype(float)
dark = a < 190
ys, xs = np.where(dark)
fx0, fx1, fy0, fy1 = xs.min(), xs.max(), ys.min(), ys.max()   # outer frame
print('frame', fx0, fy0, fx1, fy1)
pad = 70
inner = dark[fy0+pad:fy1-pad, fx0+pad:fx1-pad]
iy, ix = np.where(inner)
gx0, gx1 = ix.min()+fx0+pad, ix.max()+fx0+pad
gy0, gy1 = iy.min()+fy0+pad, iy.max()+fy0+pad
print('glyph', gx0, gy0, gx1, gy1)
m = 6
g = a[gy0-m:gy1+m+1, gx0-m:gx1+m+1]
bg = np.percentile(g, 90); fg = np.percentile(g, 1)
alpha = np.clip(((bg - g) / (bg - fg) - 0.18) / 0.72, 0, 1)
glyph = Image.fromarray((alpha*255).astype('uint8'))

def colored(alpha_img, rgb):
    o = Image.new('RGBA', alpha_img.size, rgb + (0,))
    o.putalpha(alpha_img)
    return o

def icon(size, bg_rgb, fg_rgb, border=None, scale=0.62, radius=0.22):
    S = size * 4
    base = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(base)
    r = int(S * radius)
    d.rounded_rectangle([0, 0, S-1, S-1], r, fill=bg_rgb + (255,), outline=(border + (255,)) if border else None, width=max(1, S//128) if border else 0)
    gw = int(S * scale)
    gh = int(gw * glyph.height / glyph.width)
    gl = glyph.resize((gw, gh), Image.LANCZOS)
    base.alpha_composite(colored(gl, fg_rgb), ((S-gw)//2, (S-gh)//2))
    return base.resize((size, size), Image.LANCZOS)

icon(1024, (17, 18, 19), (236, 236, 239), border=(46, 47, 52)).save(f'{out}/trident-logo-dark.png')
icon(1024, (0, 0, 0), (255, 255, 255)).save(f'{out}/trident-logo-black.png')
# Square full-bleed source for OS icon generation (macOS applies its own mask).
icon(1024, (17, 18, 19), (236, 236, 239), border=None, scale=0.56, radius=0.0).save(f'{out}/app-icon-source.png')
# Glyph only, for UI use.
gw = 512; gh = int(gw * glyph.height / glyph.width)
colored(glyph.resize((gw, gh), Image.LANCZOS), (236, 236, 239)).save(f'{out}/trident-mark-light.png')
colored(glyph.resize((gw, gh), Image.LANCZOS), (17, 18, 19)).save(f'{out}/trident-mark-dark.png')
print('ok')
