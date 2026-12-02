'use strict';

require('dotenv').config();

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const multer = require('multer');

const config = require('./config');
const auth = require('./src/auth');
const presets = require('./src/presets');
const storage = require('./src/storage');
const ffmpeg = require('./src/ffmpeg');
const audio = require('./src/audio');
const analyzer = require('./src/analyzer');
const sandboxRunner = require('./src/sandbox-runner');
const rendererJs = require('./src/renderer-js');
const rendererPy = require('./src/renderer-py');
const queue = require('./src/queue');

// Pastikan folder data tersedia saat startup
storage.ensureDataDirs();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// Sajikan file statis frontend (offline, tanpa CDN)
app.use(express.static(config.publicDir, {
  extensions: ['html'],
  maxAge: 0,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  },
}));

// Sajikan skill.md (dan alias skil.md / skil.html)
const SKILL_MD_PATH = path.join(config.rootDir, 'skill.md');

app.get(['/skill.md', '/skil.md'], (req, res) => {
  if (!fs.existsSync(SKILL_MD_PATH)) {
    return res.status(404).type('text/plain').send('File skill.md tidak ditemukan.');
  }
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  if (req.query.download === '1') {
    return res.download(SKILL_MD_PATH, 'skill.md');
  }
  res.type('text/markdown; charset=utf-8').sendFile(SKILL_MD_PATH);
});

app.get(['/skil', '/skil.html', '/skill'], (_req, res) => {
  res.redirect('/skill.html');
});

// Konfigurasi multer di memori (dengan batas ukuran ketat)
const scriptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxScriptUploadBytes, files: 1 },
});

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxAudioUploadBytes, files: 1 },
});

// Middleware autentikasi PIN opsional & no-store untuk semua rute /api/*
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use('/api', auth.requireAuth);

// ============================================================================
// AUTH & HEALTH ENDPOINTS
// ============================================================================
app.get('/api/auth/status', (req, res) => {
  const token = auth.extractToken(req);
  res.json({
    pinEnabled: auth.pinEnabled,
    authenticated: auth.isTokenValid(token),
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!auth.pinEnabled) {
    return res.json({ ok: true, pinEnabled: false, authenticated: true });
  }
  const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin : '';
  if (!auth.verifyPin(pin)) {
    return res.status(401).json({ error: 'PIN salah. Coba lagi.' });
  }
  const session = auth.createSession();
  auth.setSessionCookie(req, res, session.token);
  res.json({ ok: true, token: session.token, expiresAt: session.expiresAt });
});

app.post('/api/auth/logout', (req, res) => {
  const token = auth.extractToken(req);
  auth.revokeSession(token);
  auth.clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/health', async (_req, res) => {
  const [bins, pyEnv] = await Promise.all([
    ffmpeg.checkBinaries(),
    rendererPy.checkPythonSupport(),
  ]);

  let canvasInfo = { available: false, backend: null, error: null };
  try {
    const backend = sandboxRunner.loadCanvasBackend();
    canvasInfo = { available: true, backend: backend.name, error: null };
  } catch (err) {
    canvasInfo = { available: false, backend: null, error: err.message };
  }

  res.json({
    ok: bins.ffmpeg && bins.ffprobe && canvasInfo.available,
    ffmpeg: bins,
    canvas: canvasInfo,
    python: pyEnv,
    limits: {
      minDimension: config.minDimension,
      maxDimension: config.maxDimension,
      minFps: config.minFps,
      maxFps: config.maxFps,
      minDurationSec: config.minDurationSec,
      maxDurationSec: config.maxDurationSec,
      maxScriptUploadMb: Math.round(config.maxScriptUploadBytes / (1024 * 1024)),
      maxAudioUploadMb: Math.round(config.maxAudioUploadBytes / (1024 * 1024)),
    },
    presets: {
      aspects: presets.ASPECT_PRESETS,
      resolutions: presets.RESOLUTION_PRESETS,
      fps: presets.FPS_PRESETS,
      qualities: presets.QUALITY_PRESETS,
    },
  });
});

// ============================================================================
// SKILL.MD ENDPOINTS (baca & unduh skill AI editing video)
// ============================================================================
app.get('/api/skill', (_req, res) => {
  if (!fs.existsSync(SKILL_MD_PATH)) {
    return res.status(404).json({ error: 'File skill.md belum tersedia.' });
  }
  const content = fs.readFileSync(SKILL_MD_PATH, 'utf8');
  const stat = fs.statSync(SKILL_MD_PATH);
  res.json({
    filename: 'skill.md',
    content,
    sizeBytes: stat.size,
    lineCount: content.split(/\r?\n/).length,
    updatedAt: stat.mtime.toISOString(),
  });
});

app.get('/api/skill/download', (_req, res) => {
  if (!fs.existsSync(SKILL_MD_PATH)) {
    return res.status(404).json({ error: 'File skill.md belum tersedia.' });
  }
  res.download(SKILL_MD_PATH, 'skill.md');
});

// ============================================================================
// EXAMPLES ENDPOINTS (untuk mempermudah uji coba contoh bawaan)
// ============================================================================
app.get('/api/examples', (_req, res) => {
  const items = [];
  if (fs.existsSync(config.examplesDir)) {
    const entries = fs.readdirSync(config.examplesDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isFile() && /\.(js|mjs|py|zip)$/i.test(ent.name)) {
        items.push({
          filename: ent.name,
          language: ent.name.endsWith('.py') ? 'py' : (ent.name.endsWith('.zip') ? 'zip' : 'js'),
        });
      }
    }
  }
  res.json({ examples: items });
});

