// Contoh 2: Partikel deterministik berbasis waktu t dengan PRNG seeded
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let particles = [];

module.exports = {
  meta: {
    title: 'Partikel Orbit Deterministik',
    defaultDuration: 8,
    defaultFps: 30,
    width: 1080,
    height: 1920,
  },

  setup(_ctx, cfg) {
    const rng = mulberry32(421337);
    const palette = ['#60a5fa', '#34d399', '#fbbf24', '#f472b6', '#e2e8f0'];
    particles = [];
    for (let i = 0; i < 90; i++) {
      particles.push({
        x0: rng(),
        y0: rng(),
        vx: (rng() - 0.5) * 0.16,
        vy: -0.05 - rng() * 0.18,
        radius: 3 + rng() * 9,
        phase: rng() * Math.PI * 2,
        amp: 0.02 + rng() * 0.04,
        color: palette[i % palette.length],
        alpha: 0.35 + rng() * 0.6,
      });
    }
    this._lastCount = particles.length;
    void cfg;
  },

  draw(ctx, t, _frame, cfg) {
    const { width, height } = cfg;

    ctx.fillStyle = '#070a12';
    ctx.fillRect(0, 0, width, height);

    // Hitung posisi tiap partikel murni dari t (deterministik)
    const positions = particles.map((p) => {
      const nx = (((p.x0 + p.vx * t + Math.sin(t * 1.8 + p.phase) * p.amp) % 1) + 1) % 1;
      const ny = (((p.y0 + p.vy * t) % 1) + 1) % 1;
      return {
        x: nx * width,
        y: ny * height,
        r: p.radius * (width / 1080),
        color: p.color,
        alpha: p.alpha,
      };
    });

    // Garis penghubung antar partikel berdekatan
    const maxDist = width * 0.16;
    ctx.lineWidth = Math.max(1, width * 0.002);
    for (let i = 0; i < positions.length; i++) {
      for (let j = i + 1; j < positions.length; j++) {
        const dx = positions[i].x - positions[j].x;
        const dy = positions[i].y - positions[j].y;
        const dist = Math.hypot(dx, dy);
        if (dist < maxDist) {
          ctx.strokeStyle = `rgba(148, 163, 184, ${(1 - dist / maxDist) * 0.25})`;
          ctx.beginPath();
          ctx.moveTo(positions[i].x, positions[i].y);
          ctx.lineTo(positions[j].x, positions[j].y);
          ctx.stroke();
        }
      }
    }

    // Gambar titik partikel
    for (const pt of positions) {
      ctx.save();
      ctx.globalAlpha = pt.alpha;
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Judul kecil di sudut atas
    ctx.fillStyle = 'rgba(241, 245, 249, 0.78)';
    ctx.font = `600 ${Math.round(width * 0.032)}px sans-serif`;
    ctx.fillText(`Partikel Deterministik · ${t.toFixed(1)}s`, width * 0.06, height * 0.06);
  },
};
