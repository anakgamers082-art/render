// Contoh 1: Teks beranimasi fade & slide deterministik berbasis waktu (t)
module.exports = {
  meta: {
    title: 'Hello Render Studio',
    defaultDuration: 6,
    defaultFps: 30,
    width: 1080,
    height: 1920,
  },

  draw(ctx, t, frame, cfg) {
    const { width, height, duration } = cfg;
    const progress = Math.min(1, t / Math.max(0.1, duration));

    // Latar gradien gelap
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, '#090d16');
    grad.addColorStop(1, '#111c33');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    // Lingkaran aksen halus yang bergerak konstan berdasarkan t
    ctx.save();
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = '#3b82f6';
    const orbY = height * 0.42 + Math.sin(t * 1.4) * (height * 0.04);
    ctx.beginPath();
    ctx.arc(width * 0.5, orbY, Math.min(width, height) * 0.28, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Animasi masuk & keluar teks utama
    const fadeIn = Math.min(1, t / 0.8);
    const fadeOut = Math.min(1, Math.max(0, (duration - t) / 0.8));
    const alpha = Math.min(fadeIn, fadeOut);
    const slideY = (1 - Math.pow(1 - fadeIn, 3)) * 0 + (1 - fadeIn) * 60;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const titleSize = Math.round(width * 0.085);
    ctx.font = `700 ${titleSize}px sans-serif`;
    ctx.fillStyle = '#f8fafc';
    ctx.fillText('Halo Dunia!', width / 2, height * 0.46 + slideY);

    const subSize = Math.round(width * 0.038);
    ctx.font = `500 ${subSize}px sans-serif`;
    ctx.fillStyle = '#93c5fd';
    ctx.fillText(`Render Studio · ${t.toFixed(2)} dtk`, width / 2, height * 0.54 + slideY);
    ctx.restore();

    // Bilah kemajuan di bawah
    const barW = width * 0.6;
    const barX = (width - barW) / 2;
    const barY = height * 0.78;
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(barX, barY, barW, 6);
    ctx.fillStyle = '#3b82f6';
    ctx.fillRect(barX, barY, barW * progress, 6);
  },
};
