'use strict';

const fs = require('fs');
const path = require('path');
const ffmpeg = require('./ffmpeg');
const storage = require('./storage');

const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.mpeg', '.mpga', '.mp2',
  '.wav', '.wave',
  '.m4a', '.mp4', '.aac',
  '.ogg', '.oga', '.opus',
  '.flac',
  '.webm', '.weba',
  '.wma', '.amr', '.aiff', '.aif',
]);

const AUDIO_MIME_TO_EXT = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/x-mpeg': '.mp3',
  'audio/x-mp3': '.mp3',
  'audio/mpg': '.mp3',
  'audio/mpeg3': '.mp3',
  'audio/x-mpeg-3': '.mp3',
  'video/mpeg': '.mpeg',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/vnd.wave': '.wav',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/x-aac': '.aac',
  'audio/aacp': '.aac',
  'audio/ogg': '.ogg',
  'application/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/webm': '.webm',
  'video/webm': '.webm',
  'audio/amr': '.amr',
  'audio/x-ms-wma': '.wma',
  'audio/aiff': '.aiff',
  'audio/x-aiff': '.aiff',
};

function normalizeMime(mime) {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

function isAudioMime(mime) {
  const m = normalizeMime(mime);
  if (!m) return false;
  if (m.startsWith('audio/')) return true;
  return Boolean(AUDIO_MIME_TO_EXT[m]);
}

function inferAudioExtension(filename, mime) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (AUDIO_EXTENSIONS.has(ext)) return ext;
  const m = normalizeMime(mime);
  if (AUDIO_MIME_TO_EXT[m]) return AUDIO_MIME_TO_EXT[m];
  if (m.startsWith('audio/')) return '.audio';
  return '';
}

function isAudioFile(filename) {
  return AUDIO_EXTENSIONS.has(path.extname(String(filename || '')).toLowerCase());
}

/**
 * Validasi file audio hasil upload manual menggunakan ffprobe.
 */
async function validateAudioFile(filePath) {
  try {
    const info = await ffmpeg.probeMedia(filePath);
    if (!info.audioStream || !Number.isFinite(info.durationSec) || info.durationSec <= 0) {
      return {
        valid: false,
        durationSec: 0,
        codec: null,
        error: 'File tidak memiliki trek audio yang terbaca atau durasinya 0 detik.',
      };
    }
    return {
      valid: true,
      durationSec: Math.round(info.durationSec * 1000) / 1000,
      codec: info.codec || 'unknown',
      sampleRate: info.sampleRate || 44100,
      channels: info.channels || 2,
      error: null,
    };
  } catch (err) {
    return {
      valid: false,
      durationSec: 0,
      codec: null,
      error: err.message || 'Audio rusak atau tidak dikenali oleh ffprobe.',
    };
  }
}

/**
 * Cari file audio pertama di dalam folder assets/ secara rekursif terbatas.
 */
function findFirstAudioInAssets(assetsDir) {
  if (!assetsDir || !fs.existsSync(assetsDir)) return null;

  const entries = fs.readdirSync(assetsDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const ent of entries) {
    if (ent.isFile() && isAudioFile(ent.name)) {
      return path.join(assetsDir, ent.name);
    }
  }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      const subPath = path.join(assetsDir, ent.name);
      const subEntries = fs.readdirSync(subPath, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const sub of subEntries) {
        if (sub.isFile() && isAudioFile(sub.name)) {
          return path.join(subPath, sub.name);
        }
      }
    }
  }
  return null;
}

/**
 * Deteksi audio otomatis dari ZIP manifest, folder assets/, atau meta.audio script.
 */
