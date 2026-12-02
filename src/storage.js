'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const config = require('../config');

/**
 * Pastikan seluruh folder data tersedia saat server dijalankan.
 */
function ensureDataDirs() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  for (const dir of Object.values(config.dirs)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Validasi ID agar hanya berisi karakter aman (mencegah path traversal).
 */
function assertSafeId(id, label = 'ID') {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{4,80}$/.test(id)) {
    throw new Error(`${label} tidak valid.`);
  }
  return id;
}

function generateId(prefix = 'id') {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${stamp}_${rand}`;
}

/**
 * Pastikan path hasil resolve tetap berada di dalam baseDir.
 */
function resolveConfined(baseDir, relPath) {
  const base = path.resolve(baseDir);
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Path tidak boleh kosong.');
  }
  if (relPath.includes('\0')) {
    throw new Error('Path mengandung karakter terlarang.');
  }
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(base, normalizedRel);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error('Akses path di luar folder proyek ditolak.');
  }
  return resolved;
}

/**
 * Sanitasi nama file agar aman disimpan dan ditampilkan.
 */
function sanitizeFilename(name, fallback = 'script.js') {
  if (typeof name !== 'string' || !name.trim()) return fallback;
  const base = path.basename(name.trim()).replace(/[^a-zA-Z0-9._ -]/g, '_');
  const cleaned = base.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 120);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Cari manifest.json di root atau satu level subfolder ZIP.
 */
function findZipManifest(extractDir) {
  const rootManifest = path.join(extractDir, 'manifest.json');
  if (fs.existsSync(rootManifest) && fs.statSync(rootManifest).isFile()) {
    return { manifestPath: rootManifest, baseDir: extractDir };
  }
  const rootItems = fs.readdirSync(extractDir, { withFileTypes: true })
    .filter((d) => d.name !== '__MACOSX');
  if (rootItems.length === 1 && rootItems[0].isDirectory()) {
    const subDir = path.join(extractDir, rootItems[0].name);
    const subManifest = path.join(subDir, 'manifest.json');
    if (fs.existsSync(subManifest) && fs.statSync(subManifest).isFile()) {
      return { manifestPath: subManifest, baseDir: subDir };
    }
  }
  return null;
}

/**
 * Baca metadata opsional dari project_files/project_manifest.json jika tersedia.
 */
function findProjectManifestMeta(extractDir, baseDir = extractDir) {
  const relPaths = [
    path.join('project_files', 'project_manifest.json'),
    path.join('project_config', 'project.json'),
  ];
  const candidates = [];
  for (const rel of relPaths) {
    candidates.push(path.join(baseDir, rel));
    candidates.push(path.join(extractDir, rel));
  }
  const rootItems = fs.readdirSync(extractDir, { withFileTypes: true })
    .filter((d) => d.name !== '__MACOSX');
  if (rootItems.length === 1 && rootItems[0].isDirectory()) {
    for (const rel of relPaths) {
      candidates.push(path.join(extractDir, rootItems[0].name, rel));
    }
  }

  for (const cand of candidates) {
    const raw = readJsonSafe(cand);
    if (raw && typeof raw === 'object') {
      const meta = {};
      if (raw.name) meta.title = String(raw.name).trim();
      if (raw.title) meta.title = String(raw.title).trim();
      const fmt = raw.format && typeof raw.format === 'object' ? raw.format : null;
      const fpsVal = raw.fps ?? fmt?.fps;
      const durVal = raw.duration ?? raw.duration_s ?? fmt?.duration ?? fmt?.duration_s;
      const wVal = raw.width ?? raw.resolution?.width ?? fmt?.width;
      const hVal = raw.height ?? raw.resolution?.height ?? fmt?.height;

      if (fpsVal && Number(fpsVal) > 0) meta.fps = Number(fpsVal);
      if (durVal && Number(durVal) > 0) meta.duration = Number(durVal);
      if (wVal && Number(wVal) > 0) meta.width = Number(wVal);
      if (hVal && Number(hVal) > 0) meta.height = Number(hVal);
      return meta;
    }
  }
  return null;
}

/**
 * Cek apakah file HTML adalah bundle kanvas HTML5 yang memuat <script>.
 */
function isHtmlCanvasEntry(htmlPath) {
  try {
    const content = fs.readFileSync(htmlPath, 'utf8');
    return /<script\b/i.test(content);
  } catch (_) {
    return false;
  }
}

/**
 * Cari entry file otomatis di dalam folder hasil ekstrak ZIP.
 */
function findZipEntry(extractDir, manifest, manifestBaseDir = extractDir) {
  if (manifest && typeof manifest.entry === 'string' && manifest.entry.trim()) {
    const entryText = manifest.entry.trim();
    const candidates = [
      resolveConfined(manifestBaseDir, entryText),
      resolveConfined(extractDir, entryText),
    ];
    const found = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!found) {
      throw new Error(`Entry "${manifest.entry}" di manifest.json tidak ditemukan di dalam ZIP.`);
    }
    return path.relative(extractDir, found).replace(/\\/g, '/');
  }

  const autoCandidates = ['main.js', 'index.js', 'main.mjs', 'main.py', 'index.py'];
  for (const rel of autoCandidates) {
    const abs = path.join(extractDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return rel;
    }
  }

  // Cek satu level subfolder jika user meng-zip folder induk
  const rootItems = fs.readdirSync(extractDir, { withFileTypes: true })
    .filter((d) => d.name !== '__MACOSX');
  if (rootItems.length === 1 && rootItems[0].isDirectory()) {
    const subName = rootItems[0].name;
    for (const rel of autoCandidates) {
      const abs = path.join(extractDir, subName, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return `${subName}/${rel}`;
      }
    }
  }

  // Cek aplikasi HTML5 Canvas (index.html / index.htm / *.html) sebelum fallback walkScripts
  const htmlDirs = [extractDir];
  if (rootItems.length === 1 && rootItems[0].isDirectory()) {
    htmlDirs.push(path.join(extractDir, rootItems[0].name));
  }
  for (const dir of htmlDirs) {
    for (const htmlName of ['index.html', 'index.htm']) {
      const abs = path.join(dir, htmlName);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile() && isHtmlCanvasEntry(abs)) {
        return path.relative(extractDir, abs).replace(/\\/g, '/');
      }
    }
    const otherHtmls = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(html|htm)$/i.test(d.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const h of otherHtmls) {
      const abs = path.join(dir, h.name);
      if (isHtmlCanvasEntry(abs)) {
        return path.relative(extractDir, abs).replace(/\\/g, '/');
      }
    }
  }

  // Fallback: cari file .js/.mjs/.cjs/.py pertama yang ada di ZIP
  const codeExts = new Set(['.js', '.mjs', '.cjs', '.py']);
  const foundScripts = [];
  function walkScripts(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '__MACOSX' || ent.name === 'node_modules') continue;
      const abs = path.join(dir, ent.name);
      if (ent.isFile() && codeExts.has(path.extname(ent.name).toLowerCase())) {
        foundScripts.push(path.relative(extractDir, abs).replace(/\\/g, '/'));
      }
    }
    for (const ent of entries) {
      if (ent.isDirectory() && ent.name !== '__MACOSX' && ent.name !== 'node_modules') {
        walkScripts(path.join(dir, ent.name));
      }
    }
  }
  walkScripts(extractDir);

  if (foundScripts.length > 0) {
    const scored = foundScripts.map((rel, idx) => {
      const ext = path.extname(rel).toLowerCase();
      const base = path.basename(rel).toLowerCase();
      let score = 0;
      if (ext === '.py') {
        try {
          const src = fs.readFileSync(path.join(extractDir, rel), 'utf8');
          if (/\bdef\s+draw\s*\(/.test(src)) score += 100;
          else if (/\bdef\s+(?:frame|render_frame)\s*\(/.test(src)) score += 90;
          else if (base === 'main.py' || base === 'index.py' || base === 'app.py' || base === 'run.py') score += 80;
          else if (src.includes('OUTPUT_PATH') || src.includes('@legacy') || src.includes('--width')) score += 60;
          else if (base === 'render.py') score += 40;
        } catch (_) {}
      } else {
        if (base === 'main.js' || base === 'index.js') score += 80;
      }
      return { rel, score, idx };
    });
    scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    return scored[0].rel;
  }

  throw new Error(
    'File skrip (.js / .py / index.html) tidak ditemukan di dalam ZIP. Sertakan file JS/Python/HTML5 Canvas atau manifest.json.'
  );
}

/**
 * Ekstrak file ZIP dengan proteksi zip-slip, batas jumlah file, dan batas ukuran total.
 */
function extractZipSafely(zipBuffer, targetDir) {
  let zip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch (err) {
    throw new Error(`File ZIP rusak atau tidak valid: ${err.message}`);
  }

  const entries = zip.getEntries();
  if (!entries || entries.length === 0) {
    throw new Error('File ZIP kosong.');
  }
  if (entries.length > config.maxZipEntries) {
    throw new Error(`Jumlah file di dalam ZIP melebihi batas (${config.maxZipEntries} file).`);
  }

  let totalUncompressed = 0;
  for (const entry of entries) {
    const rawName = (entry.entryName || '').replace(/^\.\//, '');
    if (rawName.includes('\0')) {
      throw new Error('Nama file tidak valid di dalam ZIP.');
    }
    if (!rawName) {
      continue;
    }
    if (path.isAbsolute(rawName) || rawName.startsWith('/') || rawName.startsWith('\\')) {
      throw new Error(`ZIP ditolak karena mengandung path absolut: ${rawName}`);
    }
    const parts = rawName.replace(/\\/g, '/').split('/');
    if (parts.includes('..')) {
      throw new Error(`ZIP ditolak karena terindikasi path traversal (zip-slip): ${rawName}`);
    }
    // Abaikan metadata macOS
    if (rawName.startsWith('__MACOSX/')) continue;

    // Pastikan tidak ada symlink via external file attributes
    const unixMode = (entry.header.attr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`ZIP ditolak karena mengandung symbolic link: ${rawName}`);
    }

    const declaredSize = entry.header.size || 0;
    totalUncompressed += declaredSize;
    if (totalUncompressed > config.maxZipUncompressedBytes) {
      throw new Error(
        `Ukuran total ekstrak ZIP melebihi batas (${Math.round(config.maxZipUncompressedBytes / (1024 * 1024))} MB).`
      );
    }
  }

  fs.mkdirSync(targetDir, { recursive: true });
  let actualTotal = 0;
  for (const entry of entries) {
    const rawName = (entry.entryName || '').replace(/^\.\//, '');
    if (rawName.startsWith('__MACOSX/')) continue;

    const cleanRel = rawName.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!cleanRel || cleanRel === '.') continue;

    const destPath = resolveConfined(targetDir, cleanRel);
    if (entry.isDirectory) {
      fs.mkdirSync(destPath, { recursive: true });
    } else {
      const data = entry.getData();
      actualTotal += data.length;
      if (actualTotal > config.maxZipUncompressedBytes) {
        throw new Error('Ukuran ekstrak aktual ZIP melebihi batas keamanan.');
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, data);
    }
  }
}

/**
 * Simpan script dari upload (.js/.py/.zip) atau tempelan kode teks.
 */
function saveScript({ filename, buffer, code, language, name }) {
  ensureDataDirs();
  const scriptId = generateId('scr');
  const scriptDir = path.join(config.dirs.scripts, scriptId);
  const filesDir = path.join(scriptDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  try {
    let isZip = false;
    let entryRel = '';
    let detectedLang = '';
    let manifest = null;
    let displayName = '';

    if (buffer && filename) {
      const safeName = sanitizeFilename(filename, 'script.js');
      const ext = path.extname(safeName).toLowerCase();
      displayName = name ? sanitizeFilename(name, safeName) : safeName;

      if (ext === '.zip') {
        isZip = true;
        extractZipSafely(buffer, filesDir);

        const foundManifest = findZipManifest(filesDir);
        let manifestBaseDir = filesDir;
        if (foundManifest) {
          manifestBaseDir = foundManifest.baseDir;
          try {
            manifest = JSON.parse(fs.readFileSync(foundManifest.manifestPath, 'utf8'));
          } catch (err) {
            throw new Error(`manifest.json tidak valid: ${err.message}`);
          }
        }
        const projectMeta = findProjectManifestMeta(filesDir, manifestBaseDir);
        if (projectMeta) {
          manifest = { ...projectMeta, ...(manifest || {}) };
        }
        entryRel = findZipEntry(filesDir, manifest, manifestBaseDir);
        const entryExt = path.extname(entryRel).toLowerCase();
        if (manifest && manifest.language) {
          detectedLang = String(manifest.language).toLowerCase() === 'python' || String(manifest.language).toLowerCase() === 'py' ? 'py' : 'js';
        } else {
          detectedLang = entryExt === '.py' ? 'py' : 'js';
        }
        if (manifest && manifest.title && !name) {
          displayName = String(manifest.title).trim().slice(0, 120) || safeName;
        }
      } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        detectedLang = 'js';
        entryRel = safeName;
        fs.writeFileSync(resolveConfined(filesDir, entryRel), buffer);
      } else if (ext === '.py') {
        detectedLang = 'py';
        entryRel = safeName;
        fs.writeFileSync(resolveConfined(filesDir, entryRel), buffer);
      } else {
        throw new Error('Ekstensi file tidak didukung. Gunakan .js, .mjs, .py, atau .zip.');
      }
    } else if (typeof code === 'string' && code.trim()) {
      const langNorm = String(language || 'js').toLowerCase();
      detectedLang = langNorm === 'py' || langNorm === 'python' ? 'py' : 'js';
      const defaultFile = detectedLang === 'py' ? 'main.py' : 'main.js';
      const safeName = sanitizeFilename(name || defaultFile, defaultFile);
      const ext = path.extname(safeName).toLowerCase();
      entryRel = (detectedLang === 'py' && ext !== '.py')
        ? `${safeName}.py`
        : (detectedLang === 'js' && !['.js', '.mjs', '.cjs'].includes(ext))
          ? `${safeName}.js`
          : safeName;
      displayName = (name && name.trim()) ? name.trim().slice(0, 120) : entryRel;
      fs.writeFileSync(resolveConfined(filesDir, entryRel), code, 'utf8');
    } else {
      throw new Error('Tidak ada file atau kode yang dikirim.');
    }

    // Pastikan folder assets/ tersedia untuk skrip
    const entryDir = path.dirname(resolveConfined(filesDir, entryRel));
    const assetsDir = fs.existsSync(path.join(entryDir, 'assets'))
      ? path.join(entryDir, 'assets')
      : path.join(filesDir, 'assets');
    if (!fs.existsSync(assetsDir)) {
      fs.mkdirSync(assetsDir, { recursive: true });
    }

    const meta = {
      id: scriptId,
      name: displayName,
      language: detectedLang,
      isZip,
      entry: entryRel,
      manifest,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastAnalysis: null,
    };
    writeJsonSafe(path.join(scriptDir, 'meta.json'), meta);
    return getScript(scriptId);
  } catch (err) {
    fs.rmSync(scriptDir, { recursive: true, force: true });
    throw err;
  }
}

function getScript(scriptId) {
  assertSafeId(scriptId, 'Script ID');
  const scriptDir = path.join(config.dirs.scripts, scriptId);
  const metaPath = path.join(scriptDir, 'meta.json');
  const meta = readJsonSafe(metaPath);
  if (!meta) return null;

  const filesDir = path.join(scriptDir, 'files');

  // Auto-koreksi entry ZIP lama jika sebelumnya memilih fallback library .js/.py padahal tersedia entry utama (index.html / draw / frame)
  if (meta.isZip && (!meta.manifest || !meta.manifest.entry)) {
    const standardEntries = new Set(['main.js', 'index.js', 'main.mjs', 'main.py', 'index.py', 'index.html', 'index.htm']);
    if (!standardEntries.has(path.basename(meta.entry || ''))) {
      try {
        const curAbs = resolveConfined(filesDir, meta.entry);
        const curExt = path.extname(meta.entry || '').toLowerCase();
        let needsUpgrade = true;
        if (curExt === '.py' && fs.existsSync(curAbs)) {
          const curSrc = fs.readFileSync(curAbs, 'utf8');
          if (/\bdef\s+(?:draw|frame|render_frame)\s*\(/.test(curSrc) || curSrc.includes('OUTPUT_PATH') || curSrc.includes('--width')) {
            needsUpgrade = false;
          }
        }
        if (needsUpgrade) {
          const betterEntry = findZipEntry(filesDir, meta.manifest, filesDir);
          if (betterEntry && betterEntry !== meta.entry) {
            meta.entry = betterEntry;
            meta.language = path.extname(betterEntry).toLowerCase() === '.py' ? 'py' : 'js';
            const projMeta = findProjectManifestMeta(filesDir, filesDir);
            if (projMeta) {
              meta.manifest = { ...projMeta, ...(meta.manifest || {}) };
            }
            writeJsonSafe(metaPath, meta);
          }
        }
      } catch (_) {}
    }
  }

  const entryAbs = resolveConfined(filesDir, meta.entry);
  const entryDir = path.dirname(entryAbs);
  const assetsDir = fs.existsSync(path.join(entryDir, 'assets'))
    ? path.join(entryDir, 'assets')
    : path.join(filesDir, 'assets');

  let code = '';
  try {
    if (fs.existsSync(entryAbs)) {
      code = fs.readFileSync(entryAbs, 'utf8');
    }
  } catch (_) {
    code = '';
  }

  return {
    ...meta,
    scriptDir,
    filesDir,
    entryAbs,
    assetsDir,
    code,
  };
}

function listScripts() {
  ensureDataDirs();
  const entries = fs.readdirSync(config.dirs.scripts, { withFileTypes: true });
  const list = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const meta = readJsonSafe(path.join(config.dirs.scripts, ent.name, 'meta.json'));
    if (!meta) continue;
    list.push({
      id: meta.id,
      name: meta.name,
      language: meta.language,
      isZip: Boolean(meta.isZip),
      entry: meta.entry,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      lastAnalysisStatus: meta.lastAnalysis ? meta.lastAnalysis.status : null,
      hasAudio: Boolean(meta.lastAnalysis?.audio?.detected),
    });
  }
  list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  return list;
}

function updateScript(scriptId, { name, code }) {
  const script = getScript(scriptId);
  if (!script) return null;

  if (typeof name === 'string' && name.trim()) {
    script.name = name.trim().slice(0, 120);
  }
  if (typeof code === 'string') {
    fs.writeFileSync(script.entryAbs, code, 'utf8');
    script.lastAnalysis = null;
  }
  script.updatedAt = new Date().toISOString();

  const metaToSave = {
    id: script.id,
    name: script.name,
    language: script.language,
    isZip: script.isZip,
    entry: script.entry,
    manifest: script.manifest,
    createdAt: script.createdAt,
    updatedAt: script.updatedAt,
    lastAnalysis: script.lastAnalysis,
  };
  writeJsonSafe(path.join(script.scriptDir, 'meta.json'), metaToSave);
  return getScript(scriptId);
}

function saveScriptAnalysis(scriptId, analysisResult) {
  const script = getScript(scriptId);
  if (!script) return;
  const metaPath = path.join(script.scriptDir, 'meta.json');
  const meta = readJsonSafe(metaPath);
  if (!meta) return;
  meta.lastAnalysis = analysisResult;
  meta.updatedAt = new Date().toISOString();
  writeJsonSafe(metaPath, meta);
}

function deleteScript(scriptId) {
  assertSafeId(scriptId, 'Script ID');
  const scriptDir = path.join(config.dirs.scripts, scriptId);
  if (!fs.existsSync(scriptDir)) return false;
  fs.rmSync(scriptDir, { recursive: true, force: true });
  return true;
}

/**
 * Manajemen Audio upload.
 */
function saveUploadedAudio(filename, buffer, probeInfo) {
  ensureDataDirs();
  const audioId = generateId('aud');
  const audioDir = path.join(config.dirs.audio, audioId);
  fs.mkdirSync(audioDir, { recursive: true });

  const safeName = sanitizeFilename(filename, 'audio.mp3');
  const absPath = resolveConfined(audioDir, safeName);
  fs.writeFileSync(absPath, buffer);

  const meta = {
    id: audioId,
    filename: safeName,
    relPath: safeName,
    sizeBytes: buffer.length,
    durationSec: probeInfo.durationSec,
    codec: probeInfo.codec,
    sampleRate: probeInfo.sampleRate,
    channels: probeInfo.channels,
    createdAt: new Date().toISOString(),
  };
  writeJsonSafe(path.join(audioDir, 'meta.json'), meta);
  return { ...meta, absPath };
}

function getAudio(audioId) {
  assertSafeId(audioId, 'Audio ID');
  const audioDir = path.join(config.dirs.audio, audioId);
  const meta = readJsonSafe(path.join(audioDir, 'meta.json'));
  if (!meta) return null;
  const absPath = resolveConfined(audioDir, meta.relPath);
  if (!fs.existsSync(absPath)) return null;
  return { ...meta, absPath, audioDir };
}

function deleteAudio(audioId) {
  assertSafeId(audioId, 'Audio ID');
  const audioDir = path.join(config.dirs.audio, audioId);
  if (!fs.existsSync(audioDir)) return false;
  fs.rmSync(audioDir, { recursive: true, force: true });
  return true;
}

/**
 * Manajemen Output Galeri.
 */
function createOutputRecord(outputId, metaData) {
  assertSafeId(outputId, 'Output ID');
  const outDir = path.join(config.dirs.output, outputId);
  fs.mkdirSync(outDir, { recursive: true });
  writeJsonSafe(path.join(outDir, 'meta.json'), metaData);
  return metaData;
}

function getOutput(outputId) {
  assertSafeId(outputId, 'Output ID');
  const outDir = path.join(config.dirs.output, outputId);
  const meta = readJsonSafe(path.join(outDir, 'meta.json'));
  if (!meta) return null;
  const videoPath = path.join(outDir, 'video.mp4');
  const thumbPath = path.join(outDir, 'thumb.jpg');
  return {
    ...meta,
    outDir,
    videoPath,
    thumbPath,
    videoExists: fs.existsSync(videoPath),
    thumbExists: fs.existsSync(thumbPath),
  };
}

function listGallery() {
  ensureDataDirs();
  const entries = fs.readdirSync(config.dirs.output, { withFileTypes: true });
  const items = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const meta = readJsonSafe(path.join(config.dirs.output, ent.name, 'meta.json'));
    if (!meta) continue;
    const videoPath = path.join(config.dirs.output, ent.name, 'video.mp4');
    if (!fs.existsSync(videoPath)) continue;
    const stat = fs.statSync(videoPath);
    items.push({
      ...meta,
      sizeBytes: meta.sizeBytes || stat.size,
      hasThumb: fs.existsSync(path.join(config.dirs.output, ent.name, 'thumb.jpg')),
    });
  }
  items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return items;
}

function deleteOutput(outputId) {
  assertSafeId(outputId, 'Output ID');
  const outDir = path.join(config.dirs.output, outputId);
  if (!fs.existsSync(outDir)) return false;
  fs.rmSync(outDir, { recursive: true, force: true });
  return true;
}

/**
 * Manajemen folder kerja Job sementara.
 */
function createJobDir(jobId) {
  assertSafeId(jobId, 'Job ID');
  const jobDir = path.join(config.dirs.jobs, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  return jobDir;
}

function removeJobDir(jobId) {
  try {
    assertSafeId(jobId, 'Job ID');
    const jobDir = path.join(config.dirs.jobs, jobId);
    if (fs.existsSync(jobDir)) {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  } catch (_) {
    // abaikan error pembersihan
  }
}

/**
 * Bersihkan folder tmp dan jobs yang usianya lebih dari 24 jam.
 */
function cleanupOldTempAndJobs(activeJobIds = new Set()) {
  ensureDataDirs();
  const cutoff = Date.now() - config.cleanupMaxAgeMs;
  const targets = [config.dirs.tmp, config.dirs.jobs];

  for (const baseDir of targets) {
    let items = [];
    try {
      items = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of items) {
      if (activeJobIds.has(ent.name)) continue;
      const fullPath = path.join(baseDir, ent.name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(fullPath, { recursive: true, force: true });
        }
      } catch (_) {
        // abaikan jika sedang diakses
      }
    }
  }
}

module.exports = {
  ensureDataDirs,
  assertSafeId,
  generateId,
  resolveConfined,
  sanitizeFilename,
  readJsonSafe,
  writeJsonSafe,
  saveScript,
  getScript,
  listScripts,
  updateScript,
  saveScriptAnalysis,
  deleteScript,
  saveUploadedAudio,
  getAudio,
  deleteAudio,
  createOutputRecord,
  getOutput,
  listGallery,
  deleteOutput,
  createJobDir,
  removeJobDir,
  cleanupOldTempAndJobs,
};
