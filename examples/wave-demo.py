# Contoh 4 (Opsional): Skrip Python Pillow sesuai kontrak draw(img, draw, t, frame, cfg)
import math

META = {
    "title": "Gelombang Python Pillow",
    "defaultDuration": 6,
    "defaultFps": 30,
    "width": 720,
    "height": 1280,
}


def draw(img, d, t, frame, cfg):
    w = cfg["width"]
    h = cfg["height"]

    # Latar belakang gelap
    d.rectangle([0, 0, w, h], fill=(11, 15, 25, 255))

    # Gelombang sinus deterministik berbasis t
    bars = 32
    bar_w = max(4, int(w * 0.7 / bars))
    start_x = (w - bars * (bar_w + 4)) // 2
    center_y = h // 2

    for i in range(bars):
        amp = (math.sin(t * 4.0 + i * 0.35) * 0.5 + 0.5) * (h * 0.22) + 12
        x0 = start_x + i * (bar_w + 4)
        y0 = int(center_y - amp)
        y1 = int(center_y + amp)
        color = (59, 130 + int((i / bars) * 90), 246, 255)
        d.rectangle([x0, y0, x0 + bar_w, y1], fill=color)

    d.text((w * 0.1, h * 0.12), f"Python Pillow · t={t:.2f}s", fill=(241, 245, 249, 255))
