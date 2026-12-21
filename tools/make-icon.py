#!/usr/bin/env python3
"""Render the CategoryHopper app icon from its SVG sources.

The artwork is vector, so the source of truth is SVG:

  assets/CategoryHopper-icon.svg   the app icon: the rabbit mascot with its
                                   Twitch-violet headset on a Twitch-violet tile
  public/icons/mark.svg            the header mark: the same mascot as one
                                   sticker, no tile, transparent background

This script rasterises the icon SVG at 1024 px with headless Microsoft Edge
(already present on Windows, which is where the app runs) and samples it down
with Pillow, so the 16 px taskbar icon and the 512 px PWA icon cannot drift
apart. Outputs:

  assets/CategoryHopper.ico           16/32/48/256 Windows icon
  assets/CategoryHopper-256.png       256 px preview
  assets/CategoryHopper-preview.png   contact sheet at small sizes
  hopper-rs/icon-256.rgba             raw RGBA for the native window icon
  public/icons/...                    favicon, manifest and PWA icons

Run from the repo root:  python tools/make-icon.py
Needs: Pillow, and Microsoft Edge (msedge.exe) for the SVG raster.
"""

from pathlib import Path
import os
import shutil
import subprocess
import tempfile

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ICON_SVG = ROOT / "assets" / "CategoryHopper-icon.svg"
SIZE = 1024
TWITCH_PURPLE = (145, 70, 255, 255)     # #9146FF

EDGE_PATHS = [
    os.environ.get("EDGE_PATH", ""),
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Microsoft\Edge\Application\msedge.exe"),
]


def find_edge():
    for p in EDGE_PATHS:
        if p and Path(p).exists():
            return p
    raise SystemExit("Microsoft Edge (msedge.exe) was not found; set EDGE_PATH to it")


def render_svg(svg_path, size):
    """Rasterise one SVG to a transparent PNG of exactly size x size."""
    edge = find_edge()
    with tempfile.TemporaryDirectory(prefix="categoryhopper-icon-") as tmp:
        tmp_path = Path(tmp)
        shot = tmp_path / "shot.png"
        profile = tmp_path / "profile"
        uri = svg_path.resolve().as_uri()
        cmd = [
            edge, "--headless=new", "--disable-gpu", "--hide-scrollbars",
            "--default-background-color=00000000",
            f"--user-data-dir={profile}",
            f"--window-size={size},{size}",
            f"--screenshot={shot}",
            uri,
        ]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=120)
        if not shot.exists():
            raise SystemExit("headless Edge wrote no screenshot for " + str(svg_path))
        img = Image.open(shot).convert("RGBA")
        if img.size != (size, size):
            img = img.crop((0, 0, size, size))
        return img


def maskable_from(icon):
    """A full-bleed Twitch-violet square with the icon inside the safe zone."""
    base = Image.new("RGBA", (SIZE, SIZE), TWITCH_PURPLE)
    inner = int(SIZE * 0.74)
    small = icon.resize((inner, inner), Image.LANCZOS)
    off = (SIZE - inner) // 2
    base.alpha_composite(small, (off, off))
    return base


def png(img, size, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    img.resize((size, size), Image.LANCZOS).save(path, "PNG", optimize=True)


def main():
    rounded = render_svg(ICON_SVG, SIZE)
    maskable = maskable_from(rounded)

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
    sd.text((40, 372), "rabbit + Twitch-violet headset", fill=(160, 160, 170, 255), font=font)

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
