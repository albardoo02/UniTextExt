const DEFAULT_TEMPLATE = '{origin}/file/{id}/book/data/OEBPS/pages/{page}/page.svg';
const PREFS_KEY = 'userPrefs';
const STATE_KEY = 'downloadState';

let activeTabId = null;
let activeOrigin = '';

const el = {
  originBadge: document.getElementById('originBadge'),
  saveName: document.getElementById('saveName'),
  titleBadge: document.getElementById('titleBadge'),
  contentId: document.getElementById('contentId'),
  detectBadge: document.getElementById('detectBadge'),
  rangeInputs: document.getElementById('rangeInputs'),
  scaleField: document.getElementById('scaleField'),
  startPage: document.getElementById('startPage'),
  endPage: document.getElementById('endPage'),
  urlPreview: document.getElementById('urlPreview'),
  urlTemplate: document.getElementById('urlTemplate'),
  delayMs: document.getElementById('delayMs'),
  resetTemplateBtn: document.getElementById('resetTemplateBtn'),
  startBtn: document.getElementById('startBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  statusBox: document.getElementById('statusBox'),
  progressBar: document.getElementById('progressBar'),
  statusText: document.getElementById('statusText')
};

function getSelectedRadio(name) {
  return document.querySelector(`input[name="${name}"]:checked`)?.value || '';
}

function setSelectedRadio(name, value) {
  const input = document.querySelector(`input[name="${name}"][value="${value}"]`);
  if (input) input.checked = true;
}

function extractContentId(urlStr) {
  try {
    const url = new URL(urlStr);
    for (const [k, v] of url.searchParams.entries()) {
      if (k.toLowerCase() === 'contentid' && v.trim()) {
        return v.trim();
      }
    }
    const match = url.pathname.match(/\/file\/([^/]+)\//);
    if (match?.[1]) {
      return decodeURIComponent(match[1]);
    }
  } catch {
    // Ignore invalid URL
  }
  return '';
}

function updateScaleVisibility() {
  const imgFmt = getSelectedRadio('imageFormat');
  el.scaleField.classList.toggle('hidden', imgFmt === 'svg');
}

function updatePreview() {
  const template = el.urlTemplate.value.trim() || DEFAULT_TEMPLATE;
  const id = el.contentId.value.trim() || '{id}';
  const origin = activeOrigin || 'https://example.com';
  const page = getSelectedRadio('mode') === 'range' ? (el.startPage.value || '1') : '1';

  const preview = template
    .replaceAll('{origin}', origin)
    .replaceAll('{id}', encodeURIComponent(id))
    .replaceAll('{rawId}', id)
    .replaceAll('{page}', String(page));

  el.urlPreview.textContent = preview;
}

async function savePrefs() {
  await chrome.storage.local.set({
    [PREFS_KEY]: {
      urlTemplate: el.urlTemplate.value.trim() || DEFAULT_TEMPLATE,
      format: getSelectedRadio('format') || 'zip',
      imageFormat: getSelectedRadio('imageFormat') || 'png',
      scale: Number(getSelectedRadio('scale')) || 2,
      delayMs: Number(el.delayMs.value) || 100
    }
  });
}

function renderStatus(state) {
  if (!state || state.status === 'idle') {
    el.statusBox.classList.add('hidden');
    el.startBtn.disabled = !activeOrigin;
    el.cancelBtn.classList.add('hidden');
    return;
  }

  el.statusBox.classList.remove('hidden', 'completed', 'error');
  el.progressBar.classList.remove('indeterminate');

  if (state.status === 'running') {
    el.startBtn.disabled = true;
    el.cancelBtn.classList.remove('hidden');
    if (state.totalPages && state.totalPages > 0) {
      const pct = Math.min(100, Math.round((state.downloadedCount / state.totalPages) * 100));
      el.progressBar.style.width = `${pct}%`;
    } else {
      el.progressBar.style.width = '';
      el.progressBar.classList.add('indeterminate');
    }
  } else {
    el.startBtn.disabled = !activeOrigin;
    el.cancelBtn.classList.add('hidden');
    el.progressBar.style.width = state.status === 'completed' ? '100%' : '0%';
    if (state.status === 'completed') {
      el.statusBox.classList.add('completed');
    } else if (state.status === 'error') {
      el.statusBox.classList.add('error');
    }
  }

  el.statusText.textContent = state.message || '';
}

async function init() {
  const stored = await chrome.storage.local.get([PREFS_KEY, STATE_KEY]);
  const prefs = stored[PREFS_KEY] || {};
  el.urlTemplate.value = prefs.urlTemplate || DEFAULT_TEMPLATE;
  el.delayMs.value = prefs.delayMs ?? 100;
  if (prefs.format) setSelectedRadio('format', prefs.format);
  if (prefs.imageFormat) setSelectedRadio('imageFormat', prefs.imageFormat);
  if (prefs.scale) setSelectedRadio('scale', String(prefs.scale));
  updateScaleVisibility();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && /^https?:\/\//i.test(tab.url)) {
    activeTabId = tab.id;
    const parsed = new URL(tab.url);
    activeOrigin = parsed.origin;
    el.originBadge.textContent = `対象サイト: ${activeOrigin}`;

    const detectedId = extractContentId(tab.url);
    if (detectedId) {
      el.contentId.value = detectedId;
      el.detectBadge.textContent = 'URLから自動検出';
      el.detectBadge.className = 'detect-badge ok';
    } else {
      el.detectBadge.textContent = '未検出 (手動入力)';
      el.detectBadge.className = 'detect-badge warn';
    }

    const pageTitle = (tab.title || '').trim();
    if (pageTitle) {
      el.saveName.value = pageTitle;
      el.titleBadge.textContent = 'ページタイトル';
      el.titleBadge.className = 'detect-badge ok';
    } else if (detectedId) {
      el.saveName.value = detectedId;
      el.titleBadge.textContent = 'IDを使用';
      el.titleBadge.className = 'detect-badge warn';
    }
  } else {
    activeOrigin = '';
    el.originBadge.textContent = '対象外のページです (http/https のタブで開いてください)';
    el.detectBadge.textContent = '未検出';
    el.detectBadge.className = 'detect-badge warn';
    el.startBtn.disabled = true;
  }

  updatePreview();
  renderStatus(stored[STATE_KEY]);

  document.querySelectorAll('input[name="mode"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const isRange = getSelectedRadio('mode') === 'range';
      el.rangeInputs.classList.toggle('hidden', !isRange);
      updatePreview();
    });
  });

  document.querySelectorAll('input[name="imageFormat"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      updateScaleVisibility();
      savePrefs();
    });
  });

  document.querySelectorAll('input[name="scale"]').forEach((radio) => {
    radio.addEventListener('change', savePrefs);
  });

  document.querySelectorAll('input[name="format"]').forEach((radio) => {
    radio.addEventListener('change', savePrefs);
  });

  el.contentId.addEventListener('input', updatePreview);
  el.startPage.addEventListener('input', updatePreview);
  el.urlTemplate.addEventListener('input', () => {
    updatePreview();
    savePrefs();
  });
  el.delayMs.addEventListener('change', savePrefs);

  el.resetTemplateBtn.addEventListener('click', () => {
    el.urlTemplate.value = DEFAULT_TEMPLATE;
    el.delayMs.value = 100;
    updatePreview();
    savePrefs();
  });

  el.startBtn.addEventListener('click', async () => {
    if (!activeTabId || !activeOrigin) return;

    const contentId = el.contentId.value.trim();
    if (!contentId) {
      el.contentId.focus();
      renderStatus({
        status: 'error',
        message: 'Content ID を入力してください。'
      });
      return;
    }

    const saveName = el.saveName.value.trim() || contentId;
    const mode = getSelectedRadio('mode');
    const startPage = Math.max(1, parseInt(el.startPage.value, 10) || 1);
    const endPage = Math.max(startPage, parseInt(el.endPage.value, 10) || startPage);
    const format = getSelectedRadio('format') || 'zip';
    const imageFormat = getSelectedRadio('imageFormat') || 'png';
    const scale = Number(getSelectedRadio('scale')) || 2;
    const urlTemplate = el.urlTemplate.value.trim() || DEFAULT_TEMPLATE;
    const delayMs = Math.max(0, parseInt(el.delayMs.value, 10) || 0);

    await savePrefs();

    chrome.runtime.sendMessage({
      type: 'START_DOWNLOAD',
      config: {
        tabId: activeTabId,
        origin: activeOrigin,
        contentId,
        saveName,
        urlTemplate,
        mode,
        startPage,
        endPage,
        format,
        imageFormat,
        scale,
        delayMs
      }
    });
  });

  el.cancelBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'CANCEL_DOWNLOAD' });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STATE_KEY]) {
      renderStatus(changes[STATE_KEY].newValue);
    }
  });
}

document.addEventListener('DOMContentLoaded', init);
