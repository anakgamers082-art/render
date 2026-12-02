// Logika halaman Render (index.html)
(function () {
  'use strict';

  const SETTINGS_STORAGE_KEY = 'rs_render_settings_v1';
  const ASPECT_RATIOS = {
    '9:16': [9, 16],
    '16:9': [16, 9],
    '1:1': [1, 1],
    '4:5': [4, 5],
  };

  function makeEvenDim(n) {
    const r = Math.max(64, Math.min(3840, Math.round(n)));
    return r % 2 === 0 ? r : (r + 1 <= 3840 ? r + 1 : r - 1);
  }

  function computePresetDimensions(aspect, resTier) {
    const tier = Number(resTier) || 1080;
    const ratio = ASPECT_RATIOS[aspect];
    if (!ratio) return null;
    const [rw, rh] = ratio;
    const w = rw <= rh ? makeEvenDim(tier) : makeEvenDim((tier * rw) / rh);
    const h = rh <= rw ? makeEvenDim(tier) : makeEvenDim((tier * rh) / rw);
    return [w, h];
  }

  const state = {
    scriptId: null,
    script: null,
    analysis: null,
    manualAudio: null, // { audioId, filename, durationSec, codec }
    activeJobId: null,
    unsubscribeJob: null,
    frameDebounceTimer: null,
    clipAbortController: null,
    clipBlobUrl: null,
    health: null,
  };

  const $ = (id) => document.getElementById(id);

  // ==========================================================================
  // INISIALISASI & SETELAN LOCALSTORAGE
  // ==========================================================================
  function readSavedSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({
        aspect: $('setting-aspect').value,
        resolution: $('setting-resolution').value,
        width: Number($('setting-width').value) || 1080,
        height: Number($('setting-height').value) || 1920,
        fpsMode: $('setting-fps').value,
        fpsCustom: Number($('setting-fps-custom').value) || 30,
        quality: $('setting-quality').value,
        crf: Number($('setting-crf').value) || 23,
        bitrateKbps: $('setting-bitrate').value,
        preset: $('setting-preset').value,
        duration: Number($('setting-duration').value) || 10,
      }));
    } catch (_) {}
  }

  function applySettingsToDom(s) {
    if (!s) return;
    if (s.aspect) $('setting-aspect').value = s.aspect;
    if (s.resolution) $('setting-resolution').value = s.resolution;
    if (s.width) $('setting-width').value = s.width;
    if (s.height) $('setting-height').value = s.height;
    if (s.fpsMode) $('setting-fps').value = s.fpsMode;
    if (s.fpsCustom) $('setting-fps-custom').value = s.fpsCustom;
    if (s.quality) $('setting-quality').value = s.quality;
    if (s.crf !== undefined) $('setting-crf').value = s.crf;
    if (s.bitrateKbps !== undefined) $('setting-bitrate').value = s.bitrateKbps;
    if (s.preset) $('setting-preset').value = s.preset;
    if (s.duration) $('setting-duration').value = s.duration;
    syncSettingsVisibility();
  }

  function syncSettingsVisibility() {
    const aspect = $('setting-aspect').value;
    const isCustomAspect = aspect === 'custom';
    $('custom-size-row').classList.toggle('hidden', !isCustomAspect);
    $('setting-resolution').disabled = isCustomAspect;

    let outW = Number($('setting-width').value) || 1080;
    let outH = Number($('setting-height').value) || 1920;
    if (!isCustomAspect) {
      const dims = computePresetDimensions(aspect, $('setting-resolution').value);
      if (dims) {
        outW = dims[0];
        outH = dims[1];
        $('setting-width').value = outW;
        $('setting-height').value = outH;
      }
    }
    const labelEl = $('computed-resolution-label');
    if (labelEl) {
      labelEl.textContent = 'Ukuran output: ' + outW + ' × ' + outH + ' px';
    }

    const fpsMode = $('setting-fps').value;
    $('custom-fps-row').classList.toggle('hidden', fpsMode !== 'custom');
    const currentFps = fpsMode === 'custom'
      ? Math.max(1, Math.min(120, Math.round(Number($('setting-fps-custom').value) || 30)))
      : (Number(fpsMode) || 30);

    const previewClipBtn = $('btn-preview-clip');
    if (previewClipBtn && !state.clipAbortController) {
      previewClipBtn.textContent = 'Preview Video (' + outW + '×' + outH + ' · ' + currentFps + 'fps)';
    }

    const quality = $('setting-quality').value;
    $('custom-quality-row').classList.toggle('hidden', quality !== 'custom');
    const advDrawer = $('advanced-settings-drawer');
    if (advDrawer && quality === 'custom') {
      advDrawer.open = true;
    }

    const dur = Math.max(0.5, Number($('setting-duration').value) || 10);
    const slider = $('preview-time-slider');
    slider.max = String(dur);
    if (Number(slider.value) > dur) {
      slider.value = String(dur);
    }
    updateTimeLabel();
  }

  function getRenderParams() {
    const aspect = $('setting-aspect').value;
    let width = 1080;
    let height = 1920;
    if (aspect === 'custom') {
      width = makeEvenDim(Number($('setting-width').value) || 1080);
      height = makeEvenDim(Number($('setting-height').value) || 1920);
    } else {
      const dims = computePresetDimensions(aspect, $('setting-resolution').value);
      if (dims) {
        width = dims[0];
        height = dims[1];
      }
    }

    const fpsMode = $('setting-fps').value;
    const fps = fpsMode === 'custom'
      ? (Number($('setting-fps-custom').value) || 30)
      : Number(fpsMode);

    const quality = $('setting-quality').value;
    const duration = Number($('setting-duration').value) || 10;

    return {
      title: $('setting-title').value.trim(),
      width,
      height,
      fps,
      duration,
      quality,
      crf: Number($('setting-crf').value) || 23,
      bitrateKbps: $('setting-bitrate').value.trim(),
      preset: $('setting-preset').value,
    };
  }

  function getAudioOptions() {
    return {
      fadeIn: Number($('audio-fade-in').value) || 0,
      fadeOut: Number($('audio-fade-out').value) || 0,
      volume: Number($('audio-volume').value ?? 100),
      offset: Number($('audio-offset').value) || 0,
      loop: $('audio-loop').checked,
    };
  }

  // ==========================================================================
  // TABS & INPUT SKRIP
  // ==========================================================================
  function initTabs() {
    const tabBtns = document.querySelectorAll('.tab-btn');
    tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-tab');
        tabBtns.forEach((b) => b.classList.toggle('active', b === btn));
        $('panel-upload').classList.toggle('hidden', target !== 'upload');
        $('panel-paste').classList.toggle('hidden', target !== 'paste');
        $('panel-library').classList.toggle('hidden', target !== 'library');
        if (target === 'library') {
          loadQuickLibrary();
        }
      });
    });
  }

  async function loadExamples() {
    try {
      const data = await RSApi.listExamples();
      const sel = $('example-select');
      sel.innerHTML = '';
      (data.examples || []).forEach((ex) => {
        const opt = document.createElement('option');
        opt.value = ex.filename;
        opt.textContent = ex.filename;
        sel.appendChild(opt);
      });
      if (!data.examples || data.examples.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Tidak ada contoh';
        sel.appendChild(opt);
        $('btn-load-example').disabled = true;
      }
    } catch (_) {}
  }

  async function loadQuickLibrary() {
    const box = $('library-quick-list');
    box.innerHTML = '<div class="card-desc">Memuat daftar skrip...</div>';
    try {
      const data = await RSApi.listScripts();
      const list = data.scripts || [];
      box.innerHTML = '';
      if (list.length === 0) {
        box.innerHTML = '<div class="card-desc">Belum ada skrip tersimpan.</div>';
        return;
      }
      (list || []).filter((item) => item && item.id).forEach((item) => {
        const row = document.createElement('div');
        row.className = 'row-between';
        row.style.padding = '8px 10px';
        row.style.borderRadius = '8px';
        row.style.background = 'var(--bg-elevated)';
        row.style.border = '1px solid var(--border-subtle)';

        const info = document.createElement('div');
        info.style.minWidth = '0';
        const title = document.createElement('div');
        title.style.fontSize = '13px';
        title.style.fontWeight = '600';
        title.textContent = item.name;
        const sub = document.createElement('div');
        sub.className = 'card-desc';
        sub.textContent = (item.language === 'py' ? 'Python' : 'JavaScript') + (item.isZip ? ' · ZIP' : '') + ' · ' + RSUI.formatDate(item.updatedAt);
        info.appendChild(title);
        info.appendChild(sub);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-sm';
        btn.textContent = 'Muat';
        btn.addEventListener('click', () => loadExistingScript(item.id, true));

        row.appendChild(info);
        row.appendChild(btn);
        box.appendChild(row);
      });
    } catch (err) {
      box.innerHTML = '';
      const errDiv = document.createElement('div');
      errDiv.className = 'card-desc';
      errDiv.style.color = '#f87171';
      errDiv.textContent = err.message;
      box.appendChild(errDiv);
    }
  }

  function setLoadedScript(script) {
    if (!script || !script.id) {
      throw new Error('Data skrip dari server tidak lengkap. Coba muat ulang halaman.');
    }
    state.scriptId = script.id;
    state.script = script;
    state.analysis = null;

    $('active-script-bar').classList.remove('hidden');
    $('active-script-name').textContent = script.name;
    $('active-script-meta').textContent = (script.language === 'py' ? 'Python' : 'JavaScript') +
      ' · Entry: ' + script.entry + (script.isZip ? ' · Paket ZIP' : '');

    if (!$('setting-title').value.trim()) {
      $('setting-title').placeholder = script.name;
    }

    // Reset analisa & preview sebelum dianalisa ulang
    $('analysis-card').classList.add('hidden');
    $('btn-start-render').disabled = true;
    $('btn-res-meta').disabled = true;
    $('btn-res-meta').textContent = 'Ikut Ukuran Skrip';
    $('btn-dur-meta').disabled = true;
    resetPreviewStage();
    updateAudioUI();
  }

  async function loadExistingScript(scriptId, autoAnalyze) {
    try {
      const data = await RSApi.getScript(scriptId);
      setLoadedScript(data.script);
      RSUI.toast('Skrip "' + data.script.name + '" dimuat.', 'ok');
      if (autoAnalyze) {
        await runAnalysis();
      }
    } catch (err) {
      RSUI.toast(err.message, 'error');
    }
  }

  async function handleFileUpload(file) {
    if (!file) return;
    const errBox = $('upload-error-box');
    const titleEl = $('dropzone-title');
    errBox.classList.add('hidden');
    errBox.textContent = '';
    titleEl.textContent = 'Mengupload "' + file.name + '"...';
    try {
      const res = await RSApi.uploadFile(file);
      setLoadedScript(res.script);
      RSUI.toast('File "' + res.script.name + '" berhasil diupload.', 'ok');
      await runAnalysis();
    } catch (err) {
      errBox.textContent = err.message || 'Gagal mengupload file.';
      errBox.classList.remove('hidden');
      RSUI.toast(err.message, 'error');
    } finally {
      titleEl.textContent = 'Ketuk untuk pilih file atau seret ke sini';
    }
  }

  // ==========================================================================
  // ANALISA SKRIP
  // ==========================================================================
  async function runAnalysis() {
    if (!state.scriptId) {
      RSUI.toast('Muat skrip terlebih dahulu.', 'warn');
      return;
    }

    const btn = $('btn-analyze');
    btn.disabled = true;
    btn.textContent = 'Menganalisa...';

    try {
      const params = getRenderParams();
      const result = await RSApi.analyze({
        scriptId: state.scriptId,
        width: params.width,
        height: params.height,
        fps: params.fps,
        duration: params.duration,
      });

      state.analysis = result;
      renderAnalysisResult(result);

      // Terapkan meta default bila ada
      const hasMetaDefaults = Boolean(
        result.meta && (result.meta.defaultDuration || result.meta.defaultFps || result.meta.width || result.meta.height)
      );
      const hasMetaSize = Boolean(result.meta && result.meta.width && result.meta.height);
      $('btn-res-meta').disabled = !hasMetaSize;
      $('btn-res-meta').textContent = hasMetaSize
        ? ('Ikut Ukuran Skrip (' + result.meta.width + '×' + result.meta.height + ')')
        : 'Ikut Ukuran Skrip';
      $('btn-dur-meta').disabled = !(result.meta && result.meta.defaultDuration);

      if (result.status !== 'invalid') {
        $('btn-start-render').disabled = false;
        if (!result.legacyMode) {
          enablePreviewControls(true);
          requestFramePreview();
        } else {
          enablePreviewControls(false);
        }
      } else {
        $('btn-start-render').disabled = true;
        enablePreviewControls(false);
      }

      updateAudioUI();
      if (hasMetaDefaults && result.meta.title && !$('setting-title').value.trim()) {
        $('setting-title').placeholder = result.meta.title;
      }
    } catch (err) {
      RSUI.toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Analisa Skrip';
    }
  }

  function renderAnalysisResult(res) {
    $('analysis-card').classList.remove('hidden');
    const banner = $('analysis-banner');
    banner.className = 'status-row ' + (res.status === 'ok' ? 'ok' : (res.status === 'warning' ? 'warning' : 'error'));

    let bannerText = '';
    if (res.status === 'ok') {
      bannerText = 'Lolos analisa. Skrip siap dipreview dan dirender.';
    } else if (res.status === 'warning') {
      bannerText = res.legacyMode
        ? 'Mode Legacy (tanpa preview frame). Siap dirender.'
        : 'Lolos dengan peringatan. Periksa catatan di bawah sebelum render.';
    } else {
      bannerText = 'Skrip tidak valid: ' + (res.errors && res.errors[0] ? res.errors[0] : 'Periksa daftar error.');
    }
    banner.textContent = bannerText;

    const estEl = $('analysis-estimate');
    if (res.estimate) {
      estEl.textContent =
        'Kecepatan: ' + res.estimate.msPerFrame + ' ms/frame · ' +
        'Perkiraan render: ~' + res.estimate.totalSeconds + ' dtk · ' +
        'Perkiraan ukuran: ~' + res.estimate.estimatedSizeMb + ' MB';
    } else {
      estEl.textContent = '';
    }

    const list = $('analysis-checks');
    list.innerHTML = '';
    (res.checks || []).forEach((chk) => {
      const li = document.createElement('li');
      li.className = 'check-item';

      const icon = document.createElement('span');
      icon.className = 'check-icon ' + chk.status;
      icon.textContent = chk.status === 'ok' ? '✓' : (chk.status === 'warning' ? '!' : (chk.status === 'error' ? '✕' : 'i'));

      const body = document.createElement('div');
      const name = document.createElement('div');
      name.style.fontWeight = '600';
      name.textContent = chk.name;
      const msg = document.createElement('div');
      msg.className = 'card-desc';
      msg.textContent = chk.message;

      body.appendChild(name);
      body.appendChild(msg);
      li.appendChild(icon);
      li.appendChild(body);
      list.appendChild(li);
    });
  }

  // ==========================================================================
  // AUDIO (DETEKSI OTOMATIS & UPLOAD MANUAL)
  // ==========================================================================
  function getEffectiveAudioState() {
    const useAudio = $('audio-use-toggle').checked;
    if (state.manualAudio) {
      return {
        available: true,
        active: useAudio,
        source: 'upload',
        label: state.manualAudio.filename,
        durationSec: state.manualAudio.durationSec,
        streamUrl: RSApi.mediaUrl('/api/audio/' + encodeURIComponent(state.manualAudio.audioId) + '/stream'),
      };
    }

    const detected = state.analysis && state.analysis.audio;
    if (detected && detected.detected && detected.valid) {
      return {
        available: true,
        active: useAudio,
        source: detected.source,
        label: detected.file,
        durationSec: detected.durationSec,
        streamUrl: RSApi.mediaUrl('/api/audio/script/' + encodeURIComponent(state.scriptId) + '/stream'),
      };
    }

    return {
      available: false,
      active: false,
      source: null,
      label: null,
      durationSec: 0,
      streamUrl: null,
    };
  }

  function updateAudioUI() {
    const info = getEffectiveAudioState();
    const box = $('audio-status-box');
    const player = $('audio-mini-player');
    const optsGrid = $('audio-options-grid');
    const removeBtn = $('btn-remove-audio');
    const durAudioBtn = $('btn-dur-audio');
    const previewAudioLabel = $('preview-audio-label');

    removeBtn.classList.toggle('hidden', !state.manualAudio);
    durAudioBtn.disabled = !info.available || !(info.durationSec > 0);

    if (!info.available) {
      box.className = 'status-row info';
      box.textContent = 'Tidak ada audio. Hasil akan dirender tanpa suara. Upload audio jika ingin menambahkan.';
      player.classList.add('hidden');
      player.removeAttribute('src');
      optsGrid.classList.add('hidden');
      previewAudioLabel.textContent = 'Tanpa audio';
      return;
    }

    const durFmt = RSUI.formatClock(info.durationSec);
    if (info.source === 'upload') {
      box.className = info.active ? 'status-row ok' : 'status-row warning';
      box.textContent = (info.active ? 'Upload manual: ' : 'Upload manual (dinonaktifkan): ') +
        info.label + ' (' + durFmt + ')';
    } else {
      const srcName = info.source === 'zip-manifest' || info.source === 'zip-assets' ? 'ZIP' : 'skrip';
      box.className = info.active ? 'status-row ok' : 'status-row warning';
      box.textContent = (info.active ? 'Terdeteksi dari ' + srcName + ': ' : 'Terdeteksi dari ' + srcName + ' (dinonaktifkan): ') +
        info.label + ' (' + durFmt + ')';
    }

    optsGrid.classList.toggle('hidden', !info.active);
    if (info.streamUrl) {
      if (player.getAttribute('src') !== info.streamUrl) {
        player.src = info.streamUrl;
      }
      player.classList.remove('hidden');
    }

    if (info.active) {
      const labelSrc = info.source === 'upload' ? 'upload' : (info.source === 'script-meta' ? 'script' : 'ZIP');
      previewAudioLabel.textContent = 'Dengan audio (sumber: ' + labelSrc + ')';
    } else {
      previewAudioLabel.textContent = 'Tanpa audio';
    }
  }

  // ==========================================================================
  // PREVIEW FRAME & PREVIEW KLIP
  // ==========================================================================
  function resetPreviewStage() {
    $('preview-placeholder').classList.remove('hidden');
    $('preview-loading').classList.add('hidden');
    $('preview-frame-img').classList.add('hidden');
    $('preview-clip-video').classList.add('hidden');
    $('btn-toggle-clip-mute').classList.add('hidden');
    if (state.clipBlobUrl) {
      URL.revokeObjectURL(state.clipBlobUrl);
      state.clipBlobUrl = null;
    }
    enablePreviewControls(false);
  }

  function enablePreviewControls(enabled) {
    const isLegacy = Boolean(state.analysis && state.analysis.legacyMode);
    $('preview-legacy-note').classList.toggle('hidden', !isLegacy);
    $('preview-controls-wrap').classList.toggle('hidden', isLegacy);

    $('preview-time-slider').disabled = !enabled;
    $('btn-jump-start').disabled = !enabled;
    $('btn-jump-mid').disabled = !enabled;
    $('btn-jump-end').disabled = !enabled;
    $('btn-preview-clip').disabled = !enabled;
    $('btn-preview-top').disabled = !enabled;
  }

  function updateTimeLabel() {
    const val = Number($('preview-time-slider').value) || 0;
    $('preview-time-label').textContent = val.toFixed(1) + ' dtk';
  }

  function syncClipStartFromSlider() {
    const dur = Math.max(0.5, Number($('setting-duration').value) || 10);
    const val = Math.max(0, Math.min(Math.max(0, dur - 0.5), Number($('preview-time-slider').value) || 0));
    $('clip-start').value = val.toFixed(1);
  }

  function requestFramePreviewDebounced() {
    updateTimeLabel();
    syncClipStartFromSlider();
    clearTimeout(state.frameDebounceTimer);
    state.frameDebounceTimer = setTimeout(requestFramePreview, 200);
  }

  function requestFramePreview() {
    if (!state.scriptId || !state.analysis || state.analysis.status === 'invalid' || state.analysis.legacyMode) {
      return;
    }
    const params = getRenderParams();
    const t = Math.max(0, Math.min(params.duration, Number($('preview-time-slider').value) || 0));
    const url = RSApi.mediaUrl(
      '/api/preview/frame?scriptId=' + encodeURIComponent(state.scriptId) +
      '&t=' + encodeURIComponent(t) +
      '&width=' + encodeURIComponent(params.width) +
      '&height=' + encodeURIComponent(params.height) +
      '&fps=' + encodeURIComponent(params.fps) +
      '&duration=' + encodeURIComponent(params.duration) +
      '&_=' + Date.now()
    );

    const img = $('preview-frame-img');
    img.onload = () => {
      $('preview-loading').classList.add('hidden');
      $('preview-placeholder').classList.add('hidden');
      $('preview-clip-video').classList.add('hidden');
      $('btn-toggle-clip-mute').classList.add('hidden');
      img.classList.remove('hidden');
    };
    img.onerror = () => {
      RSUI.toast('Gagal memuat preview frame.', 'error');
    };
    img.src = url;
  }

  async function createPreviewClip() {
    if (!state.scriptId || !state.analysis || state.analysis.status === 'invalid' || state.analysis.legacyMode) {
      return;
    }

    if (state.clipAbortController) {
      state.clipAbortController.abort();
    }
    state.clipAbortController = new AbortController();

    const btnClip = $('btn-preview-clip');
    const btnTop = $('btn-preview-top');
    const btnCancel = $('btn-cancel-clip');
    btnClip.disabled = true;
    btnTop.disabled = true;
    btnClip.textContent = 'Merender preview...';
    btnTop.textContent = 'Merender...';
    btnCancel.classList.remove('hidden');

    // Langsung tampilkan status proses di area preview agar responsif saat tombol diklik
    $('preview-placeholder').classList.add('hidden');
    $('preview-frame-img').classList.add('hidden');
    $('preview-clip-video').classList.add('hidden');
    $('preview-loading').classList.remove('hidden');

    try {
      const params = getRenderParams();
      const start = Math.max(0, Number($('clip-start').value) || 0);
      const length = Math.max(0.5, Math.min(15, Number($('clip-length').value) || 5));
      const audioInfo = getEffectiveAudioState();

      const res = await RSApi.previewClip({
        scriptId: state.scriptId,
        start,
        length,
        width: params.width,
        height: params.height,
        duration: params.duration,
        fps: params.fps,
        audioId: state.manualAudio ? state.manualAudio.audioId : null,
        useAudio: $('audio-use-toggle').checked,
        audioOptions: getAudioOptions(),
      }, state.clipAbortController.signal);

      const hasAudioHeader = res.headers.get('X-Preview-Has-Audio') === '1';
      const blob = await res.blob();
      if (state.clipBlobUrl) URL.revokeObjectURL(state.clipBlobUrl);
      state.clipBlobUrl = URL.createObjectURL(blob);

      const video = $('preview-clip-video');
      video.src = state.clipBlobUrl;
      video.muted = !hasAudioHeader;
      if (!hasAudioHeader) {
        video.setAttribute('controlsList', 'novolume');
      } else {
        video.removeAttribute('controlsList');
      }

      $('preview-loading').classList.add('hidden');
      $('preview-placeholder').classList.add('hidden');
      $('preview-frame-img').classList.add('hidden');
      video.classList.remove('hidden');

      const muteBtn = $('btn-toggle-clip-mute');
      muteBtn.classList.toggle('hidden', !hasAudioHeader);
      muteBtn.textContent = video.muted ? 'Bunyikan' : 'Bisukan';

      if (hasAudioHeader) {
        const srcText = audioInfo.source === 'upload' ? 'upload' : (audioInfo.source === 'script-meta' ? 'script' : 'ZIP');
        $('preview-audio-label').textContent = 'Dengan audio (sumber: ' + srcText + ')';
      } else {
        $('preview-audio-label').textContent = 'Tanpa audio';
      }

      try {
        await video.play();
      } catch (_) {
        // Fallback jika browser memblokir autoplay bersuara
        if (hasAudioHeader && !video.muted) {
          video.muted = true;
          muteBtn.textContent = 'Bunyikan';
          video.play().catch(() => {});
          RSUI.toast('Preview diputar senyap oleh browser. Tekan Bunyikan untuk mendengar audio.', 'warn');
        }
      }
      RSUI.toast('Preview video siap.', 'ok');
    } catch (err) {
      $('preview-loading').classList.add('hidden');
      if (err.name === 'AbortError') {
        requestFramePreview();
      } else {
        $('preview-placeholder').classList.remove('hidden');
        RSUI.toast(err.message || 'Gagal membuat preview video.', 'error');
      }
    } finally {
      state.clipAbortController = null;
      const params = getRenderParams();
      const canPreview = Boolean(state.scriptId && state.analysis && state.analysis.status !== 'invalid' && !state.analysis.legacyMode);
      btnClip.disabled = !canPreview;
      btnTop.disabled = !canPreview;
      btnClip.textContent = 'Preview Video (' + params.width + '×' + params.height + ' · ' + params.fps + 'fps)';
      btnTop.textContent = 'Preview Video';
      btnCancel.classList.add('hidden');
    }
  }

  // ==========================================================================
  // RENDER FINAL & SSE PROGRESS
  // ==========================================================================
  async function startFinalRender() {
    if (!state.scriptId || !state.analysis || state.analysis.status === 'invalid') {
      RSUI.toast('Analisa skrip harus lolos sebelum render.', 'warn');
      return;
    }

    const params = getRenderParams();
    const payload = {
      scriptId: state.scriptId,
      title: params.title,
      width: params.width,
      height: params.height,
      fps: params.fps,
      duration: params.duration,
      quality: params.quality,
      crf: params.crf,
      bitrateKbps: params.bitrateKbps || undefined,
      preset: params.preset,
      audioId: state.manualAudio ? state.manualAudio.audioId : null,
      useAudio: $('audio-use-toggle').checked,
      audioOptions: getAudioOptions(),
    };

    const btn = $('btn-start-render');
    btn.disabled = true;

    try {
      const res = await RSApi.startRender(payload);
      attachToJob(res.job);
      RSUI.toast('Job render dimulai.', 'ok');
    } catch (err) {
      btn.disabled = false;
      RSUI.toast(err.message, 'error');
    }
  }

  function attachToJob(job) {
    if (!job || !job.id) {
      throw new Error('Data job render tidak valid dari server.');
    }
    if (state.unsubscribeJob) {
      state.unsubscribeJob();
      state.unsubscribeJob = null;
    }

    state.activeJobId = job.id;
    $('render-progress-panel').classList.remove('hidden');
    $('job-active-actions').classList.remove('hidden');
    $('job-done-actions').classList.add('hidden');
    $('job-log-box').textContent = '';

    updateJobDisplay(job);

    state.unsubscribeJob = RSApi.subscribeJob(job.id, {
      onSnapshot: (snap) => {
        updateJobDisplay(snap);
        if (snap.logs && snap.logs.length) {
          $('job-log-box').textContent = snap.logs.join('\n') + '\n';
        }
      },
      onStatus: (j) => updateJobDisplay(j),
      onProgress: (prog) => {
        $('job-percent-text').textContent = prog.percent + '%';
        $('job-progress-fill').style.width = prog.percent + '%';
        const etaStr = prog.etaSec !== null ? (' · ETA ~' + prog.etaSec + ' dtk') : '';
        $('job-metrics-text').textContent =
          'Frame ' + prog.frame + ' / ' + prog.totalFrames + ' · ' + (prog.renderFps || 0) + ' fps' + etaStr;
      },
      onLog: ({ line }) => {
        const box = $('job-log-box');
        box.textContent += line + '\n';
        box.scrollTop = box.scrollHeight;
      },
      onDone: (j) => {
        updateJobDisplay(j);
        $('btn-start-render').disabled = false;
        $('job-active-actions').classList.add('hidden');
        $('job-done-actions').classList.remove('hidden');
        if (j && j.result && j.result.id) {
          $('btn-download-result').href = RSApi.mediaUrl('/api/gallery/' + encodeURIComponent(j.result.id) + '/download');
        }
        if (j.audioFallback) {
          RSUI.toast('Render selesai tanpa audio karena audio gagal diproses.', 'warn');
        } else {
          RSUI.toast('Render selesai! Video masuk ke Galeri.', 'ok');
        }
      },
      onError: (j) => {
        updateJobDisplay(j);
        $('btn-start-render').disabled = false;
        $('job-active-actions').classList.add('hidden');
        RSUI.toast(j.error || 'Render gagal.', 'error');
      },
      onCancelled: (j) => {
        updateJobDisplay(j);
        $('btn-start-render').disabled = false;
        $('job-active-actions').classList.add('hidden');
        RSUI.toast('Render dibatalkan.', 'warn');
      },
    });
  }

  function updateJobDisplay(job) {
    const statusMap = {
      queued: 'Menunggu antrian...',
      running: 'Sedang merender...',
      completed: 'Render selesai',
      failed: 'Render gagal: ' + (job.error || ''),
      cancelled: 'Dibatalkan',
    };
    $('job-status-text').textContent = statusMap[job.status] || job.status;
    const pct = job.progress ? job.progress.percent : 0;
    $('job-percent-text').textContent = pct + '%';
    $('job-progress-fill').style.width = pct + '%';
    if (job.progress) {
      const etaStr = job.progress.etaSec !== null ? (' · ETA ~' + job.progress.etaSec + ' dtk') : '';
      $('job-metrics-text').textContent =
        'Frame ' + job.progress.frame + ' / ' + job.progress.totalFrames + ' · ' + (job.progress.renderFps || 0) + ' fps' + etaStr;
    }
  }

  // ==========================================================================
  // EVENT BINDINGS
  // ==========================================================================
  function bindEvents() {
    initTabs();

    // Dropzone & upload
    const dropzone = $('dropzone');
    const fileInput = $('file-input');
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        handleFileUpload(e.target.files[0]);
        e.target.value = '';
      }
    });
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleFileUpload(e.dataTransfer.files[0]);
      }
    });

    // Contoh bawaan
    $('btn-load-example').addEventListener('click', async () => {
      const filename = $('example-select').value;
      if (!filename) return;
      try {
        const res = await RSApi.importExample(filename);
        setLoadedScript(res.script);
        RSUI.toast('Contoh "' + filename + '" dimuat.', 'ok');
        await runAnalysis();
      } catch (err) {
        RSUI.toast(err.message, 'error');
      }
    });

    // Tempel kode
    $('btn-save-paste').addEventListener('click', async () => {
      const code = $('paste-code').value;
      const language = $('paste-lang').value;
      const name = $('paste-name').value.trim() || (language === 'py' ? 'main.py' : 'main.js');
      if (!code.trim()) {
        RSUI.toast('Tempelkan kode terlebih dahulu.', 'warn');
        return;
      }
      try {
        const res = await RSApi.uploadCode(code, language, name);
        setLoadedScript(res.script);
        RSUI.toast('Skrip "' + res.script.name + '" disimpan.', 'ok');
        await runAnalysis();
      } catch (err) {
        RSUI.toast(err.message, 'error');
      }
    });

    $('btn-refresh-lib').addEventListener('click', loadQuickLibrary);
    $('btn-analyze').addEventListener('click', runAnalysis);

    // Setelan
    ['setting-aspect', 'setting-resolution', 'setting-width', 'setting-height', 'setting-fps', 'setting-fps-custom',
      'setting-quality', 'setting-crf', 'setting-bitrate', 'setting-preset', 'setting-duration']
      .forEach((id) => {
        $(id).addEventListener('change', () => {
          syncSettingsVisibility();
          saveSettings();
          if (id === 'setting-aspect' || id === 'setting-resolution' || id === 'setting-width' || id === 'setting-height') {
            requestFramePreviewDebounced();
          }
        });
      });

    $('btn-res-meta').addEventListener('click', () => {
      const m = state.analysis && state.analysis.meta;
      if (!m || !m.width || !m.height) return;
      const mw = makeEvenDim(m.width);
      const mh = makeEvenDim(m.height);
      let matched = false;
      for (const asp of Object.keys(ASPECT_RATIOS)) {
        for (const opt of Array.from($('setting-resolution').options)) {
          const dims = computePresetDimensions(asp, opt.value);
          if (dims && dims[0] === mw && dims[1] === mh) {
            $('setting-aspect').value = asp;
            $('setting-resolution').value = opt.value;
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
      if (!matched) {
        $('setting-aspect').value = 'custom';
        $('setting-width').value = mw;
        $('setting-height').value = mh;
      }
      syncSettingsVisibility();
      saveSettings();
      requestFramePreview();
      RSUI.toast('Ukuran disetel ke ' + mw + ' × ' + mh + ' px.', 'ok');
    });

    $('btn-dur-meta').addEventListener('click', () => {
      const dur = state.analysis && state.analysis.meta && state.analysis.meta.defaultDuration;
      if (dur) {
        $('setting-duration').value = dur;
        syncSettingsVisibility();
        saveSettings();
        RSUI.toast('Durasi disetel ke ' + dur + ' detik.', 'ok');
      }
    });

    $('btn-dur-audio').addEventListener('click', () => {
      const info = getEffectiveAudioState();
      if (info.available && info.durationSec > 0) {
        const rounded = Math.round(info.durationSec * 10) / 10;
        $('setting-duration').value = rounded;
        syncSettingsVisibility();
        saveSettings();
        RSUI.toast('Durasi mengikuti panjang audio (' + rounded + ' detik).', 'ok');
      }
    });

    // Audio
    $('btn-upload-audio').addEventListener('click', () => $('audio-file-input').click());
    $('audio-file-input').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const uploadBtn = $('btn-upload-audio');
      const labelSpan = uploadBtn.querySelector('span');
      uploadBtn.disabled = true;
      if (labelSpan) labelSpan.textContent = 'Mengupload...';
      try {
        const res = await RSApi.uploadAudio(file);
        state.manualAudio = res;
        $('audio-use-toggle').checked = true;
        updateAudioUI();
        RSUI.toast('Audio "' + res.filename + '" diupload.', 'ok');
      } catch (err) {
        RSUI.toast(err.message, 'error');
      } finally {
        uploadBtn.disabled = false;
        if (labelSpan) labelSpan.textContent = 'Upload Audio';
      }
    });

    $('btn-remove-audio').addEventListener('click', async () => {
      if (state.manualAudio) {
        await RSApi.deleteAudio(state.manualAudio.audioId).catch(() => {});
        state.manualAudio = null;
        updateAudioUI();
        RSUI.toast('Audio upload manual dihapus.', 'ok');
      }
    });

    $('audio-use-toggle').addEventListener('change', updateAudioUI);
    $('audio-volume').addEventListener('input', () => {
      $('audio-volume-val').textContent = $('audio-volume').value;
    });

    // Preview
    $('preview-time-slider').addEventListener('input', requestFramePreviewDebounced);
    $('btn-jump-start').addEventListener('click', () => {
      $('preview-time-slider').value = '0';
      updateTimeLabel();
      syncClipStartFromSlider();
      requestFramePreview();
    });
    $('btn-jump-mid').addEventListener('click', () => {
      const dur = Number($('setting-duration').value) || 10;
      $('preview-time-slider').value = String((dur / 2).toFixed(1));
      updateTimeLabel();
      syncClipStartFromSlider();
      requestFramePreview();
    });
    $('btn-jump-end').addEventListener('click', () => {
      const dur = Number($('setting-duration').value) || 10;
      $('preview-time-slider').value = String(Math.max(0, dur - 0.1).toFixed(1));
      updateTimeLabel();
      syncClipStartFromSlider();
      requestFramePreview();
    });

    $('btn-preview-top').addEventListener('click', createPreviewClip);
    $('btn-preview-clip').addEventListener('click', createPreviewClip);
    $('btn-cancel-clip').addEventListener('click', () => {
      if (state.clipAbortController) state.clipAbortController.abort();
      RSApi.cancelPreviewClip();
    });
    $('btn-toggle-clip-mute').addEventListener('click', () => {
      const vid = $('preview-clip-video');
      vid.muted = !vid.muted;
      $('btn-toggle-clip-mute').textContent = vid.muted ? 'Bunyikan' : 'Bisukan';
    });

    // Render
    $('btn-start-render').addEventListener('click', startFinalRender);
    $('btn-cancel-render').addEventListener('click', async () => {
      if (!state.activeJobId) return;
      try {
        await RSApi.cancelJob(state.activeJobId);
      } catch (err) {
        RSUI.toast(err.message, 'error');
      }
    });
  }

  async function boot() {
    applySettingsToDom(readSavedSettings());
    syncSettingsVisibility();
    bindEvents();

    const authed = await RSUI.ensureAuth();
    if (!authed) return;

    loadExamples();

    // Cek kesehatan FFmpeg & Canvas
    try {
      const health = await RSApi.health();
      state.health = health;
      const warnings = [];
      if (!health.ffmpeg?.ffmpeg) warnings.push('FFmpeg belum terpasang');
      if (!health.canvas?.available) warnings.push('Modul Canvas belum tersedia');
      if (!health.python?.available) warnings.push('Python tidak tersedia (hanya JS aktif)');
      if (warnings.length > 0) {
        const banner = $('env-warning-banner');
        banner.textContent = 'Info sistem: ' + warnings.join(' · ');
        banner.classList.remove('hidden');
      }
    } catch (_) {}

    // Jika dibuka dari halaman Script / Galeri via ?scriptId=...
    const params = new URLSearchParams(window.location.search);
    const initialScriptId = params.get('scriptId');
    if (initialScriptId) {
      await loadExistingScript(initialScriptId, true);
    }

    // Jika ada job yang sedang berjalan, sambungkan otomatis
    try {
      const jobsRes = await RSApi.listJobs();
      const active = (jobsRes.jobs || []).find((j) => j && j.id && (j.status === 'running' || j.status === 'queued'));
      if (active) attachToJob(active);
    } catch (_) {}
  }

  boot();
})();
