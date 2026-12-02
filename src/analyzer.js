'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const storage = require('./storage');
const ffmpeg = require('./ffmpeg');
const audio = require('./audio');
const presets = require('./presets');
const sandboxRunner = require('./sandbox-runner');
const rendererPy = require('./renderer-py');

/**
 * Pola berbahaya (diblokir -> status invalid) dan pola mencurigakan (warning).
 */
const JS_BLOCKED_PATTERNS = [
  { regex: /\bchild_process\b|node:child_process/, label: 'Penggunaan modul child_process diblokir.' },
  { regex: /\brequire\s*\(\s*['"](?:node:)?(?:net|http|https|http2|dgram|tls|dns|cluster|worker_threads|inspector)['"]\s*\)/, label: 'Akses jaringan atau proses sistem melalui require() diblokir.' },
  { regex: /\bfrom\s+['"](?:node:)?(?:net|http|https|http2|dgram|tls|dns|cluster|worker_threads|inspector|child_process)['"]/, label: 'Import modul jaringan/sistem diblokir.' },
  { regex: /\bprocess\.exit\s*\(|\bprocess\.kill\s*\(/, label: 'Pemanggilan process.exit/process.kill diblokir.' },
  { regex: /\brm\s+-rf\b|\bfs\.(?:rmSync|rmdirSync|unlinkSync|rm)\s*\(/, label: 'Operasi penghapusan file sistem diblokir.' },
];

const JS_WARNING_PATTERNS = [
  { regex: /\beval\s*\(|\bnew\s+Function\s*\(/, label: 'Terdeteksi eval() atau new Function() dinamis.' },
  { regex: /\brequire\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/, label: 'Skrip mengakses modul fs (dibatasi read-only ke folder proyek).' },
  { regex: /\b(fetch|XMLHttpRequest|WebSocket)\s*\(/, label: 'Akses jaringan (fetch/WebSocket) dinonaktifkan di sandbox.' },
];

const PY_BLOCKED_PATTERNS = [
  { regex: /\bos\.system\s*\(/, label: 'Pemanggilan os.system() diblokir.' },
  { regex: /\bos\.popen\s*\(/, label: 'Pemanggilan os.popen() diblokir.' },
  { regex: /\bsubprocess\.(?:getoutput|getstatusoutput)\s*\(/, label: 'Pemanggilan subprocess.getoutput() diblokir demi keamanan.' },
  { regex: /\bshell\s*=\s*True\b/, label: 'Penggunaan shell=True pada proses sistem diblokir demi keamanan.' },
  { regex: /\bimport\s+socket\b|\bfrom\s+socket\s+import\b/, label: 'Penggunaan modul socket diblokir.' },
  { regex: /\bshutil\.rmtree\b/, label: 'Operasi penghapusan direktori shutil.rmtree() diblokir.' },
  { regex: /\burllib\.request\b|\bhttp\.client\b|\brequests\b/, label: 'Akses jaringan eksternal di skrip Python diblokir.' },
];

const PY_WARNING_PATTERNS = [
  { regex: /\bsubprocess\b/, label: 'Skrip menggunakan modul subprocess (pada mode sandbox dibatasi ke utilitas media seperti ffmpeg/ffprobe).' },
  { regex: /\bos\.(?:remove|unlink)\b/, label: 'Skrip memanggil os.remove/os.unlink (dibatasi hanya untuk file sementara di folder kerja).' },
  { regex: /\beval\s*\(|\bexec\s*\(/, label: 'Terdeteksi eval() atau exec() dinamis di Python.' },
  { regex: /\bopen\s*\(/, label: 'Skrip memanggil open(); pastikan hanya membaca file di folder assets.' },
];

function collectCodeFiles(dir, language) {
  const results = [];
  const exts = language === 'py' ? new Set(['.py']) : new Set(['.js', '.mjs', '.cjs']);

  function walk(current) {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      const abs = path.join(current, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '__pycache__') continue;
        walk(abs);
      } else if (ent.isFile() && exts.has(path.extname(ent.name).toLowerCase())) {
        results.push(abs);
      }
    }
  }

  walk(dir);
  return results;
}

function runStaticCheck(script) {
  const blocked = [];
  const warnings = [];
  const files = collectCodeFiles(script.filesDir, script.language);
  const patternsBlocked = script.language === 'py' ? PY_BLOCKED_PATTERNS : JS_BLOCKED_PATTERNS;
  const patternsWarn = script.language === 'py' ? PY_WARNING_PATTERNS : JS_WARNING_PATTERNS;

  for (const abs of files) {
    const rel = path.relative(script.filesDir, abs).replace(/\\/g, '/');
    const content = fs.readFileSync(abs, 'utf8');

    for (const rule of patternsBlocked) {
      if (rule.regex.test(content)) {
        blocked.push(`[${rel}] ${rule.label}`);
      }
    }
    for (const rule of patternsWarn) {
      if (rule.regex.test(content)) {
        warnings.push(`[${rel}] ${rule.label}`);
      }
    }
  }

  // Scan juga isi <script> inline dalam file .html/.htm jika ada
  if (script.language === 'js') {
    const htmlFiles = [];
    (function walkHtml(current) {
      let entries = [];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
      for (const ent of entries) {
        const abs = path.join(current, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === 'node_modules' || ent.name === '__pycache__') continue;
          walkHtml(abs);
        } else if (ent.isFile() && /\.(html|htm)$/i.test(ent.name)) {
          htmlFiles.push(abs);
        }
      }
    })(script.filesDir);

    for (const abs of htmlFiles) {
      const rel = path.relative(script.filesDir, abs).replace(/\\/g, '/');
      const html = fs.readFileSync(abs, 'utf8');
      const inlineScripts = [];
      const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
      let m;
      while ((m = re.exec(html)) !== null) {
        if (!/\bsrc\s*=/i.test(m[1]) && m[2] && m[2].trim()) {
          inlineScripts.push(m[2]);
        }
      }
      if (inlineScripts.length > 0) {
        const content = inlineScripts.join('\n');
        for (const rule of patternsBlocked) {
          if (rule.regex.test(content)) blocked.push(`[${rel}] ${rule.label}`);
        }
        for (const rule of patternsWarn) {
          if (rule.regex.test(content)) warnings.push(`[${rel}] ${rule.label}`);
        }
      }
    }
  }

  return { blocked, warnings, scannedFiles: files.length };
}

/**
 * Jalankan alur analisa lengkap untuk sebuah scriptId.
 */
async function analyzeScript(scriptId, targetSettings = {}) {
  const script = storage.getScript(scriptId);
  if (!script) {
    throw new Error('Script tidak ditemukan.');
  }

  const checks = [];
  const warnings = [];
  const errors = [];

  // 1. Cek FFmpeg & ffprobe
  const bins = await ffmpeg.checkBinaries();
  if (!bins.ffmpeg || !bins.ffprobe) {
    errors.push(bins.error || 'FFmpeg / ffprobe tidak ditemukan di sistem.');
    checks.push({ name: 'FFmpeg & ffprobe', status: 'error', message: bins.error });
  } else {
    checks.push({ name: 'FFmpeg & ffprobe', status: 'ok', message: bins.ffmpegVersion || 'Tersedia' });
  }

  // 2. Cek validasi file entry
  if (!fs.existsSync(script.entryAbs)) {
    errors.push(`File entry "${script.entry}" tidak ditemukan.`);
    checks.push({ name: 'File Entry', status: 'error', message: `File ${script.entry} hilang.` });
  } else {
    const langLabel = script.language === 'py'
      ? 'Python'
      : (/\.(html|htm)$/i.test(script.entry) ? 'HTML5 Canvas' : 'JavaScript');
    checks.push({
      name: 'File Entry',
      status: 'ok',
      message: `${script.entry} (${langLabel}${script.isZip ? ' · ZIP' : ''})`,
    });
  }

  // 3. Pemeriksaan statis pola berbahaya
  const staticRes = runStaticCheck(script);
  if (staticRes.blocked.length > 0) {
    for (const msg of staticRes.blocked) errors.push(msg);
    checks.push({
      name: 'Pemeriksaan Keamanan Statis',
      status: 'error',
      message: `${staticRes.blocked.length} pola terlarang ditemukan (${staticRes.scannedFiles} file dipindai).`,
    });
  } else if (staticRes.warnings.length > 0) {
    for (const msg of staticRes.warnings) warnings.push(msg);
    checks.push({
      name: 'Pemeriksaan Keamanan Statis',
      status: 'warning',
      message: `${staticRes.warnings.length} peringatan ringan ditemukan.`,
    });
  } else {
    checks.push({
      name: 'Pemeriksaan Keamanan Statis',
      status: 'ok',
      message: `Aman (${staticRes.scannedFiles} file dipindai).`,
    });
  }

  // Hentikan lebih awal jika file tidak ada atau mengandung kode terlarang
  if (errors.length > 0) {
    const failedResult = {
      status: 'invalid',
      language: script.language,
      entry: script.entry,
      legacyMode: false,
      meta: script.manifest || {},
      checks,
      warnings,
      errors,
      estimate: null,
      audio: {
        detected: false,
        source: null,
        file: null,
        durationSec: 0,
        codec: null,
        valid: false,
      },
    };
    storage.saveScriptAnalysis(script.id, failedResult);
    return failedResult;
  }

  // Tentukan resolusi target uji kecepatan
  const testWidth = presets.makeEven(Math.min(config.maxDimension, Math.max(config.minDimension, Number(targetSettings.width) || (script.manifest?.width) || 1080)));
  const testHeight = presets.makeEven(Math.min(config.maxDimension, Math.max(config.minDimension, Number(targetSettings.height) || (script.manifest?.height) || 1920)));
  const testFps = Math.min(config.maxFps, Math.max(config.minFps, Math.round(Number(targetSettings.fps) || (script.manifest?.fps) || 30)));
  const testDuration = Math.min(config.maxDurationSec, Math.max(config.minDurationSec, Number(targetSettings.duration) || (script.manifest?.duration) || 10));

  let dryRun = null;
  let legacyMode = false;
  let scriptMeta = {};

  // 4. Dry-run & Uji Kecepatan
  if (script.language === 'js') {
    try {
      dryRun = await sandboxRunner.executeSandboxOnce({
        mode: 'dry-run',
        filesDir: script.filesDir,
        entryAbs: script.entryAbs,
        assetsDir: script.assetsDir,
        width: testWidth,
        height: testHeight,
        fps: testFps,
        duration: testDuration,
      }, config.analyzeTimeoutMs);
    } catch (err) {
      errors.push(err.message);
      checks.push({ name: 'Dry-run Sandbox', status: 'error', message: err.message });
    }
  } else {
    // Python
    const pyEnv = await rendererPy.checkPythonSupport();
    if (!pyEnv.available) {
      errors.push(pyEnv.error);
      checks.push({ name: 'Runtime Python', status: 'error', message: pyEnv.error });
    } else {
      checks.push({ name: 'Runtime Python', status: 'ok', message: `${pyEnv.pythonVersion}${pyEnv.pillow ? ' · Pillow aktif' : ' · Tanpa Pillow'}` });
      try {
        dryRun = await rendererPy.dryRunPython(script, {
          width: testWidth,
          height: testHeight,
          fps: testFps,
          duration: testDuration,
        });
      } catch (err) {
        errors.push(err.message);
        checks.push({ name: 'Dry-run Python', status: 'error', message: err.message });
      }
    }
  }

  if (dryRun) {
    if (!dryRun.ok) {
      const lineStr = dryRun.lineNumber ? ` (baris ${dryRun.lineNumber})` : '';
      const msg = `${dryRun.error || 'Skrip gagal dijalankan pada dry-run.'}${lineStr}`;
      errors.push(msg);
      checks.push({ name: 'Dry-run & Kontrak', status: 'error', message: msg });
    } else {
      scriptMeta = dryRun.meta || {};
      legacyMode = Boolean(dryRun.legacyMode);

      if (legacyMode) {
        const legacyMsg = 'Mode Legacy (tanpa preview frame): skrip akan dijalankan langsung dengan env OUTPUT_PATH.';
        warnings.push(legacyMsg);
        checks.push({ name: 'Kontrak Skrip', status: 'warning', message: legacyMsg });
      } else {
        checks.push({
          name: 'Dry-run & Kontrak',
          status: 'ok',
          message: `Frame 0, tengah, akhir berhasil dirender (${dryRun.canvasBackend || dryRun.pyMode || 'OK'}).`,
        });

        if (dryRun.isBlank) {
          const blankMsg = 'Semua frame uji terlihat kosong atau satu warna polos. Pastikan fungsi draw() menggambar ke kanvas.';
          warnings.push(blankMsg);
          checks.push({ name: 'Verifikasi Piksel', status: 'warning', message: blankMsg });
        } else {
          checks.push({ name: 'Verifikasi Piksel', status: 'ok', message: 'Frame menghasilkan konten visual.' });
        }
      }
    }
  }

  // Gabungkan meta dari manifest.json + meta skrip (prioritas meta skrip jika diisi, atau manifest)
  const mergedMeta = {
    title: scriptMeta.title || script.manifest?.title || script.name,
    defaultDuration: scriptMeta.defaultDuration || script.manifest?.duration || null,
    defaultFps: scriptMeta.defaultFps || script.manifest?.fps || null,
    width: scriptMeta.width || script.manifest?.width || null,
    height: scriptMeta.height || script.manifest?.height || null,
    audio: scriptMeta.audio || script.manifest?.audio || null,
    legacy: legacyMode,
  };

  // 5. Deteksi Audio
  const audioRes = await audio.detectScriptAudio(script, mergedMeta);
  if (!audioRes.detected) {
    checks.push({
      name: 'Deteksi Audio',
      status: 'info',
      message: 'Tidak ada audio terdeteksi (video akan dirender tanpa audio).',
    });
  } else if (!audioRes.valid) {
    warnings.push(audioRes.warning);
    checks.push({
      name: 'Deteksi Audio',
      status: 'warning',
      message: audioRes.warning,
    });
  } else {
    const sourceLabel = audioRes.source === 'zip-manifest'
      ? 'ZIP manifest'
      : audioRes.source === 'zip-assets'
        ? 'folder assets ZIP'
        : 'meta.audio skrip';
    checks.push({
      name: 'Deteksi Audio',
      status: 'ok',
      message: `Audio terdeteksi dari ${sourceLabel}: ${audioRes.file} (${audioRes.durationSec.toFixed(1)} dtk, ${audioRes.codec}).`,
    });
  }

  // 6. Hitung estimasi waktu & ukuran kasar
  let estimate = null;
  if (errors.length === 0) {
    const finalDur = mergedMeta.defaultDuration || testDuration;
    const finalFps = mergedMeta.defaultFps || testFps;
    const totalFrames = Math.max(1, Math.round(finalDur * finalFps));
    const msPerFrame = (dryRun && Number.isFinite(dryRun.msPerFrame)) ? dryRun.msPerFrame : 20;
    const renderSec = (msPerFrame * totalFrames) / 1000;
    // Tambah perkiraan overhead encoding x264 (~15% - 35%)
    const totalSeconds = Math.max(1, Math.round((renderSec * 1.25) * 10) / 10);
    const pixels = testWidth * testHeight;
    const estBitrateMbps = Math.max(0.8, (pixels / (1080 * 1920)) * 3.5);
    const estimatedSizeMb = Math.round(((estBitrateMbps * finalDur) / 8) * 100) / 100;

    estimate = {
      msPerFrame,
      totalSeconds,
      estimatedSizeMb,
      testedResolution: `${testWidth}x${testHeight}`,
    };
  }

  const finalStatus = errors.length > 0 ? 'invalid' : (warnings.length > 0 ? 'warning' : 'ok');

  const result = {
    status: finalStatus,
    language: script.language,
    entry: script.entry,
    legacyMode,
    meta: mergedMeta,
    checks,
    warnings,
    errors,
    estimate,
    audio: {
      detected: audioRes.detected,
      source: audioRes.source,
      file: audioRes.file,
      durationSec: audioRes.durationSec,
      codec: audioRes.codec,
      valid: audioRes.valid,
    },
  };

  storage.saveScriptAnalysis(script.id, result);
  return result;
}

module.exports = {
  analyzeScript,
  runStaticCheck,
};