app.post('/api/examples/:filename/import', (req, res) => {
  try {
    const safeName = storage.sanitizeFilename(req.params.filename, '');
    if (!safeName) return res.status(400).json({ error: 'Nama contoh tidak valid.' });
    const absPath = storage.resolveConfined(config.examplesDir, safeName);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      return res.status(404).json({ error: 'File contoh tidak ditemukan.' });
    }
    const buf = fs.readFileSync(absPath);
    const script = storage.saveScript({ filename: safeName, buffer: buf });
    res.json({ scriptId: script.id, script });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ============================================================================
// SCRIPT UPLOAD, LIBRARY & ANALYZE
// ============================================================================
app.post('/api/upload', scriptUpload.single('file'), (req, res) => {
  try {
    if (req.file) {
      const script = storage.saveScript({
        filename: req.file.originalname,
        buffer: req.file.buffer,
        name: req.body && req.body.name,
      });
      return res.json({ scriptId: script.id, script });
    }

    const { code, language, name } = req.body || {};
    if (typeof code === 'string' && code.trim()) {
      const script = storage.saveScript({ code, language, name });
      return res.json({ scriptId: script.id, script });
    }

    return res.status(400).json({ error: 'Kirim file (.js/.py/.zip) atau tempel kode terlebih dahulu.' });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Gagal menyimpan skrip.' });
  }
});

app.get('/api/scripts', (_req, res) => {
  res.json({ scripts: storage.listScripts() });
});

app.get('/api/scripts/:id', (req, res) => {
  try {
    const script = storage.getScript(req.params.id);
    if (!script) return res.status(404).json({ error: 'Skrip tidak ditemukan.' });
    res.json({ script });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/scripts/:id', (req, res) => {
  try {
    const { name, code } = req.body || {};
    const updated = storage.updateScript(req.params.id, { name, code });
    if (!updated) return res.status(404).json({ error: 'Skrip tidak ditemukan.' });
    res.json({ script: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/scripts/:id', (req, res) => {
  try {
    const ok = storage.deleteScript(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Skrip tidak ditemukan.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/analyze', async (req, res) => {
  try {
    const { scriptId, width, height, fps, duration } = req.body || {};
    if (!scriptId) {
      return res.status(400).json({ error: 'scriptId wajib diisi.' });
    }
    const result = await analyzer.analyzeScript(scriptId, { width, height, fps, duration });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Gagal menganalisa skrip.' });
  }
});

// ============================================================================
// PREVIEW FRAME & PREVIEW CLIP
// ============================================================================
app.get('/api/preview/frame', async (req, res) => {
  try {
    const { scriptId } = req.query;
    if (!scriptId) return res.status(400).json({ error: 'scriptId wajib diisi.' });

    const script = storage.getScript(String(scriptId));
    if (!script) return res.status(404).json({ error: 'Skrip tidak ditemukan.' });

    if (script.lastAnalysis && script.lastAnalysis.legacyMode) {
      return res.status(400).json({ error: 'Preview frame tidak tersedia pada Mode Legacy.' });
    }
    if (script.lastAnalysis && script.lastAnalysis.status === 'invalid') {
      return res.status(400).json({ error: 'Skrip tidak lolos analisa. Perbaiki error terlebih dahulu.' });
    }

    const reqWidth = Number(req.query.width) || 1080;
    const reqHeight = Number(req.query.height) || 1920;
    const fps = Math.min(config.maxFps, Math.max(config.minFps, Math.round(Number(req.query.fps) || 30)));
    const duration = Math.min(config.maxDurationSec, Math.max(config.minDurationSec, Number(req.query.duration) || 10));
    const t = Math.max(0, Math.min(duration, Number(req.query.t) || 0));

    const { width, height } = presets.computePreviewSize(reqWidth, reqHeight, config.previewMaxSide);
    const totalFrames = Math.max(1, Math.round(duration * fps));
    const targetFrame = Math.max(0, Math.min(totalFrames - 1, Math.round(t * fps)));

    let pngBuf;
    if (script.language === 'js') {
      pngBuf = await sandboxRunner.executeSandboxOnce({
        mode: 'single-frame',
        filesDir: script.filesDir,
        entryAbs: script.entryAbs,
        assetsDir: script.assetsDir,
        width,
        height,
        fps,
        duration,
        targetFrame,
        targetTime: t,
      }, config.previewTimeoutMs);
    } else {
      pngBuf = await rendererPy.renderPythonSingleFrame(script, {
        width,
        height,
        fps,
        duration,
        targetFrame,
        targetTime: t,
      });
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(pngBuf);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Gagal membuat preview frame.' });
  }
});

// Lacak proses preview klip aktif agar bisa dibatalkan segera
const activePreviewJobs = new Map();

app.post('/api/preview/clip/cancel', (_req, res) => {
  for (const [key, entry] of activePreviewJobs.entries()) {
    entry.cancelled = true;
    if (entry.procs) {
      try { entry.procs.workerProc?.kill('SIGKILL'); } catch (_) {}
      try { entry.procs.ffProc?.kill('SIGKILL'); } catch (_) {}
    }
    activePreviewJobs.delete(key);
  }
  res.json({ ok: true });
});

app.post('/api/preview/clip', async (req, res) => {
  const previewKey = storage.generateId('prv');
  const workDir = path.join(config.dirs.tmp, previewKey);
  fs.mkdirSync(workDir, { recursive: true });
  const previewState = { cancelled: false, procs: null };
  activePreviewJobs.set(previewKey, previewState);

  res.on('close', () => {
    if (!res.writableFinished) {
      previewState.cancelled = true;
      if (previewState.procs) {
        try { previewState.procs.workerProc?.kill('SIGKILL'); } catch (_) {}
        try { previewState.procs.ffProc?.kill('SIGKILL'); } catch (_) {}
      }
    }
  });

  try {
    const body = req.body || {};
    const script = storage.getScript(body.scriptId);
    if (!script) return res.status(404).json({ error: 'Skrip tidak ditemukan.' });

    if (script.lastAnalysis && script.lastAnalysis.legacyMode) {
      return res.status(400).json({ error: 'Preview klip tidak tersedia untuk Mode Legacy.' });
    }
    if (!script.lastAnalysis || script.lastAnalysis.status === 'invalid') {
      return res.status(400).json({ error: 'Analisa skrip terlebih dahulu sebelum membuat preview klip.' });
    }

    const baseWidth = Number(body.width) || 1080;
    const baseHeight = Number(body.height) || 1920;
    const duration = Math.min(config.maxDurationSec, Math.max(config.minDurationSec, Number(body.duration) || 10));
    const startSec = Math.max(0, Math.min(Math.max(0, duration - 0.5), Number(body.start) || 0));
    const maxLen = Math.min(config.previewClipMaxLength, Math.max(0.5, duration - startSec));
    const lengthSec = Math.max(0.5, Math.min(maxLen, Number(body.length) || config.previewClipDefaultLength));
    const clipFps = Math.min(config.maxFps, Math.max(config.minFps, Math.round(Number(body.fps) || 30)));
    const width = Math.max(config.minDimension, Math.min(config.maxDimension, presets.makeEven(baseWidth)));
    const height = Math.max(config.minDimension, Math.min(config.maxDimension, presets.makeEven(baseHeight)));

    const totalFrames = Math.max(1, Math.round(duration * clipFps));
    const startFrame = Math.max(0, Math.min(totalFrames - 1, Math.floor(startSec * clipFps)));
    const clipFrames = Math.max(1, Math.round(lengthSec * clipFps));
    const endFrame = Math.min(totalFrames - 1, startFrame + clipFrames - 1);

    const useAudio = body.useAudio !== false;
    const audioResolved = await audio.resolveEffectiveAudio({
      script,
      scriptMeta: script.lastAnalysis?.meta || {},
      audioId: body.audioId || null,
      useAudio,
    });

    const userAudioOpts = audio.normalizeAudioOptions(body.audioOptions || {});
    let clipAudioOpts = { ...userAudioOpts };
    if (audioResolved.hasAudio) {
      let clipOffset = userAudioOpts.offset + startSec;
      if (userAudioOpts.loop && audioResolved.durationSec > 0) {
        clipOffset = clipOffset % audioResolved.durationSec;
      }
      clipAudioOpts.offset = clipOffset;
    }

    const outPath = path.join(workDir, 'preview.mp4');
    const logPath = path.join(workDir, 'log.txt');

    const renderOpts = {
      script,
      width,
      height,
      fps: clipFps,
      duration,
      startFrame,
      endFrame,
      crf: 26,
      preset: 'ultrafast',
      outputPath: outPath,
      audioPath: audioResolved.hasAudio ? audioResolved.absPath : null,
      audioInfo: audioResolved.hasAudio ? { durationSec: audioResolved.durationSec, codec: audioResolved.codec } : null,
      audioOptions: clipAudioOpts,
      workDir,
      logPath,
      timeoutMs: Math.max(config.previewTimeoutMs * 4, 120000),
      registerProcess: (procs) => {
        previewState.procs = procs;
        if (previewState.cancelled) {
          try { procs.workerProc?.kill('SIGKILL'); } catch (_) {}
          try { procs.ffProc?.kill('SIGKILL'); } catch (_) {}
        }
      },
    };

    const outcome = script.language === 'js'
      ? await rendererJs.renderJsVideo(renderOpts)
      : await rendererPy.renderPythonVideo(renderOpts);

    if (previewState.cancelled) {
      return;
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('X-Preview-Has-Audio', (audioResolved.hasAudio && !outcome.audioFallback) ? '1' : '0');
    res.setHeader('X-Preview-Audio-Source', audioResolved.source || '');
    res.sendFile(outPath, (err) => {
      activePreviewJobs.delete(previewKey);
      fs.rmSync(workDir, { recursive: true, force: true });
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Gagal mengirim preview klip.' });
      }
    });
  } catch (err) {
    activePreviewJobs.delete(previewKey);
    fs.rmSync(workDir, { recursive: true, force: true });
    if (!res.headersSent && !previewState.cancelled) {
      res.status(400).json({ error: err.message || 'Gagal membuat preview klip.' });
    }
  }
});

// ============================================================================
// AUDIO UPLOAD & STREAM
// ============================================================================
app.post('/api/audio', audioUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Pilih file audio untuk diupload.' });
    }
    const origName = req.file.originalname || 'audio';
    const rawExt = path.extname(origName).toLowerCase();
    const inferredExt = audio.inferAudioExtension(origName, req.file.mimetype);
    const isOctetOrGeneric = !req.file.mimetype || req.file.mimetype === 'application/octet-stream';
    if (!inferredExt && !isOctetOrGeneric) {
      return res.status(400).json({
        error: 'Format audio tidak didukung. Gunakan MP3, MPEG, WAV, M4A, OGG, AAC, FLAC, OPUS, atau WebM.',
      });
    }

    // Simpan sementara lalu validasi ffprobe (ffprobe membaca header asli file)
    const probeExt = inferredExt || rawExt || '.audio';
    const tmpFile = path.join(config.dirs.tmp, `probe_${Date.now()}${probeExt}`);
    fs.writeFileSync(tmpFile, req.file.buffer);
    let probe;
    try {
      probe = await audio.validateAudioFile(tmpFile);
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }

    if (!probe.valid) {
      return res.status(400).json({ error: `Audio tidak valid atau bukan file audio: ${probe.error}` });
    }

    const storageName = rawExt ? origName : `${origName}${inferredExt || '.mp3'}`;
    const saved = storage.saveUploadedAudio(storageName, req.file.buffer, probe);
    res.json({
      audioId: saved.id,
      filename: saved.filename,
      durationSec: saved.durationSec,
      codec: saved.codec,
      sizeBytes: saved.sizeBytes,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Gagal mengupload audio.' });
  }
});

app.get('/api/audio/:id/stream', (req, res) => {
  try {
    const item = storage.getAudio(req.params.id);
    if (!item) return res.status(404).json({ error: 'Audio tidak ditemukan.' });
    streamFileWithRange(req, res, item.absPath);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/audio/script/:scriptId/stream', async (req, res) => {
  try {
    const script = storage.getScript(req.params.scriptId);
    if (!script) return res.status(404).json({ error: 'Skrip tidak ditemukan.' });
    const detected = await audio.detectScriptAudio(script, script.lastAnalysis?.meta || {});
    if (!detected.detected || !detected.valid || !detected.absPath) {
      return res.status(404).json({ error: 'Audio terdeteksi tidak tersedia.' });
    }
    streamFileWithRange(req, res, detected.absPath);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/audio/:id', (req, res) => {
  try {
    const ok = storage.deleteAudio(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Audio tidak ditemukan.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ============================================================================
// RENDER & QUEUE ENDPOINTS
// ============================================================================
app.post('/api/render', async (req, res) => {
  try {
    const body = req.body || {};
    const script = storage.getScript(body.scriptId);
    if (!script) return res.status(404).json({ error: 'Skrip tidak ditemukan.' });

    // Jalankan analisa jika belum pernah dianalisa
    let analysis = script.lastAnalysis;
    if (!analysis) {
      analysis = await analyzer.analyzeScript(script.id, body);
    }
    if (analysis.status === 'invalid') {
      return res.status(400).json({
        error: 'Skrip tidak lolos analisa. Perbaiki error terlebih dahulu.',
        analysis,
      });
    }

    const params = presets.validateRenderParams(body);
    const useAudio = body.useAudio !== false;
    const audioResolved = await audio.resolveEffectiveAudio({
      script,
      scriptMeta: analysis.meta || {},
      audioId: body.audioId || null,
      useAudio,
    });
    const audioOptions = audio.normalizeAudioOptions(body.audioOptions || {});

    const job = queue.enqueue({
      script,
      params,
      audioResolved,
      audioOptions,
      title: body.title || analysis.meta?.title || script.name,
      legacyMode: Boolean(analysis.legacyMode),
    });

    res.json({ jobId: job.id, job });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Gagal memulai render.' });
  }
});

app.get('/api/jobs', (_req, res) => {
  res.json({ jobs: queue.listJobs() });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = queue.getJobSummary(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan.' });
  res.json({ job });
});

app.get('/api/jobs/:id/events', (req, res) => {
  const job = queue.getJobSummary(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan.' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  queue.subscribe(req.params.id, res);
});

app.post('/api/jobs/:id/cancel', async (req, res) => {
  const result = await queue.cancelJob(req.params.id);
  if (!result.ok) return res.status(404).json({ error: result.error });
  res.json(result);
});

// ============================================================================
// GALLERY ENDPOINTS
// ============================================================================
function streamFileWithRange(req, res, filePath, contentType = null) {
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File tidak ditemukan.' });
  }
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const mime = contentType || (
    ext === '.mp4' ? 'video/mp4'
      : (ext === '.mp3' || ext === '.mpeg' || ext === '.mpga' || ext === '.mp2') ? 'audio/mpeg'
        : (ext === '.wav' || ext === '.wave') ? 'audio/wav'
          : ext === '.m4a' ? 'audio/mp4'
            : (ext === '.ogg' || ext === '.oga') ? 'audio/ogg'
              : ext === '.aac' ? 'audio/aac'
                : ext === '.flac' ? 'audio/flac'
                  : ext === '.opus' ? 'audio/opus'
                    : (ext === '.webm' || ext === '.weba') ? 'audio/webm'
                      : 'application/octet-stream'
  );

  const range = req.headers.range;
  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(fileSize - 1, parseInt(match[2], 10)) : (fileSize - 1);
    if (start >= fileSize || end < start) {
      return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': mime,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

app.get('/api/gallery', (_req, res) => {
  res.json({ items: storage.listGallery() });
});

app.get('/api/gallery/:id/video', (req, res) => {
  try {
    const item = storage.getOutput(req.params.id);
    if (!item || !item.videoExists) return res.status(404).json({ error: 'Video tidak ditemukan.' });
    streamFileWithRange(req, res, item.videoPath, 'video/mp4');
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/gallery/:id/thumb', (req, res) => {
  try {
    const item = storage.getOutput(req.params.id);
    if (!item || !item.thumbExists) return res.status(404).json({ error: 'Thumbnail tidak ditemukan.' });
    res.sendFile(item.thumbPath);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/gallery/:id/download', (req, res) => {
  try {
    const item = storage.getOutput(req.params.id);
    if (!item || !item.videoExists) return res.status(404).json({ error: 'Video tidak ditemukan.' });
    const safeTitle = storage.sanitizeFilename(item.title || 'render', 'render').replace(/\.mp4$/i, '');
    res.download(item.videoPath, `${safeTitle}.mp4`);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/gallery/:id', (req, res) => {
  try {
    const ok = storage.deleteOutput(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Item galeri tidak ditemukan.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/gallery/:id/rerender', async (req, res) => {
  try {
    const item = storage.getOutput(req.params.id);
    if (!item) return res.status(404).json({ error: 'Item galeri tidak ditemukan.' });

    const script = storage.getScript(item.scriptId);
    if (!script) {
      return res.status(404).json({ error: 'Skrip asli sudah dihapus dari perpustakaan.' });
    }

    let analysis = script.lastAnalysis;
    if (!analysis) {
      analysis = await analyzer.analyzeScript(script.id, {
        width: item.width,
        height: item.height,
        fps: item.fps,
        duration: item.duration,
      });
    }
    if (analysis.status === 'invalid') {
      return res.status(400).json({ error: 'Skrip asli tidak lolos analisa.' });
    }

    const params = presets.validateRenderParams({
      width: item.width,
      height: item.height,
      fps: item.fps,
      duration: item.duration,
      quality: item.quality,
      crf: item.crf,
      preset: item.preset,
      bitrateKbps: item.bitrateKbps,
    });

    const audioResolved = await audio.resolveEffectiveAudio({
      script,
      scriptMeta: analysis.meta || {},
      useAudio: item.hasAudio,
    });
    const audioOptions = audio.normalizeAudioOptions(item.audioOptions || {});

    const job = queue.enqueue({
      script,
      params,
      audioResolved,
      audioOptions,
      title: `${item.title} (Ulang)`,
      legacyMode: Boolean(analysis.legacyMode),
    });

    res.json({ jobId: job.id, job });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Gagal menjadwalkan render ulang.' });
  }
});

// Penangan error global (termasuk Multer limit error)
app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Ukuran file melebihi batas maksimal upload.' });
  }
  res.status(500).json({ error: err ? err.message : 'Terjadi kesalahan pada server.' });
});

// ============================================================================
// STARTUP & PEMBERSIHAN BERKALA
// ============================================================================
function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push({ iface: name, address: iface.address });
      }
    }
  }
  return ips;
}

storage.cleanupOldTempAndJobs(queue.getActiveJobIds());
const cleanupTimer = setInterval(() => {
  storage.cleanupOldTempAndJobs(queue.getActiveJobIds());
}, config.cleanupIntervalMs);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

app.listen(config.port, config.host, async () => {
  const ips = getLocalIpAddresses();
  console.log('');
  console.log('===============================================');
  console.log('  Render Studio siap digunakan');
  console.log('===============================================');
  console.log(`  Lokal : http://localhost:${config.port}`);
  if (ips.length > 0) {
    for (const item of ips) {
      console.log(`  LAN   : http://${item.address}:${config.port} (${item.iface})`);
    }
  } else {
    console.log(`  LAN   : http://0.0.0.0:${config.port}`);
  }
  console.log(`  PIN   : ${auth.pinEnabled ? 'Aktif (wajib login)' : 'Nonaktif'}`);

  const bins = await ffmpeg.checkBinaries();
  console.log(`  FFmpeg: ${bins.ffmpeg ? 'Siap' : 'TIDAK DITEMUKAN'}`);
  const py = await rendererPy.checkPythonSupport();
  console.log(`  Python: ${py.available ? (py.pillow ? 'Siap (Pillow)' : 'Siap (tanpa Pillow)') : 'Tidak tersedia'}`);
  console.log('===============================================');
  console.log('');
});
