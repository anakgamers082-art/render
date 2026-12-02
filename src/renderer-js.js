'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('../config');
const ffmpeg = require('./ffmpeg');
const sandboxRunner = require('./sandbox-runner');

/**
 * Render segmen frame JS (preview klip atau render final) dengan satu sumber kebenaran sandbox-runner.
 */
async function renderJsVideo({
  script,
  width,
  height,
  fps,
  duration,
  startFrame = 0,
  endFrame = null,
  crf = 23,
  preset = 'veryfast',
  bitrateKbps = null,
  outputPath,
  audioPath = null,
  audioInfo = null,
  audioOptions = {},
  workDir,
  logPath,
  timeoutMs = config.renderTimeoutMs,
  onProgress,
  onLog,
  registerProcess,
}) {
  const totalScriptFrames = Math.max(1, Math.round(duration * fps));
  const finalEndFrame = endFrame !== null ? endFrame : (totalScriptFrames - 1);
  const clipDuration = Math.max(0.1, (finalEndFrame - startFrame + 1) / fps);

  const runOnce = async (useAudioPath, useAudioInfo) => {
    const ffArgs = ffmpeg.buildFfmpegArgs({
      width,
      height,
      fps,
      duration: clipDuration,
      crf,
      preset,
      bitrateKbps,
      outputPath,
      audioPath: useAudioPath,
      audioInfo: useAudioInfo,
      audioOptions,
    });

    const { proc: ffProc, donePromise: ffDone } = ffmpeg.spawnFfmpegProcess({
      args: ffArgs,
      logPath,
      onLog,
    });

    const { child: workerProc, taskFile } = sandboxRunner.runSandboxTask({
      mode: 'stream-frames',
      filesDir: script.filesDir,
      entryAbs: script.entryAbs,
      assetsDir: script.assetsDir,
      width,
      height,
      fps,
      duration,
      startFrame,
      endFrame: finalEndFrame,
    }, { workDir, timeoutMs });

    if (registerProcess) {
      registerProcess({ workerProc, ffProc, taskFile });
    }

    let cancelled = false;
    let timedOut = false;
    let workerStderr = '';

    const timer = setTimeout(() => {
      timedOut = true;
      try { workerProc.kill('SIGKILL'); } catch (_) {}
      try { ffProc.kill('SIGKILL'); } catch (_) {}
    }, timeoutMs);

    // Pipe stdout (raw RGBA frames) ke stdin FFmpeg dengan backpressure otomatis Node stream.pipe
    workerProc.stdout.pipe(ffProc.stdin);

    workerProc.stdout.on('error', () => {});
    ffProc.stdin.on('error', () => {});

    let errLineBuf = '';
    workerProc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      errLineBuf += text;
      const lines = errLineBuf.split(/[\r\n]+/);
      errLineBuf = lines.pop() || '';
      for (const line of lines) {
        if (!line) continue;
        if (line.startsWith('__RS_PROGRESS__:')) {
          try {
            const p = JSON.parse(line.slice('__RS_PROGRESS__:'.length));
            if (onProgress) onProgress(p);
          } catch (_) {}
        } else {
          workerStderr += line + '\n';
          if (onLog) onLog(line);
          if (logPath) {
            try { fs.appendFileSync(logPath, `[JS] ${line}\n`); } catch (_) {}
          }
        }
      }
    });

    const workerDone = new Promise((resolve, reject) => {
      workerProc.on('error', (err) => reject(new Error(`Gagal menjalankan worker JS: ${err.message}`)));
      workerProc.on('close', (code, signal) => {
        try { fs.rmSync(taskFile, { force: true }); } catch (_) {}
        if (timedOut) {
          return reject(new Error(`Render melebihi batas waktu (${Math.round(timeoutMs / 60000)} menit).`));
        }
        if (signal === 'SIGTERM' || signal === 'SIGKILL') {
          cancelled = true;
          return reject(new Error('Proses render dibatalkan.'));
        }
        if (code !== 0) {
          return reject(new Error(workerStderr.trim() || `Worker JS berhenti dengan kode ${code}`));
        }
        resolve();
      });
    });

    try {
      await Promise.all([workerDone, ffDone]);
    } catch (err) {
      try { workerProc.kill('SIGKILL'); } catch (_) {}
      try { ffProc.kill('SIGKILL'); } catch (_) {}
      err.cancelled = cancelled;
      throw err;
    } finally {
      clearTimeout(timer);
      try { fs.rmSync(taskFile, { force: true }); } catch (_) {}
    }
  };

  try {
    await runOnce(audioPath, audioInfo);
    return { audioFallback: false };
  } catch (err) {
    // Jika proses audio gagal di tengah, ulangi sekali tanpa audio agar render tetap terselamatkan
    if (audioPath && !err.cancelled && !/dibatalkan/i.test(err.message)) {
      const warnMsg = `Gagal menggabungkan audio (${err.message}). Mengulangi render tanpa audio...`;
      if (onLog) onLog(warnMsg);
      if (logPath) {
        try { fs.appendFileSync(logPath, `[Peringatan] ${warnMsg}\n`); } catch (_) {}
      }
      try { fs.rmSync(outputPath, { force: true }); } catch (_) {}
      await runOnce(null, null);
      return { audioFallback: true, warning: warnMsg };
    }
    throw err;
  }
}

