'use strict';

const path = require('path');

/**
 * Konfigurasi terpusat Render Studio.
 * Nilai dapat ditimpa melalui environment variable (mis. PORT, RENDER_PIN).
 */
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');

module.exports = {
  // Server HTTP
  host: '0.0.0.0',
  port: Math.max(1, parseInt(process.env.PORT || '3000', 10) || 3000),

  // Direktori utama
  rootDir: ROOT_DIR,
  publicDir: path.join(ROOT_DIR, 'public'),
  examplesDir: path.join(ROOT_DIR, 'examples'),
  dataDir: DATA_DIR,
  dirs: {
    scripts: path.join(DATA_DIR, 'scripts'),
    jobs: path.join(DATA_DIR, 'jobs'),
    output: path.join(DATA_DIR, 'output'),
    audio: path.join(DATA_DIR, 'audio'),
    tmp: path.join(DATA_DIR, 'tmp'),
  },

  // Batas upload & ekstraksi ZIP
  maxScriptUploadBytes: 50 * 1024 * 1024, // 50 MB (script atau ZIP berisi aset)
  maxAudioUploadBytes: 50 * 1024 * 1024,  // 50 MB
  maxZipEntries: 200,
  maxZipUncompressedBytes: 150 * 1024 * 1024, // 150 MB

  // Batas parameter render
  minDimension: 64,
  maxDimension: 3840,
  minFps: 1,
  maxFps: 120,
  minDurationSec: 0.5,
  maxDurationSec: Math.max(10, parseInt(process.env.MAX_DURATION_SEC || '300', 10) || 300),
  previewMaxSide: 640,
  previewClipMaxHeight: 360,
  previewClipDefaultLength: 5,
  previewClipMaxLength: 15,
  previewClipFps: 15,

  // Antrian, timeout & memori proses anak
  maxActiveJobs: 1,
  maxQueuedJobs: 20,
  analyzeTimeoutMs: 25000,    // 25 detik untuk dry-run frame & inisialisasi aset
  previewTimeoutMs: 60000,    // 60 detik untuk preview frame/klip
  renderTimeoutMs: 30 * 60 * 1000, // 30 menit batas total render
  workerMemoryLimitMb: parseInt(process.env.WORKER_MEMORY_MB || '512', 10) || 512,

  // Pembersihan otomatis file sementara & job lama (> 24 jam)
  cleanupMaxAgeMs: 24 * 60 * 60 * 1000,
  cleanupIntervalMs: 60 * 60 * 1000,

  // Keamanan PIN sederhana (kosong = nonaktif)
  // Dapat diisi lewat env RENDER_PIN atau langsung di sini
  pin: (process.env.RENDER_PIN || '').trim(),
  sessionTtlMs: 24 * 60 * 60 * 1000,
};
