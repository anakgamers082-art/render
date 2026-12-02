// Logika halaman Skill.md (skill.html)
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let skillContent = '';

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  function buildCombinedPrompt() {
    const brief = ($('skill-brief-input').value || '').trim();
    const taskLine = brief
      ? ('Tugas video yang harus kamu buat:\n' + brief)
      : 'Tugas: Tanyakan konsep video atau tunggu instruksi video dariku, lalu buat kode Render Studio yang siap pakai sesuai skill di atas.';

    return [
      'Gunakan panduan skill berikut sebagai instruksi sistem untuk membuat skrip video Render Studio:',
      '',
      skillContent,
      '',
      '---',
      taskLine,
    ].join('\n');
  }

  function renderMarkdownPreview(md) {
    const container = $('skill-doc-view');
    container.innerHTML = '';

    const lines = String(md || '').split(/\r?\n/);
    let inFrontmatter = false;
    let inCode = false;
    let codeBuf = [];
    let listEl = null;

    function flushList() {
      if (listEl) {
        container.appendChild(listEl);
        listEl = null;
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (i === 0 && line.trim() === '---') {
        inFrontmatter = true;
        continue;
      }
      if (inFrontmatter) {
        if (line.trim() === '---') {
          inFrontmatter = false;
        }
        continue;
      }

      if (line.trim().startsWith('```')) {
        flushList();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          inCode = false;
          const pre = document.createElement('pre');
          pre.className = 'skill-doc-pre';
          pre.textContent = codeBuf.join('\n');
          container.appendChild(pre);
          codeBuf = [];
        }
        continue;
      }

      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        flushList();
        continue;
      }

      if (trimmed === '---') {
        flushList();
        const hr = document.createElement('hr');
        hr.className = 'skill-doc-hr';
        container.appendChild(hr);
        continue;
      }

      if (trimmed.startsWith('# ')) {
        flushList();
        const h1 = document.createElement('h3');
        h1.className = 'skill-doc-h1';
        h1.textContent = trimmed.slice(2).trim();
        container.appendChild(h1);
        continue;
      }

      if (trimmed.startsWith('## ')) {
        flushList();
        const h2 = document.createElement('h4');
        h2.className = 'skill-doc-h2';
        h2.textContent = trimmed.slice(3).trim();
        container.appendChild(h2);
        continue;
      }

      if (trimmed.startsWith('### ')) {
        flushList();
        const h3 = document.createElement('h5');
        h3.className = 'skill-doc-h3';
        h3.textContent = trimmed.slice(4).trim();
        container.appendChild(h3);
        continue;
      }

      if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
        if (!listEl) {
          listEl = document.createElement('ul');
          listEl.className = 'skill-doc-ul';
        }
        const li = document.createElement('li');
        li.textContent = trimmed.replace(/^([-*]|\d+\.)\s+/, '').replace(/\*\*/g, '');
        listEl.appendChild(li);
        continue;
      }

      flushList();
      const p = document.createElement('p');
      p.className = 'skill-doc-p';
      p.textContent = trimmed.replace(/\*\*/g, '');
      container.appendChild(p);
    }

    flushList();
  }

  function initViewTabs() {
    const btns = document.querySelectorAll('[data-skill-tab]');
    btns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-skill-tab');
        btns.forEach((b) => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        $('skill-doc-view').classList.toggle('hidden', mode !== 'doc');
        $('skill-raw-view').classList.toggle('hidden', mode !== 'raw');
      });
    });
  }

  async function handleSendToAi() {
    if (!skillContent) {
      RSUI.toast('Dokumen skill.md belum selesai dimuat.', 'warn');
      return;
    }

    const combined = buildCombinedPrompt();

    // Gunakan Web Share API (mendukung kirim file skill.md langsung di Android Chrome)
    if (typeof navigator.share === 'function') {
      try {
        if (typeof File === 'function') {
          const file = new File([skillContent], 'skill.md', { type: 'text/markdown' });
          const shareData = {
            title: 'Render Studio - Senior AI Video Editor Skill',
            text: ($('skill-brief-input').value || '').trim() || 'Skill AI Video Editor profesional untuk Render Studio.',
            files: [file],
          };
          if (!navigator.canShare || navigator.canShare({ files: [file] })) {
            await navigator.share(shareData);
            RSUI.toast('Berhasil dibagikan ke aplikasi pilihan.', 'ok');
            return;
          }
        }
        await navigator.share({
          title: 'Render Studio - Senior AI Video Editor Skill',
          text: combined,
        });
        RSUI.toast('Skill berhasil dikirim.', 'ok');
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    // Fallback: salin skill + prompt agar siap ditempel ke ChatGPT / Gemini / Claude
    const copied = await copyText(combined);
    if (copied) {
      RSUI.toast('Skill + permintaan disalin! Tempel langsung ke chat AI (Gemini / ChatGPT / Claude).', 'ok');
    } else {
      RSUI.toast('Gagal menyalin otomatis. Gunakan tombol Download skill.md.', 'warn');
    }
  }

  async function boot() {
    initViewTabs();

    $('btn-download-skill').href = RSApi.mediaUrl('/api/skill/download');
    $('btn-download-top').href = RSApi.mediaUrl('/api/skill/download');

    $('btn-copy-raw').addEventListener('click', async () => {
      if (!skillContent) return;
      const ok = await copyText(skillContent);
      RSUI.toast(ok ? 'Isi skill.md disalin ke clipboard.' : 'Gagal menyalin teks.', ok ? 'ok' : 'error');
    });

    $('btn-copy-prompt').addEventListener('click', async () => {
      if (!skillContent) return;
      const ok = await copyText(buildCombinedPrompt());
      RSUI.toast(ok ? 'Skill + permintaan disalin! Tinggal tempel ke AI.' : 'Gagal menyalin teks.', ok ? 'ok' : 'error');
    });

    $('btn-send-ai').addEventListener('click', handleSendToAi);

    const authed = await RSUI.ensureAuth();
    if (!authed) return;

    try {
      const data = await RSApi.getSkill();
      skillContent = data.content || '';
      $('skill-raw-view').textContent = skillContent;
      renderMarkdownPreview(skillContent);

      $('skill-meta-info').textContent =
        (data.filename || 'skill.md') +
        ' · ' + RSUI.formatBytes(data.sizeBytes || skillContent.length) +
        ' · ' + (data.lineCount || 0) + ' baris';

      $('skill-loading').classList.add('hidden');
      $('skill-doc-view').classList.remove('hidden');
    } catch (err) {
      $('skill-loading').textContent = 'Gagal memuat skill.md: ' + err.message;
    }
  }

  boot();
})();
