// Contoh ZIP dengan audio otomatis di assets/audio.mp3
const LINES = [
  { start: 0.0, end: 2.0, text: 'Musik dimuat otomatis dari ZIP' },
  { start: 2.0, end: 4.0, text: 'Preview klip langsung bersuara' },
  { start: 4.0, end: 6.0, text: 'Siap render menjadi MP4 lengkap' },
];

module.exports = {
  meta: {
    title: 'Lirik dengan Audio ZIP',
    defaultDuration: 6,
    defaultFps: 30,
    width: 1080,
    height: 1920,
    audio: 'assets/audio.mp3',
  },

  draw(ctx, t, _frame, cfg) {
    const { width, height } = cfg;

    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, width, height);

    // Visualisasi equalizer sederhana sinkron dengan t
    const bars = 18;
    const barW = (width * 0.72) / bars;
    const startX = width * 0.14;
    const baseY = height * 0.72;
    for (let i = 0; i < bars; i++) {
      const h = (Math.abs(Math.sin(t * 5.2 + i * 0.55)) * 0.8 + 0.2) * (height * 0.12);
      ctx.fillStyle = '#3b82f6';
      ctx.fillRect(startX + i * barW, baseY - h, barW * 0.68, h);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    LINES.forEach((line, idx) => {
      const active = t >= line.start && t < line.end;
      const y = height * 0.3 + idx * (height * 0.09);
      ctx.font = active ? `700 ${Math.round(width * 0.05)}px sans-serif` : `500 ${Math.round(width * 0.038)}px sans-serif`;
      ctx.fillStyle = active ? '#ffffff' : 'rgba(148,163,184,0.5)';
      ctx.fillText(line.text, width / 2, y, width * 0.84);
    });
  },
};
