#!/usr/bin/env python3
"""Draws app/icon.png (512x512): the PSXForge logo shapes on a dark rounded tile.
Needs Pillow. PyInstaller turns the PNG into .ico / .icns when Pillow is installed."""
import os
from PIL import Image, ImageDraw

S = 512
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
d.rounded_rectangle([16, 16, S - 16, S - 16], radius=96, fill=(26, 29, 36, 255), outline=(60, 66, 80, 255), width=6)
c, r = S // 2, 78          # centre and shape "radius"
off = 102                  # distance of each shape from the centre
# diamond (green), circle (red), square (blue), triangle (pink): a 2x2 arrangement
x, y = c - off, c - off
d.polygon([(x, y - r), (x + r, y), (x, y + r), (x - r, y)], fill=(63, 185, 143))
x, y = c + off, c - off
d.ellipse([x - r, y - r, x + r, y + r], fill=(224, 90, 90))
x, y = c - off, c + off
d.rectangle([x - r + 8, y - r + 8, x + r - 8, y + r - 8], fill=(90, 141, 224))
x, y = c + off, c + off
d.polygon([(x, y - r), (x + r, y + r - 10), (x - r, y + r - 10)], fill=(208, 122, 214))
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "icon.png")
img.save(out)
print("wrote", out)
