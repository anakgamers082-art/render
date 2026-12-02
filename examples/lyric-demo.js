// Contoh 3: Video lirik sederhana format 9:16 dengan highlight baris aktif
const LYRICS = [
  { start: 0.0, end: 2.2, text: 'Pagi menyapa dari balik jendela' },
  { start: 2.2, end: 4.5, text: 'Baris demi baris kode mulai bernyanyi' },
  { start: 4.5, end: 7.0, text: 'Frame demi frame menyatu jadi cerita' },
  { start: 7.0, end: 10.0, text: 'Dirender rapi di genggaman sendiri' },
];

module.exports = {
  meta: {
    title: 'Demo Lirik 9:16',
    defaultDuration: 10,
    defaultFps: 30,
    width: 1080,
    height: 1920,
  },

  draw(ctx, t, _frame, cfg) {
    const { width, height, duration } = cfg;

    // Latar malam lembut
    const bg = ctx.createLinearGradient(0, 0, width, height);
    bg.addColorStop(0, '#0b1020');
    bg.addColorStop(1, '#161b2e');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // Header
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#94a3b8';
    ctx.font = `600 ${Math.round(width * 0.032)}px sans-serif`;
    ctx.fillText('DEMO VIDEO LIRIK', width / 2, height * 0.14);

    // Tampilkan semua baris lirik dengan sorotan pada baris aktif
    const baseY = height * 0.36;
    const stepY = height * 0.1;
    const activeSize = Math.round(width * 0.052);
    const idleSize = Math.round(width * 0.04);

    LYRICS.forEach((line, idx) => {
      const isActive = t >= line.start && t < line.end;
      const isPast = t >= line.end;
      const y = baseY + idx * stepY;

      ctx.save();
      if (isActive) {
        const localP = Math.min(1, (t - line.start) / Math.max(0.1, line.end - line.start));
        ctx.fillStyle = 'rgba(59, 130, 246, 0.16)';
        const boxW = width * 0.86;
        const boxH = stepY * 0.72;
        ctx.fillRect((width - boxW) / 2, y - boxH / 2, boxW, boxH);

        ctx.fillStyle = '#60a5fa';
        ctx.fillRect((width - boxW) / 2, y + boxH / 2 - 4, boxW * localP, 4);

        ctx.font = `700 ${activeSize}px sans-serif`;
        ctx.fillStyle = '#ffffff';
      } else {
        ctx.font = `500 ${idleSize}px sans-serif`;
        ctx.fillStyle = isPast ? 'rgba(148, 163, 184, 0.45)' : 'rgba(203, 213, 225, 0.65)';
      }
      ctx.fillText(line.text, width / 2, y, width * 0.8);
      ctx.restore();
    });

    // Penunjuk waktu di bawah
    ctx.fillStyle = '#64748b';
    ctx.font = `500 ${Math.round(width * 0.03)}px monospace`;
    ctx.fillText(`${t.toFixed(1)}s / ${duration.toFixed(1)}s`, width / 2, height * 0.88);
  },
};
