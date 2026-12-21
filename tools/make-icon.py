#!/usr/bin/env python3
"""Draw the CategoryHopper icon: a hopping rabbit and the Twitch glitch mark.

One source drawing is rendered at 1024 px and then sampled down, so the 16 px
taskbar icon and the 512 px PWA icon cannot drift apart. Outputs:

  assets/CategoryHopper.ico           16/32/48/256 Windows icon
  assets/CategoryHopper-256.png       256 px preview
  assets/CategoryHopper-preview.png   contact sheet at small sizes
  hopper-rs/icon-256.rgba             raw RGBA for the native window icon
  public/icons/...                    favicon, manifest and PWA icons
  public/icons/mark-white.png         the same rabbit + mark in white on a
                                      transparent background, for the header
                                      (the title bar colour shows behind it)

Run from the repo root:  python tools/make-icon.py
"""

from pathlib import Path
import shutil

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SIZE = 1024
TWITCH_PURPLE = (145, 70, 255, 255)     # #9146FF
WHITE = (255, 255, 255, 255)
DEEP_PURPLE = (68, 24, 150, 255)


def ellipse(draw, box, fill=WHITE):
    draw.ellipse(box, fill=fill)


def limb(draw, start, end, width, fill=WHITE):
    """A round-ended limb: a thick stroke plus a circle at each end."""
    draw.line([start, end], fill=fill, width=width)
    r = width // 2
    for x, y in (start, end):
        draw.ellipse((x - r, y - r, x + r, y + r), fill=fill)


def draw_mark(size, rounded=True, inset=0.0, tile=True):
    """Draw the white rabbit + glitch mark at 1024 px.

    tile=True draws the purple tile behind the mark, as the app icon has it.
    tile=False leaves the background transparent and cuts the accents (inner
    ear, eye, the Twitch mark's eye slots) out to nothing, so the header logo
    is pure white over whatever colour the title bar has."""
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    if tile:
        if rounded:
            d.rounded_rectangle((24, 24, SIZE - 24, SIZE - 24), radius=205, fill=TWITCH_PURPLE)
        else:
            d.rectangle((0, 0, SIZE, SIZE), fill=TWITCH_PURPLE)
    accent = TWITCH_PURPLE if tile else (0, 0, 0, 0)

    # The whole mark is drawn in a 1024 square; a maskable icon scales it into
    # the central safe zone, keeping the same artwork.
    if inset > 0:
        inner = draw_mark(SIZE, rounded=False, inset=0.0)
        scale = 1.0 - inset * 2
        small = inner.resize((int(SIZE * scale), int(SIZE * scale)), Image.LANCZOS)
        base = Image.new("RGBA", (SIZE, SIZE), TWITCH_PURPLE)
        off = (SIZE - small.width) // 2
        base.alpha_composite(small, (off, off))
        return base

    # ---- rabbit, leaping to the right ----------------------------------
    # tail + hindquarters
    ellipse(d, (176, 496, 310, 630))
    ellipse(d, (262, 500, 520, 748))
    # body and chest
    ellipse(d, (352, 438, 680, 640))
    ellipse(d, (548, 404, 706, 610))
    # head and muzzle
    ellipse(d, (598, 342, 776, 502))
    ellipse(d, (706, 392, 808, 466))
    # ears, swept back
    limb(d, (626, 384), (493, 180), 62)
    limb(d, (674, 374), (585, 148), 60)
    # inner-ear accents, visible at 48 px and up
    limb(d, (616, 356), (505, 197), 19, accent)
    limb(d, (660, 350), (592, 173), 18, accent)
    # front legs, stretched forward
    limb(d, (638, 548), (860, 622), 48)
    limb(d, (626, 584), (806, 706), 44)
    # hind legs, stretched back
    limb(d, (390, 634), (182, 716), 55)
    limb(d, (408, 676), (258, 792), 48)
    # eye
    ellipse(d, (686, 394, 714, 422), DEEP_PURPLE if tile else accent)

    # ---- Twitch glitch mark, upper right --------------------------------
    # A filled speech-bubble silhouette with the two eye slots cut back to
    # purple. It reads as the Twitch mark without needing an outline.
    d.polygon([
        (742, 128), (926, 128), (952, 154), (952, 292), (914, 328),
        (858, 328), (858, 366), (816, 328), (742, 328), (716, 300),
        (716, 154),
    ], fill=WHITE)
    d.rounded_rectangle((786, 180, 810, 276), radius=10, fill=accent)
    d.rounded_rectangle((858, 180, 882, 276), radius=10, fill=accent)

    return img


def png(img, size, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    img.resize((size, size), Image.LANCZOS).save(path, "PNG", optimize=True)


def main():
    rounded = draw_mark(SIZE, rounded=True)
    maskable = draw_mark(SIZE, rounded=False, inset=0.13)

    assets = ROOT / "assets"
    assets.mkdir(parents=True, exist_ok=True)
    png(rounded, 256, assets / "CategoryHopper-256.png")

    ico_path = assets / "CategoryHopper.ico"
    rounded.save(ico_path, format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (256, 256)])

    # Raw RGBA for tao::window::Icon (256x256, row-major, straight alpha).
    ico_rgba = rounded.resize((256, 256), Image.LANCZOS).convert("RGBA")
    (ROOT / "hopper-rs" / "icon-256.rgba").write_bytes(ico_rgba.tobytes())

    icons = ROOT / "public" / "icons"
    png(rounded, 512, icons / "icon-512.png")
    png(rounded, 192, icons / "icon-192.png")
    png(rounded, 48, icons / "icon-48.png")
    png(maskable, 512, icons / "maskable-512.png")
    png(maskable, 192, icons / "maskable-192.png")
    shutil.copyfile(ico_path, icons / "icon.ico")

    # Header logo: same rabbit and mark in white, no tile and no colour behind
    # it. 256 px is plenty for a 32 px header image at 4x pixel density.
    plain = draw_mark(SIZE, rounded=False, tile=False)
    png(plain, 256, icons / "mark-white.png")

    # Contact sheet: 256 at full size, then the small sizes at actual size and
    # next to a 4x nearest-neighbour enlargement so each pixel is visible.
    sheet = Image.new("RGBA", (980, 470), (18, 18, 20, 255))
    sd = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 18)
    except OSError:
        font = ImageFont.load_default()
    big = rounded.resize((256, 256), Image.LANCZOS)
    sheet.alpha_composite(big, (40, 100))
    sd.text((40, 56), "CategoryHopper 256 px", fill=(235, 235, 240, 255), font=font)
    sd.text((40, 372), "rabbit + Twitch glitch mark", fill=(160, 160, 170, 255), font=font)

    x = 380
    for s in (48, 32, 16):
        icon = rounded.resize((s, s), Image.LANCZOS)
        small = icon.resize((s * 4, s * 4), Image.NEAREST)
        sheet.alpha_composite(icon, (x, 104))
        sheet.alpha_composite(small, (x, 190))
        sd.text((x, 56), f"{s} px actual + 4x", fill=(235, 235, 240, 255), font=font)
        x += max(170, s * 4 + 60)
    sheet.convert("RGB").save(assets / "CategoryHopper-preview.png", "PNG", optimize=True)

    print("icon written: " + str(ico_path))
    print("preview:      " + str(assets / "CategoryHopper-preview.png"))
    print("window RGBA:  " + str(ROOT / "hopper-rs" / "icon-256.rgba"))


if __name__ == "__main__":
    main()
