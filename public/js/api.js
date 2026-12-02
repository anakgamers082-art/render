// Pembungkus API Render Studio (tanpa dependensi eksternal)
(function (global) {
  'use strict';

  const TOKEN_KEY = 'rs_auth_token_mem';
  let memoryToken = '';

  function getToken() {
    if (memoryToken) return memoryToken;
    try {
      memoryToken = sessionStorage.getItem(TOKEN_KEY) || '';
    } catch (_) {
      memoryToken = '';
    }
    return memoryToken;
  }

  function setToken(token) {
    memoryToken = token || '';
    try {
      if (memoryToken) sessionStorage.setItem(TOKEN_KEY, memoryToken);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (_) {}
  }

  function authHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const t = getToken();
    if (t) headers['Authorization'] = 'Bearer ' + t;
    return headers;
  }

  async function request(url, options) {
    const opts = Object.assign({}, options || {});
    const rawResponse = Boolean(opts.rawResponse);
    delete opts.rawResponse;
    opts.credentials = 'same-origin';
    opts.cache = opts.cache || 'no-store';
    opts.headers = authHeaders(opts.headers);

    const res = await fetch(url, opts);
    if (res.status === 401) {
      if (typeof global.RSUI !== 'undefined' && typeof global.RSUI.promptPin === 'function') {
        global.RSUI.promptPin();
      }
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error || 'Memerlukan PIN untuk mengakses server.');
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = await res.json();
      if (!res.ok) {
        const err = new Error(data.error || 'Permintaan gagal (' + res.status + ')');
        err.data = data;
        throw err;
      }
      return data;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(text || 'Permintaan gagal (' + res.status + ')');
    }

    if (rawResponse) {
      return res;
    }

    const text = await res.text().catch(() => '');
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new Error('Respons server tidak valid (bukan JSON, HTTP ' + res.status + '). Coba muat ulang halaman.');
    }
  }

  function mediaUrl(path) {
    const t = getToken();
    if (!t) return path;
    const sep = path.includes('?') ? '&' : '?';
    return path + sep + 'token=' + encodeURIComponent(t);
  }

  function subscribeJob(jobId, handlers) {
    let es = null;
    let closed = false;
    let retryTimer = null;

    function connect() {
      if (closed) return;
      es = new EventSource(mediaUrl('/api/jobs/' + encodeURIComponent(jobId) + '/events'));

      es.addEventListener('snapshot', (e) => {
        try { handlers.onSnapshot && handlers.onSnapshot(JSON.parse(e.data)); } catch (_) {}
      });
      es.addEventListener('status', (e) => {
        try { handlers.onStatus && handlers.onStatus(JSON.parse(e.data)); } catch (_) {}
      });
      es.addEventListener('progress', (e) => {
        try { handlers.onProgress && handlers.onProgress(JSON.parse(e.data)); } catch (_) {}
      });
      es.addEventListener('log', (e) => {
        try { handlers.onLog && handlers.onLog(JSON.parse(e.data)); } catch (_) {}
      });
      es.addEventListener('done', (e) => {
        closed = true;
        es.close();
        try { handlers.onDone && handlers.onDone(JSON.parse(e.data)); } catch (_) {}
      });
      es.addEventListener('error', (e) => {
        if (e && e.data) {
          closed = true;
          es.close();
          try { handlers.onError && handlers.onError(JSON.parse(e.data)); } catch (_) {}
        }
      });
      es.addEventListener('cancelled', (e) => {
        closed = true;
        es.close();
        try { handlers.onCancelled && handlers.onCancelled(JSON.parse(e.data)); } catch (_) {}
      });

      es.onerror = () => {
        if (closed) return;
        es.close();
        clearTimeout(retryTimer);
        retryTimer = setTimeout(connect, 2000);
      };
    }

    connect();
    return function unsubscribe() {
      closed = true;
      clearTimeout(retryTimer);
      if (es) es.close();
    };
  }

  global.RSApi = {
    getToken,
    setToken,
    request,
    mediaUrl,
    subscribeJob,
    authStatus: () => request('/api/auth/status'),
    loginPin: (pin) => request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    }),
    health: () => request('/api/health'),
    listExamples: () => request('/api/examples'),
    importExample: (filename) => request('/api/examples/' + encodeURIComponent(filename) + '/import', { method: 'POST' }),
    uploadFile: (file, name) => {
      const fd = new FormData();
      fd.append('file', file);
      if (name) fd.append('name', name);
      return request('/api/upload', { method: 'POST', body: fd });
    },
    uploadCode: (code, language, name) => request('/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, language, name }),
    }),
    listScripts: () => request('/api/scripts'),
    getScript: (id) => request('/api/scripts/' + encodeURIComponent(id)),
    updateScript: (id, payload) => request('/api/scripts/' + encodeURIComponent(id), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    deleteScript: (id) => request('/api/scripts/' + encodeURIComponent(id), { method: 'DELETE' }),
    analyze: (payload) => request('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    uploadAudio: (file) => {
      const fd = new FormData();
      fd.append('file', file);
      return request('/api/audio', { method: 'POST', body: fd });
    },
    deleteAudio: (id) => request('/api/audio/' + encodeURIComponent(id), { method: 'DELETE' }),
    previewClip: (payload, signal) => request('/api/preview/clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
      rawResponse: true,
    }),
    cancelPreviewClip: () => request('/api/preview/clip/cancel', { method: 'POST' }).catch(() => {}),
    startRender: (payload) => request('/api/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    listJobs: () => request('/api/jobs'),
    cancelJob: (id) => request('/api/jobs/' + encodeURIComponent(id) + '/cancel', { method: 'POST' }),
    listGallery: () => request('/api/gallery'),
    deleteGalleryItem: (id) => request('/api/gallery/' + encodeURIComponent(id), { method: 'DELETE' }),
    rerenderGalleryItem: (id) => request('/api/gallery/' + encodeURIComponent(id) + '/rerender', { method: 'POST' }),
    getSkill: () => request('/api/skill'),
  };
})(window);
