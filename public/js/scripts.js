// Logika halaman Perpustakaan Script (scripts.html)
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let allScripts = [];
  let activeFilter = 'all';
  let editingId = null;

  function filterAndRender() {
    const loadingEl = $('scripts-loading');
    const emptyEl = $('scripts-empty');
    const listEl = $('scripts-list');
    const queryEl = $('scripts-search');
    const query = queryEl ? (queryEl.value || '').trim().toLowerCase() : '';

    loadingEl.classList.add('hidden');

    const filtered = allScripts.filter((item) => {
      if (!item || !item.id) return false;
      if (activeFilter === 'zip' && !item.isZip) return false;
      if (activeFilter === 'py' && (item.isZip || item.language !== 'py')) return false;
      if (activeFilter === 'js' && (item.isZip || item.language === 'py')) return false;
      if (!query) return true;
      return (item.name || '').toLowerCase().includes(query) ||
        (item.entry || '').toLowerCase().includes(query);
    });

    if (filtered.length === 0) {
      listEl.classList.add('hidden');
      emptyEl.classList.remove('hidden');
      const p = emptyEl.querySelector('p');
      if (p) {
        p.textContent = allScripts.length === 0
          ? 'Belum ada skrip tersimpan.'
          : 'Tidak ada skrip yang cocok dengan pencarian atau filter.';
      }
      return;
    }

    emptyEl.classList.add('hidden');
    listEl.classList.remove('hidden');
    listEl.innerHTML = '';

    filtered.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'script-item';
      row.style.animationDelay = Math.min(idx * 30, 240) + 'ms';

      const identity = document.createElement('div');
      identity.className = 'script-identity';

      const emblem = document.createElement('span');
      emblem.className = 'script-emblem' +
        (item.isZip ? ' is-zip' : (item.language === 'py' ? ' is-py' : ''));
      emblem.textContent = item.isZip ? 'ZIP' : (item.language === 'py' ? 'PY' : 'JS');
      emblem.setAttribute('aria-hidden', 'true');

      const info = document.createElement('div');
      info.className = 'script-info';

      const title = document.createElement('div');
      title.className = 'script-name';
      title.textContent = item.name;

      const meta = document.createElement('div');
      meta.className = 'meta-line tabular';
      const statusLabel = item.lastAnalysisStatus === 'ok'
        ? 'Lolos'
        : item.lastAnalysisStatus === 'warning'
          ? 'Peringatan'
          : item.lastAnalysisStatus === 'invalid'
            ? 'Tidak Valid'
            : 'Belum Dianalisa';
      meta.textContent =
        (item.language === 'py' ? 'Python' : 'JavaScript') +
        (item.isZip ? ' · Paket ZIP' : '') +
        ' · Entry: ' + item.entry +
        ' · ' + statusLabel +
        (item.hasAudio ? ' · Audio' : '') +
        ' · ' + RSUI.formatDate(item.updatedAt);

      info.appendChild(title);
      info.appendChild(meta);
      identity.appendChild(emblem);
      identity.appendChild(info);

      const actions = document.createElement('div');
      actions.className = 'row-wrap';

      const openLink = document.createElement('a');
      openLink.className = 'btn btn-primary btn-sm';
      openLink.href = '/?scriptId=' + encodeURIComponent(item.id);
      openLink.textContent = 'Buka di Render';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-sm';
      editBtn.textContent = 'Edit / Nama';
      editBtn.addEventListener('click', () => openEditModal(item.id));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = 'Hapus';
      delBtn.addEventListener('click', () => deleteItem(item));

      actions.appendChild(openLink);
      actions.appendChild(editBtn);
      actions.appendChild(delBtn);

      row.appendChild(identity);
      row.appendChild(actions);
      listEl.appendChild(row);
    });
  }

  async function loadScripts() {
    try {
      const data = await RSApi.listScripts();
      allScripts = data.scripts || [];
      filterAndRender();
    } catch (err) {
      $('scripts-loading').classList.add('hidden');
      $('scripts-list').classList.add('hidden');
      const emptyEl = $('scripts-empty');
      emptyEl.classList.remove('hidden');
      const p = emptyEl.querySelector('p');
      if (p) p.textContent = 'Gagal memuat skrip: ' + err.message;
    }
  }

  async function openEditModal(scriptId) {
    try {
      const data = await RSApi.getScript(scriptId);
      const s = data && data.script;
      if (!s || !s.id) throw new Error('Data skrip tidak ditemukan.');
      editingId = s.id;
      $('edit-modal-title').textContent = 'Edit: ' + s.entry;
      $('edit-name').value = s.name;
      $('edit-code').value = s.code || '';
      $('edit-modal').classList.add('open');
    } catch (err) {
      RSUI.toast(err.message, 'error');
    }
  }

  function closeEditModal() {
    editingId = null;
    $('edit-modal').classList.remove('open');
  }

  async function saveEdit(openAfter) {
    if (!editingId) return;
    const id = editingId;
    const name = $('edit-name').value.trim();
    const code = $('edit-code').value;

    try {
      await RSApi.updateScript(id, { name, code });
      RSUI.toast('Perubahan skrip disimpan.', 'ok');
      closeEditModal();
      if (openAfter) {
        window.location.href = '/?scriptId=' + encodeURIComponent(id);
      } else {
        await loadScripts();
      }
    } catch (err) {
      RSUI.toast(err.message, 'error');
    }
  }

  async function deleteItem(item) {
    if (!window.confirm('Hapus skrip "' + item.name + '"?')) return;
    try {
      await RSApi.deleteScript(item.id);
      RSUI.toast('Skrip dihapus.', 'ok');
      await loadScripts();
    } catch (err) {
      RSUI.toast(err.message, 'error');
    }
  }

  async function boot() {
    const searchEl = $('scripts-search');
    if (searchEl) {
      searchEl.addEventListener('input', filterAndRender);
    }
    const filterBtns = document.querySelectorAll('[data-script-filter]');
    filterBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.getAttribute('data-script-filter') || 'all';
        filterBtns.forEach((b) => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        filterAndRender();
      });
    });

    $('scripts-refresh').addEventListener('click', loadScripts);
    $('edit-close').addEventListener('click', closeEditModal);
    $('edit-modal').addEventListener('click', (e) => {
      if (e.target === $('edit-modal')) closeEditModal();
    });
    $('edit-save').addEventListener('click', () => saveEdit(false));
    $('edit-open-render').addEventListener('click', () => saveEdit(true));

    const authed = await RSUI.ensureAuth();
    if (!authed) return;
    await loadScripts();
  }

  boot();
})();
