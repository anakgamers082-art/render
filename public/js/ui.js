// Utilitas UI umum: toast, format waktu/ukuran, modal PIN, dan interaksi UI halus
(function (global) {
  'use strict';

  const TOAST_ICONS = {
    ok: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>',
    warn: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>',
    error: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>',
  };

  function toast(message, type) {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      container.setAttribute('aria-live', 'polite');
      document.body.appendChild(container);
    }

    const kind = type === 'warn' || type === 'error' ? type : 'ok';
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.setAttribute('role', 'status');

    const iconWrap = document.createElement('span');
    iconWrap.innerHTML = TOAST_ICONS[kind] || TOAST_ICONS.ok;
    const textEl = document.createElement('span');
    textEl.textContent = String(message || '');

    if (iconWrap.firstChild) {
      el.appendChild(iconWrap.firstChild);
    }
    el.appendChild(textEl);
    container.appendChild(el);

    let dismissed = false;
    function dismiss() {
      if (dismissed) return;
      dismissed = true;
      el.classList.add('toast-leaving');
      setTimeout(() => el.remove(), 180);
    }

    el.addEventListener('click', dismiss);
    setTimeout(dismiss, 3600);
  }

  function formatDuration(sec) {
    const val = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(val / 60);
    const rem = val % 60;
    if (mins > 0) {
      return mins + ':' + String(Math.floor(rem)).padStart(2, '0');
    }
    return val.toFixed(val % 1 === 0 ? 0 : 1) + ' dtk';
  }

  function formatClock(sec) {
    const val = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(val / 60);
    const s = val % 60;
    return m + ':' + String(s).padStart(2, '0');
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatDate(iso) {
    if (!iso) return '-';
    try {
      return new Date(iso).toLocaleString('id-ID', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch (_) {
      return iso;
    }
  }

  let pinModalOpen = false;
  function promptPin(onSuccess) {
    if (pinModalOpen) return;
    pinModalOpen = true;

    let backdrop = document.getElementById('pin-modal-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'pin-modal-backdrop';
      backdrop.className = 'modal-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');

      const panel = document.createElement('div');
      panel.className = 'modal-panel modal-panel-sm';

      const title = document.createElement('h3');
      title.className = 'card-title';
      title.textContent = 'Masukkan PIN Akses';

      const desc = document.createElement('p');
      desc.className = 'card-desc mb-md';
      desc.textContent = 'Server Render Studio ini dilindungi PIN.';

      const form = document.createElement('form');
      form.className = 'stack stack-sm';

      const input = document.createElement('input');
      input.type = 'password';
      input.className = 'input';
      input.placeholder = 'PIN';
      input.required = true;
      input.autocomplete = 'current-password';

      const errEl = document.createElement('div');
      errEl.className = 'card-desc err-inline';

      const btn = document.createElement('button');
      btn.type = 'submit';
      btn.className = 'btn btn-primary btn-full';
      btn.textContent = 'Buka Akses';

      form.appendChild(input);
      form.appendChild(errEl);
      form.appendChild(btn);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        errEl.textContent = '';
        btn.disabled = true;
        try {
          const res = await global.RSApi.loginPin(input.value);
          if (res.token) global.RSApi.setToken(res.token);
          backdrop.classList.remove('open');
          pinModalOpen = false;
          toast('PIN diterima.', 'ok');
          if (typeof onSuccess === 'function') onSuccess();
          else global.location.reload();
        } catch (err) {
          errEl.textContent = err.message || 'PIN salah.';
        } finally {
          btn.disabled = false;
        }
      });

      panel.appendChild(title);
      panel.appendChild(desc);
      panel.appendChild(form);
      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
    }

    backdrop.classList.add('open');
  }

  async function ensureAuth() {
    try {
      const st = await global.RSApi.authStatus();
      if (st.pinEnabled && !st.authenticated) {
        promptPin();
        return false;
      }
      return true;
    } catch (_) {
      return true;
    }
  }

  function initChromeEnhancements() {
    document.body.classList.remove('rs-page-leaving');
    global.addEventListener('pageshow', () => {
      document.body.classList.remove('rs-page-leaving');
    });

    const topbar = document.querySelector('.topbar');
    if (topbar) {
      const onScroll = () => {
        topbar.classList.toggle('scrolled', global.scrollY > 8);
      };
      onScroll();
      global.addEventListener('scroll', onScroll, { passive: true });
    }

    // Sinkronkan aria-selected pada tab dalam tablist yang sama
    const tabBtns = document.querySelectorAll('.tab-btn[role="tab"]');
    if (tabBtns.length) {
      tabBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const list = btn.closest('[role="tablist"]');
          const group = list ? list.querySelectorAll('.tab-btn[role="tab"]') : tabBtns;
          group.forEach((b) => b.setAttribute('aria-selected', b === btn ? 'true' : 'false'));
        });
      });
    }

    // Transisi perpindahan halaman halus untuk tautan internal
    const prefersReduced = Boolean(
      global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
    document.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
      const link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!link) return;
      if (link.hasAttribute('download') || link.target === '_blank') return;
      const rawHref = link.getAttribute('href') || '';
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;

      let targetUrl;
      try {
        targetUrl = new URL(link.href, global.location.href);
      } catch (_) {
        return;
      }
      if (targetUrl.origin !== global.location.origin) return;
      if (
        targetUrl.pathname === global.location.pathname &&
        targetUrl.search === global.location.search
      ) {
        return;
      }
      if (prefersReduced) return;

      e.preventDefault();
      document.body.classList.add('rs-page-leaving');
      setTimeout(() => {
        global.location.href = targetUrl.href;
      }, 130);
    });

    // Tutup modal dengan tombol Escape
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const openVideoModal = document.querySelector('#video-modal.open');
      if (openVideoModal) {
        const closeBtn = document.getElementById('modal-close');
        if (closeBtn) closeBtn.click();
        return;
      }
      const openEditModal = document.querySelector('#edit-modal.open');
      if (openEditModal) {
        const closeBtn = document.getElementById('edit-close');
        if (closeBtn) closeBtn.click();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChromeEnhancements);
  } else {
    initChromeEnhancements();
  }

  global.RSUI = {
    toast,
    formatDuration,
    formatClock,
    formatBytes,
    formatDate,
    promptPin,
    ensureAuth,
  };
})(window);