async function detectScriptAudio(script, scriptMeta = {}) {
  const emptyResult = {
    detected: false,
    source: null,
    file: null,
    absPath: null,
    durationSec: 0,
    codec: null,
    valid: false,
    warning: null,
  };

  if (!script) return emptyResult;

  const entryDir = path.dirname(script.entryAbs);
  let candidateAbs = null;
  let source = null;
  let displayRel = null;

  // 1. Cek manifest.json (field "audio")
  if (script.manifest && typeof script.manifest.audio === 'string' && script.manifest.audio.trim()) {
    const rel = script.manifest.audio.trim();
    try {
      const absFromFiles = storage.resolveConfined(script.filesDir, rel);
      const absFromEntry = storage.resolveConfined(entryDir, rel);
      const picked = fs.existsSync(absFromFiles) ? absFromFiles : (fs.existsSync(absFromEntry) ? absFromEntry : null);
      if (picked && fs.statSync(picked).isFile()) {
        candidateAbs = picked;
        source = 'zip-manifest';
        displayRel = rel;
      } else {
        return {
          ...emptyResult,
          detected: true,
          source: 'zip-manifest',
          file: rel,
          valid: false,
          warning: `File audio di manifest.json (${rel}) tidak ditemukan. Render akan berlanjut tanpa audio.`,
        };
      }
    } catch (err) {
      return {
        ...emptyResult,
        detected: true,
        source: 'zip-manifest',
        file: rel,
        valid: false,
        warning: `Path audio di manifest.json tidak valid (${err.message}).`,
      };
    }
  }

  // 2. Cek folder assets/ atau folder isi ZIP (jika audio diletakkan di root ZIP)
  if (!candidateAbs && script.isZip) {
    const foundAsset =
      findFirstAudioInAssets(script.assetsDir) ||
      findFirstAudioInAssets(entryDir) ||
      findFirstAudioInAssets(script.filesDir);
    if (foundAsset) {
      candidateAbs = foundAsset;
      source = 'zip-assets';
      displayRel = path.relative(script.filesDir, foundAsset).replace(/\\/g, '/');
    }
  }

  // 3. Cek meta.audio yang didefinisikan oleh script
  if (!candidateAbs && scriptMeta && typeof scriptMeta.audio === 'string' && scriptMeta.audio.trim()) {
    const rel = scriptMeta.audio.trim();
    try {
      const candidates = [
        storage.resolveConfined(entryDir, rel),
        storage.resolveConfined(script.assetsDir, rel),
        storage.resolveConfined(script.filesDir, rel),
      ];
      const picked = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
      if (picked) {
        candidateAbs = picked;
        source = 'script-meta';
        displayRel = rel;
      } else {
        return {
          ...emptyResult,
          detected: true,
          source: 'script-meta',
          file: rel,
          valid: false,
          warning: `File meta.audio (${rel}) tidak ditemukan. Render akan berlanjut tanpa audio.`,
        };
      }
    } catch (err) {
      return {
        ...emptyResult,
        detected: true,
        source: 'script-meta',
        file: rel,
        valid: false,
        warning: `Path meta.audio tidak valid (${err.message}).`,
      };
    }
  }

  if (!candidateAbs) {
    return emptyResult;
  }

  // Validasi kandidat audio via ffprobe
  const probe = await validateAudioFile(candidateAbs);
  if (!probe.valid) {
    return {
      detected: true,
      source,
      file: displayRel,
      absPath: null,
      durationSec: 0,
      codec: null,
      valid: false,
      warning: `Audio terdeteksi (${displayRel}) tetapi rusak/tidak terbaca: ${probe.error}. Render akan berlanjut tanpa audio.`,
    };
  }

  return {
    detected: true,
    source,
    file: displayRel,
    absPath: candidateAbs,
    durationSec: probe.durationSec,
    codec: probe.codec,
    sampleRate: probe.sampleRate,
    channels: probe.channels,
    valid: true,
    warning: null,
  };
}

/**
 * Tentukan sumber audio final sesuai aturan prioritas:
 * 1. Upload manual pengguna
 * 2. Audio ZIP (manifest / assets)
 * 3. Audio meta.audio script
 * 4. Tanpa audio (senyap)
 */
async function resolveEffectiveAudio({ script, scriptMeta = {}, audioId = null, useAudio = true }) {
  if (useAudio === false || useAudio === 'false') {
    return {
      hasAudio: false,
      source: null,
      label: 'Dinonaktifkan pengguna',
      absPath: null,
      durationSec: 0,
      codec: null,
    };
  }

  if (audioId) {
    const uploaded = storage.getAudio(audioId);
    if (uploaded) {
      return {
        hasAudio: true,
        source: 'upload',
        label: uploaded.filename,
        absPath: uploaded.absPath,
        durationSec: uploaded.durationSec,
        codec: uploaded.codec,
        audioId: uploaded.id,
      };
    }
  }

  // Cek dari hasil analisa terakhir terlebih dahulu bila tersedia, lalu deteksi ulang
  const detected = await detectScriptAudio(script, scriptMeta);
  if (detected.detected && detected.valid && detected.absPath) {
    return {
      hasAudio: true,
      source: detected.source,
      label: detected.file,
      absPath: detected.absPath,
      durationSec: detected.durationSec,
      codec: detected.codec,
    };
  }

  return {
    hasAudio: false,
    source: null,
    label: null,
    absPath: null,
    durationSec: 0,
    codec: null,
    warning: detected.warning || null,
  };
}

function normalizeAudioOptions(opts = {}) {
  const fadeIn = Math.max(0, Math.min(30, Number(opts.fadeIn) || 0));
  const fadeOut = Math.max(0, Math.min(30, Number(opts.fadeOut) || 0));
  const volume = Math.max(0, Math.min(200, Number(opts.volume ?? 100)));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const loop = Boolean(opts.loop);
  return { fadeIn, fadeOut, volume, offset, loop };
}

module.exports = {
  AUDIO_EXTENSIONS,
  isAudioFile,
  isAudioMime,
  inferAudioExtension,
  validateAudioFile,
  detectScriptAudio,
  resolveEffectiveAudio,
  normalizeAudioOptions,
};
