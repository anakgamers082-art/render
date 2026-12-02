'use strict';

const fs = require('fs');
const { spawn, execFile } = require('child_process');

let cachedBinaries = null;

function execBinary(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').toString(),
        stderr: (stderr || '').toString(),
        error: err ? err.message : null,
      });
    });
  });
}

/**
 * Periksa ketersediaan ffmpeg dan ffprobe di sistem.
 */
async function checkBinaries(force = false) {
  if (cachedBinaries && !force) return cachedBinaries;

  const [ff, fp] = await Promise.all([
    execBinary('ffmpeg', ['-version']),
    execBinary('ffprobe', ['-version']),
  ]);

  const ffmpegVersion = ff.ok ? (ff.stdout.split('\n')[0] || 'ffmpeg terpasang').trim() : null;
  const ffprobeVersion = fp.ok ? (fp.stdout.split('\n')[0] || 'ffprobe terpasang').trim() : null;

  cachedBinaries = {
    ffmpeg: ff.ok,
    ffprobe: fp.ok,
    ffmpegVersion,
    ffprobeVersion,
    error: !ff.ok
      ? 'ffmpeg tidak ditemukan. Di Termux jalankan: pkg install ffmpeg'
      : !fp.ok
        ? 'ffprobe tidak ditemukan. Di Termux jalankan: pkg install ffmpeg'
        : null,
  };
  return cachedBinaries;
}

/**
 * Analisa metadata file media menggunakan ffprobe.
 */
async function probeMedia(filePath) {
  const bins = await checkBinaries();
  if (!bins.ffprobe) {
    throw new Error('ffprobe tidak tersedia di sistem.');
  }

  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 10000 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(`Gagal membaca media dengan ffprobe: ${stderr || err.message}`));
        }
        try {
          const data = JSON.parse(stdout || '{}');
          const streams = Array.isArray(data.streams) ? data.streams : [];
          const format = data.format || {};
          const audioStream = streams.find((s) => s.codec_type === 'audio') || null;
          const videoStream = streams.find((s) => s.codec_type === 'video') || null;

          let durationSec = parseFloat(format.duration);
          if (!Number.isFinite(durationSec) && audioStream && audioStream.duration) {
            durationSec = parseFloat(audioStream.duration);
          }
          if (!Number.isFinite(durationSec) && videoStream && videoStream.duration) {
            durationSec = parseFloat(videoStream.duration);
          }

          resolve({
            durationSec: Number.isFinite(durationSec) ? Math.max(0, durationSec) : 0,
            formatName: format.format_name || '',
            audioStream,
            videoStream,
            codec: audioStream ? audioStream.codec_name : (videoStream ? videoStream.codec_name : null),
            sampleRate: audioStream && audioStream.sample_rate ? parseInt(audioStream.sample_rate, 10) : null,
            channels: audioStream && audioStream.channels ? parseInt(audioStream.channels, 10) : null,
          });
        } catch (parseErr) {
          reject(new Error(`Output ffprobe tidak valid: ${parseErr.message}`));
        }
      }
    );
  });
}

/**
 * Susun filter audio FFmpeg untuk volume, offset, loop/pad/potong, serta fade in/out.
 */
