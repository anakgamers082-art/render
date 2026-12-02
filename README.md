# Render Studio

Web tools lokal untuk merender kode **JavaScript (Canvas)**, **Python**, maupun paket **ZIP** menjadi video **MP4 (H.264 + AAC)** secara langsung menggunakan **Node.js + FFmpeg**, dirancang khusus agar ringan dan berjalan mulus di **Termux (Android)** maupun Linux/desktop tanpa Chromium, Puppeteer, atau build step frontend.

---

## 1. Instalasi di Termux (Android)

Jalankan perintah berikut di Termux secara berurutan:

```bash
# 1. Perbarui daftar paket
pkg update && pkg upgrade -y

# 2. Pasang Node.js LTS, FFmpeg (sudah termasuk ffprobe), dan utilitas dasar
pkg install -y nodejs-lts ffmpeg

# (Opsional) Jika ingin memakai fitur skrip Python + Pillow:
pkg install -y python libjpeg-turbo zlib
pip install pillow

# 3. Masuk ke folder proyek dan pasang dependensi Node.js
cd render-studio
npm install
```

### Menjalankan Server

```bash
node server.js
```

Atau dengan port/PIN khusus:

```bash
PORT=3000 RENDER_PIN=1234 node server.js
```

Saat server menyala, alamat IP lokal perangkat otomatis dicetak di terminal, misalnya:
- Lokal di HP yang sama: `http://localhost:3000`
- Dari perangkat lain di Wi-Fi / hotspot yang sama: `http://192.168.1.15:3000`

Untuk mengecek IP perangkat secara manual di Termux:

```bash
ifconfig
# atau
ip addr show wlan0
```

---

## 2. Alur Penggunaan

1. Buka `http://IP-PERANGKAT:3000` dari browser HP atau laptop.
2. Di tab **Upload**, seret/pilih file `.js`, `.py`, atau `.zip` (atau klik **Muat Contoh** untuk mencoba contoh bawaan), atau gunakan tab **Tempel Kode** / **Dari Perpustakaan**.
3. Klik **Analisa Skrip**. Alat akan memeriksa pola berbahaya, melakukan *dry-run* frame awal/tengah/akhir, mengukur kecepatan render (`ms/frame`), serta mendeteksi audio secara otomatis.
4. Atur **Ukuran**, **FPS**, **Kualitas**, **Durasi**, dan **Audio (opsional)**. Setelan terakhir otomatis tersimpan di browser.
5. Gunakan panel **Preview** untuk menggeser frame tunggal maupun membuat klip MP4 pendek (360p · 15fps) lengkap dengan audio jika tersedia.
6. Tekan **Mulai Render MP4** untuk melihat progress *real-time*. Setelah selesai, video masuk ke halaman **Galeri** untuk diputar, diunduh, dihapus, atau dirender ulang.

---

## 3. Kontrak Skrip

Prinsip utama: gambar frame secara **deterministik berdasarkan waktu `t` (detik)** atau nomor `frame`, bukan `setTimeout` / `Date.now()`.

### A. JavaScript (CommonJS atau ESM)

```js
module.exports = {
  // Semua field meta bersifat opsional
  meta: {
    title: 'Judul Video',
    defaultDuration: 10,
    defaultFps: 30,
    width: 1080,
    height: 1920,
    audio: 'assets/lagu.mp3',
  },

  // Opsional: dipanggil sekali sebelum loop render (muat font / gambar)
  async setup(ctx, cfg) {
    // cfg.helpers.registerFont('assets/font.ttf', 'NamaFont');
    // const img = await cfg.helpers.loadImage('assets/logo.png');
  },

  // Wajib: menggambar 1 frame penuh
  draw(ctx, t, frame, cfg) {
    // ctx = CanvasRenderingContext2D (@napi-rs/canvas)
    // t = detik saat ini (0, 0.033, ...)
    // frame = nomor frame mulai dari 0
    // cfg = { width, height, fps, duration, totalFrames, assetsDir, helpers }
  },
};
```

Format **ESM** (`export const meta = ...; export async function setup(...) {} export function draw(...) {}` atau `export default { ... }`) juga didukung.

### B. Python

**Cara 1 — Kontrak Pillow (mendukung preview frame & klip penuh):**

