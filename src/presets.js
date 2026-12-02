'use strict';

const config = require('../config');

/**
 * Preset resolusi, FPS, dan kualitas render.
 */
const ASPECT_PRESETS = {
  '9:16': { label: '9:16 (Vertikal / Shorts)', width: 1080, height: 1920 },
  '16:9': { label: '16:9 (Lanskap / YouTube)', width: 1920, height: 1080 },
  '1:1': { label: '1:1 (Persegi / Feed)', width: 1080, height: 1080 },
  '4:5': { label: '4:5 (Potret Feed)', width: 1080, height: 1350 },
};

const RESOLUTION_PRESETS = [
  { id: '480', label: '480p (SD)', shortSide: 480 },
  { id: '576', label: '576p (Kompak)', shortSide: 576 },
  { id: '720', label: '720p (HD)', shortSide: 720 },
  { id: '1080', label: '1080p (Full HD)', shortSide: 1080 },
  { id: '1440', label: '1440p (2K QHD)', shortSide: 1440 },
  { id: '2160', label: '2160p (4K UHD)', shortSide: 2160 },
];

const FPS_PRESETS = [24, 30, 60];

const QUALITY_PRESETS = {
  draft: {
    id: 'draft',
    label: 'Draft (Cepat)',
    crf: 30,
    preset: 'ultrafast',
    description: 'Paling cepat, ukuran kecil, cocok untuk uji coba.',
  },
  normal: {
    id: 'normal',
    label: 'Normal (Standar)',
    crf: 23,
    preset: 'veryfast',
    description: 'Seimbang antara kecepatan render dan ketajaman.',
  },
  high: {
    id: 'high',
    label: 'Tinggi (Tajam)',
    crf: 18,
    preset: 'medium',
    description: 'Kualitas tinggi, waktu render lebih lama.',
  },
  custom: {
    id: 'custom',
    label: 'Custom (Manual)',
    crf: 23,
    preset: 'veryfast',
    description: 'Atur CRF atau bitrate video secara manual.',
  },
};

function makeEven(n) {
  const rounded = Math.round(n);
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

/**
 * Validasi dan normalisasi seluruh parameter render dari pengguna.
 */
function validateRenderParams(input = {}) {
  const rawWidth = Number(input.width ?? 1080);
  const rawHeight = Number(input.height ?? 1920);
  const rawFps = Number(input.fps ?? 30);
  const rawDuration = Number(input.duration ?? 10);

  if (!Number.isFinite(rawWidth) || !Number.isInteger(rawWidth)) {
    throw new Error('Lebar video harus berupa angka bulat.');
  }
  if (!Number.isFinite(rawHeight) || !Number.isInteger(rawHeight)) {
    throw new Error('Tinggi video harus berupa angka bulat.');
  }
  if (rawWidth < config.minDimension || rawWidth > config.maxDimension) {
    throw new Error(`Lebar video harus antara ${config.minDimension} dan ${config.maxDimension} px.`);
  }
  if (rawHeight < config.minDimension || rawHeight > config.maxDimension) {
    throw new Error(`Tinggi video harus antara ${config.minDimension} dan ${config.maxDimension} px.`);
  }
  if (rawWidth % 2 !== 0 || rawHeight % 2 !== 0) {
    throw new Error('Lebar dan tinggi video harus angka genap (dibutuhkan oleh yuv420p).');
  }

  if (!Number.isFinite(rawFps) || rawFps < config.minFps || rawFps > config.maxFps) {
    throw new Error(`FPS harus antara ${config.minFps} dan ${config.maxFps}.`);
  }
  const fps = Math.round(rawFps);

  if (!Number.isFinite(rawDuration) || rawDuration < config.minDurationSec || rawDuration > config.maxDurationSec) {
    throw new Error(`Durasi harus antara ${config.minDurationSec} dan ${config.maxDurationSec} detik.`);
  }
  const duration = Math.round(rawDuration * 1000) / 1000;

  const qualityKey = typeof input.quality === 'string' ? input.quality : 'normal';
  const baseQuality = QUALITY_PRESETS[qualityKey] || QUALITY_PRESETS.normal;
  let crf = baseQuality.crf;
  let preset = baseQuality.preset;
  let bitrateKbps = null;

  if (qualityKey === 'custom') {
    const allowedPresets = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'];
    if (typeof input.preset === 'string' && allowedPresets.includes(input.preset)) {
      preset = input.preset;
    }
    if (input.bitrateKbps !== undefined && input.bitrateKbps !== null && input.bitrateKbps !== '') {
      const br = Number(input.bitrateKbps);
      if (!Number.isFinite(br) || br < 100 || br > 50000) {
        throw new Error('Bitrate custom harus antara 100 dan 50000 kbps.');
      }
      bitrateKbps = Math.round(br);
    } else {
      const customCrf = Number(input.crf ?? 23);
      if (!Number.isFinite(customCrf) || customCrf < 0 || customCrf > 51) {
        throw new Error('Nilai CRF custom harus antara 0 dan 51.');
      }
      crf = Math.round(customCrf);
    }
  }

  const totalFrames = Math.max(1, Math.round(duration * fps));

  return {
    width: rawWidth,
    height: rawHeight,
    fps,
    duration,
    totalFrames,
    quality: qualityKey in QUALITY_PRESETS ? qualityKey : 'normal',
    crf,
    preset,
    bitrateKbps,
  };
}

/**
 * Hitung dimensi preview frame agar sisi terpanjang <= maxSide dan tetap genap.
 */
function computePreviewSize(width, height, maxSide = config.previewMaxSide) {
  const w = Math.max(64, Math.min(config.maxDimension, makeEven(Number(width) || 1080)));
  const h = Math.max(64, Math.min(config.maxDimension, makeEven(Number(height) || 1920)));
  const longest = Math.max(w, h);
  if (longest <= maxSide) {
    return { width: w, height: h };
  }
  const scale = maxSide / longest;
  return {
    width: Math.max(64, makeEven(w * scale)),
    height: Math.max(64, makeEven(h * scale)),
  };
}

/**
 * Hitung dimensi preview klip (skala sekitar 360p, rasio terjaga, angka genap).
 */
function computeClipSize(width, height, maxShortOrHeight = config.previewClipMaxHeight) {
  const w = Math.max(64, Math.min(config.maxDimension, makeEven(Number(width) || 1080)));
  const h = Math.max(64, Math.min(config.maxDimension, makeEven(Number(height) || 1920)));
  const minSide = Math.min(w, h);
  if (minSide <= maxShortOrHeight) {
    return { width: w, height: h };
  }
  const scale = maxShortOrHeight / minSide;
  return {
    width: Math.max(64, makeEven(w * scale)),
    height: Math.max(64, makeEven(h * scale)),
  };
}

module.exports = {
  ASPECT_PRESETS,
  RESOLUTION_PRESETS,
  FPS_PRESETS,
  QUALITY_PRESETS,
  validateRenderParams,
  computePreviewSize,
  computeClipSize,
  makeEven,
};
