"""Иконки PWA: пыльно-синий фон и белый знак ›_ (цвета из src/styles.css).

Запуск: python scripts/make_icons.py  (из папки app)
Знак лежит в центральных 60% — подходит и для maskable-иконки Android.
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

BG = (91, 127, 166)       # --header (light), #5b7fa6
ACCENT = (255, 255, 255)  # белый знак
OUT = Path(__file__).resolve().parent.parent / "public"
FONTS = [r"C:\Windows\Fonts\consolab.ttf", r"C:\Windows\Fonts\consola.ttf", "DejaVuSansMono-Bold.ttf"]


def font(size: int) -> ImageFont.FreeTypeFont:
    for f in FONTS:
        try:
            return ImageFont.truetype(f, size)
        except OSError:
            continue
    return ImageFont.load_default()


def make(size: int) -> None:
    img = Image.new("RGB", (size, size), BG)
    d = ImageDraw.Draw(img)
    text = "›_"
    f = font(int(size * 0.42))
    box = d.textbbox((0, 0), text, font=f)
    w, h = box[2] - box[0], box[3] - box[1]
    d.text(((size - w) / 2 - box[0], (size - h) / 2 - box[1]), text, font=f, fill=ACCENT)
    img.save(OUT / f"icon-{size}.png", optimize=True)


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for s in (192, 512):
        make(s)
    print("icons ->", OUT)