```python
META = {
    "title": "Contoh Python",
    "defaultDuration": 6,
    "defaultFps": 30,
    "width": 720,
    "height": 1280,
}

def setup(cfg):
    pass  # opsional

def draw(img, draw, t, frame, cfg):
    # img = PIL.Image (RGBA), draw = PIL.ImageDraw
    draw.rectangle([0, 0, cfg["width"], cfg["height"]], fill=(15, 23, 42, 255))
```

**Cara 2 — CLI Raw RGBA Stdout:**
Skrip Python menerima argumen `--width --height --fps --duration` dan menulis frame mentah RGBA (`width * height * 4` byte per frame) ke `sys.stdout.buffer`.

### C. Paket ZIP

Struktur ZIP yang disarankan:
```text
proyek-saya.zip
├─ manifest.json
├─ main.js (atau index.js / main.py)
└─ assets/
   ├─ audio.mp3
   ├─ font.ttf
   └─ gambar.png
```

Contoh `manifest.json`:
```json
{
  "entry": "main.js",
  "language": "js",
  "title": "Video Lirik",
  "duration": 10,
  "fps": 30,
  "width": 1080,
  "height": 1920,
  "audio": "assets/audio.mp3"
}
```
Jika `manifest.json` tidak ada, Render Studio mencari otomatis `main.js`, `index.js`, atau `main.py`, serta file audio pertama di folder `assets/`.

Cara membuat `lyric-with-audio.zip` sendiri dari folder contoh:
```bash
cd examples/lyric-with-audio
zip -r ../lyric-with-audio.zip .
```

### D. Mode Legacy
Skrip yang menulis video sendiri via FFmpeg dengan memanfaatkan variabel environment `OUTPUT_PATH`, `WIDTH`, `HEIGHT`, `FPS`, `DURATION`, dan `ASSETS_DIR` (atau menandai `// @legacy` / `meta.legacy = true`) akan dijalankan pada **Mode Legacy (tanpa preview frame)**. Jika ada audio aktif dan video output belum memiliki suara, audio akan digabungkan di tahap akhir.

---

## 4. Catatan Keamanan

- Skrip pengguna dieksekusi di **proses anak terpisah** dengan batas memori, batas waktu eksekusi, akses jaringan global dinonaktifkan, akses `fs` dikurung hanya ke folder proyek skrip, serta pemblokiran modul sistem berbahaya (`child_process`, `net`, `http`, `https`, `dgram`, `subprocess`, `socket`, dll).
- **Penting:** Modul `vm` Node.js dan isolasi proses pengguna **bukanlah sandbox keamanan penuh** terhadap kode yang sengaja dibuat berbahaya. Gunakan Render Studio **hanya di jaringan lokal tepercaya** dan **jangan ekspos langsung ke internet publik**. Jika perlu akses dari jaringan bersama, aktifkan PIN lewat `RENDER_PIN`.

---

## 5. Troubleshooting Umum

- **Gagal install `@napi-rs/canvas` di Termux:**
  Pastikan memakai Node.js LTS (`pkg install nodejs-lts`). Jika binary prebuilt belum cocok dengan arsitektur perangkat, pasang compiler dan library grafis Termux:
  ```bash
  pkg install -y clang make python pkg-config libjpeg-turbo libpng cairo pango
  npm install @napi-rs/canvas
  ```
  Sebagai alternatif cadangan, Render Studio juga mendukung modul `canvas` (`npm install canvas`).

- **FFmpeg / ffprobe tidak ditemukan:**
  Jalankan `pkg install -y ffmpeg` di Termux (atau `sudo apt install ffmpeg` di Linux) lalu pastikan `ffmpeg -version` dan `ffprobe -version` berjalan di terminal.

- **Port 3000 sudah terpakai (`EADDRINUSE`):**
  Jalankan dengan port lain: `PORT=3001 node server.js`.

- **Font tidak muncul saat render teks:**
  Di Android/Termux, lokasi font sistem berbeda dengan desktop. Sertakan file `.ttf` atau `.otf` di dalam folder `assets/` ZIP dan daftarkan di `setup()` memakai `cfg.helpers.registerFont('assets/FontAnda.ttf', 'NamaFont')`.

- **Audio tidak terdeteksi:**
  Pastikan file audio berada di folder `assets/` di dalam ZIP atau dirujuk oleh `manifest.json` (`"audio": "assets/lagu.mp3"`) / `meta.audio`, berformat `.mp3`, `.wav`, `.m4a`, `.ogg`, `.aac`, `.flac`, atau `.opus`, dan tidak rusak saat diperiksa `ffprobe`. Anda juga selalu bisa mengunggah audio manual di kartu **Audio**.
