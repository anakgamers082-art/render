'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const storage = require('./storage');
const ffmpeg = require('./ffmpeg');
const audio = require('./audio');
const rendererJs = require('./renderer-js');
const rendererPy = require('./renderer-py');

/**
 * Antrian job render: maksimal 1 job aktif pada satu waktu.
 * Mendukung SSE progress real-time dengan heartbeat, cancel, dan pembersihan file parsial.
 */
class RenderQueue {
  constructor() {
    this.jobs = new Map();
    this.queue = [];
    this.activeJobId = null;
    this.subscribers = new Map(); // jobId -> Set<res>
    this.activeProcesses = new Map(); // jobId -> { workerProc, ffProc, taskFile }
  }

  getActiveJobIds() {
    const active = new Set(this.queue);
    if (this.activeJobId) active.add(this.activeJobId);
    return active;
  }

  enqueue({ script, params, audioResolved, audioOptions, title, legacyMode = false }) {
    if (this.queue.length >= config.maxQueuedJobs) {
      throw new Error(`Antrian penuh (maksimal ${config.maxQueuedJobs} job menunggu).`);
    }

    const jobId = storage.generateId('job');
    const job = {
      id: jobId,
      scriptId: script.id,
      scriptName: script.name,
      language: script.language,
      legacyMode: Boolean(legacyMode),
      title: (title && String(title).trim()) || script.name || 'Video Render',
      status: 'queued',
      params,
      audio: {
        hasAudio: Boolean(audioResolved && audioResolved.hasAudio),
        source: audioResolved ? audioResolved.source : null,
        label: audioResolved ? audioResolved.label : null,
        absPath: audioResolved ? audioResolved.absPath : null,
        durationSec: audioResolved ? audioResolved.durationSec : 0,
        codec: audioResolved ? audioResolved.codec : null,
        options: audioOptions,
      },
      progress: {
        frame: 0,
        totalFrames: params.totalFrames,
        percent: 0,
        renderFps: 0,
        etaSec: null,
      },
      logs: [],
      audioFallback: false,
      result: null,
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };

    this.jobs.set(jobId, job);
    this.queue.push(jobId);
    this._scheduleNext();
    return this.getJobSummary(jobId);
  }