/**
 * Jalankan Mode Legacy JS: skrip menulis sendiri ke env OUTPUT_PATH.
 */
async function renderJsLegacy({
  script,
  width,
  height,
  fps,
  duration,
  outputPath,
  audioPath = null,
  audioInfo = null,
  audioOptions = {},
  workDir,
  logPath,
  timeoutMs = config.renderTimeoutMs,
  onLog,
  registerProcess,
}) {
  const rawLegacyOut = path.join(workDir, 'legacy_raw.mp4');
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${config.workerMemoryLimitMb}`, script.entryAbs],
    {
      cwd: path.dirname(script.entryAbs),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH || '',
        HOME: process.env.HOME || workDir,
        OUTPUT_PATH: rawLegacyOut,
        WIDTH: String(width),
        HEIGHT: String(height),
        FPS: String(fps),
        DURATION: String(duration),
        ASSETS_DIR: script.assetsDir,
      },
    }
  );

  if (registerProcess) registerProcess({ workerProc: child });

  let stderrBuf = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch (_) {}
  }, timeoutMs);

  const appendLog = (prefix, chunk) => {
    const text = chunk.toString('utf8');
    stderrBuf += text;
    if (onLog) onLog(`${prefix} ${text.trim()}`);
    if (logPath) {
      try { fs.appendFileSync(logPath, `${prefix} ${text}`); } catch (_) {}
    }
  };

  child.stdout.on('data', (c) => appendLog('[Legacy]', c));
  child.stderr.on('data', (c) => appendLog('[Legacy err]', c));

  await new Promise((resolve, reject) => {
    child.on('error', (err) => reject(err));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Skrip Mode Legacy melebihi batas waktu.'));
      if (signal === 'SIGTERM' || signal === 'SIGKILL') return reject(new Error('Proses render dibatalkan.'));
      if (code !== 0) return reject(new Error(stderrBuf.trim() || `Skrip Legacy keluar dengan kode ${code}`));
      resolve();
    });
  });

  if (!fs.existsSync(rawLegacyOut)) {
    throw new Error('Skrip Mode Legacy selesai tetapi tidak menghasilkan file di OUTPUT_PATH.');
  }

  const muxRes = await ffmpeg.muxAudioIntoLegacyVideo({
    rawVideoPath: rawLegacyOut,
    outputPath,
    duration,
    audioPath,
    audioInfo,
    audioOptions,
    logPath,
  });

  return { audioFallback: muxRes.fallbackNoAudio, warning: muxRes.warning || null };
}

module.exports = {
  renderJsVideo,
  renderJsLegacy,
};
