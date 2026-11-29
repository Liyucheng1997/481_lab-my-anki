"""生成 PWA / iOS 主屏幕图标：蓝底 + 两张叠放的白色卡片。"""
import os
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public")
S = 1024
img = Image.new("RGB", (S, S), "#0071e3")

def card(angle, fill, offset):
    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle((300, 230, 724, 794), radius=64, fill=fill)
    return layer.rotate(angle, resample=Image.BICUBIC, center=(512, 512), translate=offset)

img.paste(card(14, (255, 255, 255, 120), (60, 10)), (0, 0), card(14, (255, 255, 255, 120), (60, 10)))
front = card(-6, (255, 255, 255, 255), (-20, 0))
d = ImageDraw.Draw(front)
img.paste(front, (0, 0), front)
text = Image.new("RGBA", (S, S), (0, 0, 0, 0))
font = ImageFont.truetype(r"C:\Windows\Fonts\segoeuib.ttf", 330)
ImageDraw.Draw(text).text((512, 500), "A", font=font, fill="#0071e3", anchor="mm")
text = text.rotate(-6, resample=Image.BICUBIC, center=(512, 512), translate=(-20, 0))
img.paste(text, (0, 0), text)
for size in (180, 192, 512):
    img.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, f"icon-{size}.png"))
print("ok")
