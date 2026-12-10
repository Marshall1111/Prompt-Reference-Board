from PIL import Image, ImageEnhance
import numpy as np
import os

SRC = r"c:\Users\gnsfb\Downloads"
OUT = r"d:\Prompt-Reference-Board\Prompt-Reference-Board\tmp"

files = ["20261209-084648.jpg", "20261209-084653.jpg", "20261209-084656.jpg"]
regions = {
    "20261209-084648.jpg": [(60, 850, 3000, 1960), (60, 2100, 3000, 3400)],
    "20261209-084653.jpg": [(600, 850, 2900, 1850), (600, 2150, 2900, 2950)],
    "20261209-084656.jpg": [(420, 550, 1380, 1900), (420, 2250, 1380, 3450)],
}

for name in files:
    im = Image.open(os.path.join(SRC, name)).convert("RGB")
    (tx0, ty0, tx1, ty1), (bx0, by0, bx1, by1) = regions[name]
    top = im.crop((tx0, ty0, tx1, ty1))
    bot = im.crop((bx0, by0, bx1, by1))
    h = 900
    top = top.resize((int(top.width * h / top.height), h), Image.LANCZOS)
    bot = bot.resize((int(bot.width * h / bot.height), h), Image.LANCZOS)
    canvas = Image.new("RGB", (top.width + bot.width + 20, h), "white")
    canvas.paste(top, (0, 0))
    canvas.paste(bot, (top.width + 20, 0))
    out = os.path.join(OUT, "cmp_" + name.split("-")[1])
    canvas.save(out, quality=95)
    print("saved", out)

    for label, crop in (("TOP", top), ("BOTTOM", bot)):
        arr = np.asarray(crop).astype(np.float32)
        l = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
        mx = arr.max(axis=2)
        mn = arr.min(axis=2)
        sat = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1), 0)
        gy, gx = np.gradient(l)
        lap = np.abs(np.gradient(gx)[0] + np.gradient(gy)[1])
        print(f"{name} {label}: L={l.mean():.1f} std={l.std():.1f} p5={np.percentile(l,5):.1f} p95={np.percentile(l,95):.1f} Sat={sat.mean()*100:.1f}% sharp={lap.mean():.3f}")
    print()