  getJobSummary(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      id: job.id,
      scriptId: job.scriptId,
      scriptName: job.scriptName,
      language: job.language,
      legacyMode: job.legacyMode,
      title: job.title,
      status: job.status,
      params: job.params,
      audio: {
        hasAudio: job.audio.hasAudio,
        source: job.audio.source,
        label: job.audio.label,
        durationSec: job.audio.durationSec,
      },
      progress: job.progress,
      logs: job.logs.slice(-60),
      audioFallback: job.audioFallback,
      result: job.result,
      error: job.error,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    };
  }

  listJobs() {
    return Array.from(this.jobs.values())
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 30)
      .map((j) => this.getJobSummary(j.id))
      .filter(Boolean);
  }

  subscribe(jobId, res) {
    if (!this.subscribers.has(jobId)) {
      this.subscribers.set(jobId, new Set());
    }
    const set = this.subscribers.get(jobId);
    set.add(res);

    const summary = this.getJobSummary(jobId);
    if (summary) {
      this._sendEvent(res, 'snapshot', summary);
    }

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch (_) {
        clearInterval(heartbeat);
      }
    }, 15000);

    res.on('close', () => {
      clearInterval(heartbeat);
      set.delete(res);
      if (set.size === 0) this.subscribers.delete(jobId);
    });
  }

  _sendEvent(res, eventName, payload) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch (_) {}
  }

  _broadcast(jobId, eventName, payload) {
    const set = this.subscribers.get(jobId);
    if (!set) return;
    for (const res of set) {
      this._sendEvent(res, eventName, payload);
    }
  }

  _appendLog(job, line) {
    if (!line) return;
    job.logs.push(line);
    if (job.logs.length > 200) job.logs.shift();
    this._broadcast(job.id, 'log', { line });
  }

  async cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, error: 'Job tidak ditemukan.' };

    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return { ok: true, status: job.status };
    }

    if (job.status === 'queued') {
      this.queue = this.queue.filter((id) => id !== jobId);
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
      this._appendLog(job, 'Job dibatalkan sebelum dimulai.');
      this._broadcast(jobId, 'cancelled', this.getJobSummary(jobId));
      return { ok: true, status: 'cancelled' };
    }

    // Job sedang berjalan
    job.status = 'cancelled';
    job.finishedAt = new Date().toISOString();
    const procs = this.activeProcesses.get(jobId);
    if (procs) {
      if (procs.workerProc) {
        try { procs.workerProc.kill('SIGKILL'); } catch (_) {}
      }
      if (procs.ffProc) {
        try { procs.ffProc.kill('SIGKILL'); } catch (_) {}
      }
      if (procs.taskFile) {
        try { fs.rmSync(procs.taskFile, { force: true }); } catch (_) {}
      }
      this.activeProcesses.delete(jobId);
    }

    this._appendLog(job, 'Render dibatalkan oleh pengguna. File parsial dibersihkan.');
    this._broadcast(jobId, 'cancelled', this.getJobSummary(jobId));
    return { ok: true, status: 'cancelled' };
  }

  _scheduleNext() {
    if (this.activeJobId || this.queue.length === 0) return;
    const nextId = this.queue.shift();
    if (!nextId) return;
    const job = this.jobs.get(nextId);
    if (!job || job.status === 'cancelled') {
      this._scheduleNext();
      return;
    }

    this.activeJobId = nextId;
    this._runJob(job).finally(() => {
      this.activeProcesses.delete(job.id);
      if (this.activeJobId === job.id) {
        this.activeJobId = null;
      }
      this._scheduleNext();
    });
  }

  async _runJob(job) {
    const jobDir = storage.createJobDir(job.id);
    const logPath = path.join(jobDir, 'log.txt');
    const tempVideoPath = path.join(jobDir, 'render_tmp.mp4');

    job.status = 'running';
    job.startedAt = new Date().toISOString();
    this._appendLog(job, `Memulai render ${job.params.width}x${job.params.height} @ ${job.params.fps}fps (${job.params.duration} dtk)...`);
    this._broadcast(job.id, 'status', this.getJobSummary(job.id));

    const script = storage.getScript(job.scriptId);
    if (!script) {
      job.status = 'failed';
      job.error = 'Skrip tidak ditemukan lagi.';
      job.finishedAt = new Date().toISOString();
      this._broadcast(job.id, 'error', this.getJobSummary(job.id));
      return;
    }

    const startWallMs = Date.now();
    const totalFrames = job.params.totalFrames;

    const handleProgress = ({ frame, total, renderFps }) => {
      if (job.status === 'cancelled') return;
      const done = Math.min(totalFrames, frame || 0);
      const percent = Math.min(99, Math.round((done / Math.max(1, total || totalFrames)) * 100));
      const remaining = Math.max(0, (total || totalFrames) - done);
      const etaSec = renderFps > 0 ? Math.round((remaining / renderFps) * 10) / 10 : null;
      job.progress = {
        frame: done,
        totalFrames,
        percent,
        renderFps: renderFps || 0,
        etaSec,
      };
      this._broadcast(job.id, 'progress', job.progress);
    };

    try {
      let renderOutcome = { audioFallback: false };
      const commonOpts = {
        script,
        width: job.params.width,
        height: job.params.height,
        fps: job.params.fps,
        duration: job.params.duration,
        crf: job.params.crf,
        preset: job.params.preset,
        bitrateKbps: job.params.bitrateKbps,
        outputPath: tempVideoPath,
        audioPath: job.audio.hasAudio ? job.audio.absPath : null,
        audioInfo: job.audio.hasAudio ? { durationSec: job.audio.durationSec, codec: job.audio.codec } : null,
        audioOptions: job.audio.options,
        workDir: jobDir,
        logPath,
        onProgress: handleProgress,
        onLog: (line) => this._appendLog(job, line),
        registerProcess: (procs) => this.activeProcesses.set(job.id, procs),
      };

      if (job.language === 'js') {
        renderOutcome = job.legacyMode
          ? await rendererJs.renderJsLegacy(commonOpts)
          : await rendererJs.renderJsVideo(commonOpts);
      } else {
        renderOutcome = job.legacyMode
          ? await rendererPy.renderPythonLegacy(commonOpts)
          : await rendererPy.renderPythonVideo(commonOpts);
      }

      if (job.status === 'cancelled') {
        try { fs.rmSync(tempVideoPath, { force: true }); } catch (_) {}
        return;
      }

      if (renderOutcome.audioFallback) {
        job.audioFallback = true;
        job.audio.hasAudio = false;
        job.audio.source = null;
        this._appendLog(job, 'Render selesai tanpa audio karena audio gagal digabungkan.');
      }

      // Pindahkan ke folder output galeri
      const outputId = storage.generateId('vid');
      const outDir = path.join(config.dirs.output, outputId);
      fs.mkdirSync(outDir, { recursive: true });

      const finalVideoPath = path.join(outDir, 'video.mp4');
      const finalThumbPath = path.join(outDir, 'thumb.jpg');
      fs.renameSync(tempVideoPath, finalVideoPath);

      const probeOut = await ffmpeg.probeMedia(finalVideoPath).catch(() => null);
      const actualDuration = (probeOut && probeOut.durationSec > 0) ? probeOut.durationSec : job.params.duration;

      try {
        await ffmpeg.generateThumbnail(finalVideoPath, finalThumbPath, actualDuration);
      } catch (thumbErr) {
        this._appendLog(job, `Catatan: thumbnail gagal dibuat (${thumbErr.message}).`);
      }

      const stat = fs.statSync(finalVideoPath);
      const renderTimeSec = Math.round(((Date.now() - startWallMs) / 1000) * 10) / 10;

      const outputMeta = {
        id: outputId,
        title: job.title,
        scriptId: job.scriptId,
        scriptName: job.scriptName,
        language: job.language,
        legacyMode: job.legacyMode,
        width: job.params.width,
        height: job.params.height,
        fps: job.params.fps,
        duration: Math.round(actualDuration * 100) / 100,
        quality: job.params.quality,
        crf: job.params.crf,
        preset: job.params.preset,
        bitrateKbps: job.params.bitrateKbps,
        sizeBytes: stat.size,
        renderTimeSec,
        hasAudio: Boolean(probeOut ? probeOut.audioStream : job.audio.hasAudio),
        audioSource: job.audio.hasAudio ? job.audio.source : null,
        audioLabel: job.audio.hasAudio ? job.audio.label : null,
        audioDuration: job.audio.hasAudio ? job.audio.durationSec : 0,
        audioOptions: job.audio.options,
        createdAt: new Date().toISOString(),
      };

      storage.createOutputRecord(outputId, outputMeta);

      job.status = 'completed';
      job.finishedAt = new Date().toISOString();
      job.progress = {
        frame: totalFrames,
        totalFrames,
        percent: 100,
        renderFps: job.progress.renderFps,
        etaSec: 0,
      };
      job.result = outputMeta;

      this._appendLog(job, `Render selesai dalam ${renderTimeSec} detik (${(stat.size / (1024 * 1024)).toFixed(2)} MB).`);
      this._broadcast(job.id, 'done', this.getJobSummary(job.id));

      // Bersihkan file sementara di folder job, sisakan log.txt untuk referensi
      for (const f of fs.readdirSync(jobDir)) {
        if (f !== 'log.txt') {
          fs.rmSync(path.join(jobDir, f), { recursive: true, force: true });
        }
      }
    } catch (err) {
      if (job.status === 'cancelled') {
        try { fs.rmSync(tempVideoPath, { force: true }); } catch (_) {}
        return;
      }
      job.status = 'failed';
      job.error = err.message || 'Render gagal.';
      job.finishedAt = new Date().toISOString();
      this._appendLog(job, `ERROR: ${job.error}`);
      try { fs.rmSync(tempVideoPath, { force: true }); } catch (_) {}
      this._broadcast(job.id, 'error', this.getJobSummary(job.id));
    }
  }
}

module.exports = new RenderQueue();
