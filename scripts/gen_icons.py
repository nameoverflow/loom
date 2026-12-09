#!/usr/bin/env python3
"""Rasterize Loom's flat vector SVG icons into iOS AppIcon.appiconset and Web/PWA PNGs."""
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
SVG_DIR = ROOT / "ios" / "assets"
APPICON_DIR = ROOT / "ios" / "Assets.xcassets" / "AppIcon.appiconset"
WEB_DIR = ROOT / "ui" / "web"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def render_svg_1024(svg_path: Path, png_path: Path) -> None:
    png_path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            CHROME,
            "--headless=new",
            "--disable-gpu",
            f"--screenshot={png_path}",
            "--window-size=1024,1024",
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            f"file://{svg_path.resolve()}",
        ],
        check=True,
        stderr=subprocess.DEVNULL,
    )


def resize_png(src: Path, dst: Path, size: int) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)
    subprocess.run(
        ["sips", "-z", str(size), str(size), str(dst)],
        check=True,
        stdout=subprocess.DEVNULL,
    )


def main() -> None:
    if not Path(CHROME).exists():
        sys.exit(f"Chrome binary not found at {CHROME}")

    masters = [
        (SVG_DIR / "loom-icon.svg", APPICON_DIR / "AppIcon-Default.png"),
        (SVG_DIR / "loom-icon-dark.svg", APPICON_DIR / "AppIcon-Dark.png"),
        (SVG_DIR / "loom-icon-tinted.svg", APPICON_DIR / "AppIcon-Tinted.png"),
    ]
    for svg_p, png_p in masters:
        render_svg_1024(svg_p, png_p)
        print(f"Rendered {png_p.relative_to(ROOT)} (1024x1024)")

    default_master = APPICON_DIR / "AppIcon-Default.png"
    for name, sz in [
        ("apple-touch-icon.png", 180),
        ("icon-192.png", 192),
        ("icon-512.png", 512),
    ]:
        out = WEB_DIR / name
        resize_png(default_master, out, sz)
        print(f"Resized {out.relative_to(ROOT)} ({sz}x{sz})")


if __name__ == "__main__":
    main()