function buildAudioFilter(audioInfo, targetDuration, audioOptions = {}, inputIndex = 1) {
  const duration = Math.max(0.1, Number(targetDuration) || 1);
  const offset = Math.max(0, Number(audioOptions.offset) || 0);
  const volumePct = Math.max(0, Math.min(200, Number(audioOptions.volume ?? 100)));
  const volumeFactor = (volumePct / 100).toFixed(3);
  const fadeIn = Math.max(0, Math.min(duration, Number(audioOptions.fadeIn) || 0));
  const userFadeOut = Math.max(0, Math.min(duration, Number(audioOptions.fadeOut) || 0));
  const loop = Boolean(audioOptions.loop);

  const rawAudioDur = audioInfo && Number.isFinite(audioInfo.durationSec) ? audioInfo.durationSec : 0;
  const remainingAudioDur = Math.max(0, rawAudioDur - offset);
  const audioLonger = remainingAudioDur > duration + 0.05;

  // Jika audio lebih panjang dari video, terapkan fade out minimal 0.5 detik di akhir
  let effectiveFadeOut = userFadeOut;
  if (audioLonger && effectiveFadeOut <= 0) {
    effectiveFadeOut = Math.min(0.5, duration * 0.25);
  }

  const filters = [];
  if (offset > 0) {
    filters.push(`atrim=start=${offset.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
  } else {
    filters.push('asetpts=PTS-STARTPTS');
  }

  if (remainingAudioDur <= 0.05) {
    // Jika offset melewati akhir audio, hasilkan senyap
    filters.push(`apad=whole_dur=${duration.toFixed(3)}`);
  } else if (remainingAudioDur < duration - 0.05) {
    if (loop) {
      filters.push('aloop=loop=-1:size=2147483647');
      filters.push(`atrim=duration=${duration.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
    } else {
      filters.push(`apad=whole_dur=${duration.toFixed(3)}`);
    }
  } else {
    filters.push(`atrim=duration=${duration.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
  }

  if (Math.abs(volumePct - 100) > 0.1) {
    filters.push(`volume=${volumeFactor}`);
  }
  if (fadeIn > 0.01) {
    filters.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
  }
  if (effectiveFadeOut > 0.01) {
    const fadeStart = Math.max(0, duration - effectiveFadeOut);
    filters.push(`afade=t=out:st=${fadeStart.toFixed(3)}:d=${effectiveFadeOut.toFixed(3)}`);
  }

  return `[${inputIndex}:a]${filters.join(',')}[aout]`;
}

/**
 * Susun argumen FFmpeg untuk render video dari pipe raw RGBA (+ opsional audio).
 */
function buildFfmpegArgs({
  width,
  height,
  fps,
  duration,
  crf = 23,
  preset = 'veryfast',
  bitrateKbps = null,
  outputPath,
  audioPath = null,
  audioInfo = null,
  audioOptions = {},
}) {
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'info',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    '-s', `${width}x${height}`,
    '-r', String(fps),
    '-i', 'pipe:0',
  ];

  const hasAudio = Boolean(audioPath);
  if (hasAudio) {
    args.push('-i', audioPath);
  }

  if (hasAudio) {
    const filterComplex = buildAudioFilter(audioInfo, duration, audioOptions, 1);
    args.push('-filter_complex', filterComplex);
    args.push('-map', '0:v', '-map', '[aout]');
  } else {
    args.push('-map', '0:v');
  }

  args.push(
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', preset
  );

  if (bitrateKbps) {
    args.push('-b:v', `${bitrateKbps}k`, '-maxrate', `${Math.round(bitrateKbps * 1.5)}k`, '-bufsize', `${bitrateKbps * 2}k`);
  } else {
    args.push('-crf', String(crf));
  }

  if (hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2');
  } else {
    args.push('-an');
  }

  args.push('-t', duration.toFixed(3), '-movflags', '+faststart', outputPath);
  return args;
}

/**
 * Terjemahkan error teknis FFmpeg ke pesan Bahasa Indonesia yang jelas.
 */
function parseFfmpegError(stderrText = '') {
  const text = String(stderrText);
  if (/libx264/i.test(text) && /Unknown encoder/i.test(text)) {
    return 'Encoder libx264 tidak tersedia di FFmpeg perangkat ini.';
  }
  if (/Invalid data found when processing input/i.test(text)) {
    return 'Format file audio atau video tidak valid / rusak.';
  }
  if (/No space left on device/i.test(text)) {
    return 'Penyimpanan perangkat penuh saat menulis file video.';
  }
  if (/height not divisible by 2|width not divisible by 2/i.test(text)) {
    return 'Resolusi video harus memiliki lebar dan tinggi kelipatan 2 (angka genap).';
  }
  if (/Permission denied/i.test(text)) {
    return 'Izin akses ditolak saat FFmpeg mencoba menulis file output.';
  }
  const lines = text.trim().split('\n').filter(Boolean);
  const tail = lines.slice(-3).join(' | ');
  return tail ? `FFmpeg gagal memproses video: ${tail}` : 'FFmpeg berhenti dengan error tidak dikenal.';
}

/**
 * Jalankan FFmpeg dengan input pipe stdin dan pemantauan progress.
 */
function spawnFfmpegProcess({ args, logPath, onLog, onProgress }) {
  const logStream = logPath ? fs.createWriteStream(logPath, { flags: 'a' }) : null;
  if (logStream) {
    logStream.write(`[FFmpeg] ffmpeg ${args.join(' ')}\n`);
  }

  const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderrBuffer = '';
  let lineBuffer = '';

  proc.stderr.on('data', (chunk) => {
    const str = chunk.toString('utf8');
    stderrBuffer += str;
    if (stderrBuffer.length > 64000) {
      stderrBuffer = stderrBuffer.slice(-32000);
    }
    if (logStream && !logStream.destroyed) {
      logStream.write(str);
    }

    lineBuffer += str;
    const parts = lineBuffer.split(/[\r\n]+/);
    lineBuffer = parts.pop() || '';
    for (const line of parts) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (onLog) onLog(trimmed);
      const frameMatch = trimmed.match(/frame=\s*(\d+)/);
      const fpsMatch = trimmed.match(/fps=\s*([\d.]+)/);
      if (frameMatch && onProgress) {
        onProgress({
          ffmpegFrame: parseInt(frameMatch[1], 10),
          ffmpegFps: fpsMatch ? parseFloat(fpsMatch[1]) : 0,
        });
      }
    }
  });

  const donePromise = new Promise((resolve, reject) => {
    proc.on('error', (err) => {
      if (logStream && !logStream.destroyed) logStream.end();
      reject(new Error(`Gagal menjalankan ffmpeg: ${err.message}`));
    });

    proc.on('close', (code, signal) => {
      if (logStream && !logStream.destroyed) logStream.end();
      if (code === 0) {
        resolve({ code, stderr: stderrBuffer });
      } else {
        const err = new Error(parseFfmpegError(stderrBuffer));
        err.exitCode = code;
        err.signal = signal;
        err.stderr = stderrBuffer;
        reject(err);
      }
    });
  });

  return { proc, donePromise };
}

/**
 * Buat thumbnail JPEG dari video di posisi ~30% durasi.
 */
function generateThumbnail(videoPath, thumbPath, durationSec = 5) {
  const seekSec = Math.max(0, Math.min(durationSec - 0.1, durationSec * 0.3));
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      [
        '-y',
        '-ss', seekSec.toFixed(2),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', 'scale=480:-2',
        '-q:v', '4',
        thumbPath,
      ],
      { timeout: 15000 },
      (err, _stdout, stderr) => {
        if (err) {
          return reject(new Error(`Gagal membuat thumbnail: ${parseFfmpegError(stderr || err.message)}`));
        }
        resolve(thumbPath);
      }
    );
  });
}

/**
 * Gabungkan audio ke video hasil Mode Legacy jika video belum memiliki trek audio.
 */
async function muxAudioIntoLegacyVideo({
  rawVideoPath,
  outputPath,
  duration,
  audioPath,
  audioInfo,
  audioOptions,
  logPath,
}) {
  const probe = await probeMedia(rawVideoPath).catch(() => null);
  const finalDuration = (probe && probe.durationSec > 0) ? probe.durationSec : duration;

  if (!audioPath || (probe && probe.audioStream)) {
    fs.copyFileSync(rawVideoPath, outputPath);
    return { audioMuxed: Boolean(probe && probe.audioStream), fallbackNoAudio: false };
  }

  const filterComplex = buildAudioFilter(audioInfo, finalDuration, audioOptions, 1);
  const args = [
    '-y',
    '-i', rawVideoPath,
    '-i', audioPath,
    '-filter_complex', filterComplex,
    '-map', '0:v',
    '-map', '[aout]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-t', finalDuration.toFixed(3),
    '-movflags', '+faststart',
    outputPath,
  ];

  const logStream = logPath ? fs.createWriteStream(logPath, { flags: 'a' }) : null;
  try {
    await new Promise((resolve, reject) => {
      execFile('ffmpeg', args, { timeout: 120000 }, (err, _out, stderr) => {
        if (logStream && !logStream.destroyed) logStream.write(stderr || '');
        if (err) return reject(new Error(parseFfmpegError(stderr || err.message)));
        resolve();
      });
    });
    if (logStream && !logStream.destroyed) logStream.end();
    return { audioMuxed: true, fallbackNoAudio: false };
  } catch (err) {
    if (logStream && !logStream.destroyed) {
      logStream.write(`[Peringatan] Gagal mux audio legacy (${err.message}). Melanjutkan tanpa audio.\n`);
      logStream.end();
    }
    fs.copyFileSync(rawVideoPath, outputPath);
    return { audioMuxed: false, fallbackNoAudio: true, warning: err.message };
  }
}

module.exports = {
  checkBinaries,
  probeMedia,
  buildAudioFilter,
  buildFfmpegArgs,
  parseFfmpegError,
  spawnFfmpegProcess,
  generateThumbnail,
  muxAudioIntoLegacyVideo,
};
