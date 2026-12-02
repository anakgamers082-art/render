// Logika halaman Galeri (gallery.html)
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let allItems = [];
  let selectedItem = null;

  function filterAndSort() {
    const query = ($('gallery-search').value || '').trim().toLowerCase();
    const sortBy = $('gallery-sort').value;

    let list = allItems.filter((item) => {
      if (!query) return true;
      return (item.title || '').toLowerCase().includes(query) ||
        (item.scriptName || '').toLowerCase().includes(query);
    });

    if (sortBy === 'oldest') {
      list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    } else if (sortBy === 'largest') {
      list.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
    } else {
      list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }

    renderGrid(list);
  }

  function renderGrid(items) {
    const loadingEl = $('gallery-loading');
    const emptyEl = $('gallery-empty');
    const gridEl = $('gallery-grid');

    loadingEl.classList.add('hidden');
    if (items.length === 0) {
      gridEl.classList.add('hidden');
      emptyEl.classList.remove('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    gridEl.classList.remove('hidden');
    gridEl.innerHTML = '';

    items.filter((item) => item && item.id).forEach((item, idx) => {
      const card = document.createElement('article');
      card.className = 'gallery-card';
      card.style.animationDelay = Math.min(idx * 35, 280) + 'ms';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'gallery-thumb';
      thumbWrap.addEventListener('click', () => openModal(item));

      if (item.hasThumb) {
        const img = document.createElement('img');
        img.src = RSApi.mediaUrl('/api/gallery/' + encodeURIComponent(item.id) + '/thumb');
        img.alt = item.title || 'Thumbnail video';
        img.loading = 'lazy';
        img.onerror = () => {
          img.remove();
          const fb = document.createElement('div');
          fb.className = 'preview-empty';
          fb.textContent = item.width + ' × ' + item.height;
          thumbWrap.appendChild(fb);
        };
        thumbWrap.appendChild(img);
      } else {
        const fb = document.createElement('div');
        fb.className = 'preview-empty';
        fb.textContent = item.width + ' × ' + item.height;
        thumbWrap.appendChild(fb);
      }

      const scrim = document.createElement('div');
      scrim.className = 'gallery-thumb-scrim';
      scrim.setAttribute('aria-hidden', 'true');
      thumbWrap.appendChild(scrim);

      const durBadge = document.createElement('span');
      durBadge.className = 'gallery-thumb-duration';
      durBadge.textContent = RSUI.formatClock(item.duration || 0);
      thumbWrap.appendChild(durBadge);

      const body = document.createElement('div');
      body.className = 'gallery-body';

      const title = document.createElement('h3');
      title.className = 'gallery-title';
      title.textContent = item.title || 'Video Render';

      const meta1 = document.createElement('div');
      meta1.className = 'meta-line tabular';
      meta1.textContent =
        item.width + '×' + item.height + ' · ' +
        item.fps + ' fps · ' +
        (item.hasAudio ? 'Dengan audio' : 'Tanpa audio');

      const meta2 = document.createElement('div');
      meta2.className = 'meta-line tabular';
      meta2.textContent = RSUI.formatBytes(item.sizeBytes) + ' · ' + RSUI.formatDate(item.createdAt);

      const actions = document.createElement('div');
      actions.className = 'row-wrap gallery-actions';

      const btnPlay = document.createElement('button');
      btnPlay.type = 'button';
      btnPlay.className = 'btn btn-primary btn-sm';
      btnPlay.textContent = 'Putar';
      btnPlay.addEventListener('click', () => openModal(item));

      const btnDl = document.createElement('a');
      btnDl.className = 'btn btn-sm';
      btnDl.href = RSApi.mediaUrl('/api/gallery/' + encodeURIComponent(item.id) + '/download');
      btnDl.textContent = 'Download';

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn btn-danger btn-sm';
      btnDel.textContent = 'Hapus';
      btnDel.addEventListener('click', () => deleteItem(item));

      actions.appendChild(btnPlay);
      actions.appendChild(btnDl);
      actions.appendChild(btnDel);

      body.appendChild(title);
      body.appendChild(meta1);
      body.appendChild(meta2);
      body.appendChild(actions);

      card.appendChild(thumbWrap);
      card.appendChild(body);
      gridEl.appendChild(card);
    });
  }

  function openModal(item) {
    selectedItem = item;
    $('modal-title').textContent = item.title || 'Detail Video';

    const video = $('modal-video');
    video.src = RSApi.mediaUrl('/api/gallery/' + encodeURIComponent(item.id) + '/video');

    $('modal-meta').textContent =
      item.width + '×' + item.height + ' · ' + item.fps + ' fps · ' +
      RSUI.formatDuration(item.duration) + ' · ' + RSUI.formatBytes(item.sizeBytes) +
      ' · Kualitas: ' + item.quality + ' (waktu render ' + item.renderTimeSec + ' dtk)';

    $('modal-audio-meta').textContent = item.hasAudio
      ? 'Audio: aktif (' + (item.audioSource || 'sumber') + ': ' + (item.audioLabel || '-') + ')'
      : 'Audio: tanpa trek suara';

    $('modal-download').href = RSApi.mediaUrl('/api/gallery/' + encodeURIComponent(item.id) + '/download');
    $('video-modal').classList.add('open');
  }

  function closeModal() {
    const video = $('modal-video');
    video.pause();
    video.removeAttribute('src');
    video.load();
    $('video-modal').classList.remove('open');
    selectedItem = null;
  }

  async function deleteItem(item) {
    if (!item) return;
    const confirmed = window.confirm('Hapus video "' + (item.title || item.id) + '" secara permanen?');
    if (!confirmed) return;

    try {
      await RSApi.deleteGalleryItem(item.id);
      if (selectedItem && selectedItem.id === item.id) closeModal();
      RSUI.toast('Video dihapus.', 'ok');
      await loadGallery();
    } catch (err) {
      RSUI.toast(err.message, 'error');
    }
  }

  async function rerenderItem(item) {
    if (!item) return;
    try {
      await RSApi.rerenderGalleryItem(item.id);
      closeModal();
      RSUI.toast('Render ulang dijadwalkan. Membuka halaman Render...', 'ok');
      setTimeout(() => {
        window.location.href = '/';
      }, 600);
    } catch (err) {
      RSUI.toast(err.message, 'error');
    }
  }

  async function loadGallery() {
    try {
      const data = await RSApi.listGallery();
      allItems = data.items || [];
      filterAndSort();
    } catch (err) {
      $('gallery-loading').classList.add('hidden');
      $('gallery-grid').classList.add('hidden');
      const emptyEl = $('gallery-empty');
      emptyEl.classList.remove('hidden');
      const p = emptyEl.querySelector('p');
      if (p) p.textContent = 'Gagal memuat galeri: ' + err.message;
    }
  }

  async function boot() {
    $('gallery-search').addEventListener('input', filterAndSort);
    $('gallery-sort').addEventListener('change', filterAndSort);
    $('modal-close').addEventListener('click', closeModal);
    $('video-modal').addEventListener('click', (e) => {
      if (e.target === $('video-modal')) closeModal();
    });
    $('modal-delete').addEventListener('click', () => deleteItem(selectedItem));
    $('modal-rerender').addEventListener('click', () => rerenderItem(selectedItem));

    const authed = await RSUI.ensureAuth();
    if (!authed) return;
    await loadGallery();
  }

  boot();
})();
