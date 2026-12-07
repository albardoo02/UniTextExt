import { buildZip, uint8ArrayToBase64 } from './zip.js';

const STATE_KEY = 'downloadState';

let isCancelled = false;
let isRunning = false;

async function setState(patch) {
  const current = await getState();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

async function getState() {
  const data = await chrome.storage.local.get(STATE_KEY);
  return (
    data[STATE_KEY] || {
      status: 'idle',
      currentPage: 0,
      downloadedCount: 0,
      totalPages: null,
      lastUrl: '',
      message: '',
      startedAt: 0
    }
  );
}

function sanitizeFilename(name) {
  return (
    String(name || 'book')
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 100) || 'book'
  );
}

function padPage(page, width = 4) {
  return String(page).padStart(width, '0');
}

function buildPageUrl(template, origin, contentId, page) {
  return template
    .replaceAll('{origin}', origin)
    .replaceAll('{id}', encodeURIComponent(contentId))
    .replaceAll('{rawId}', contentId)
    .replaceAll('{page}', String(page));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function ensureOffscreenDocument() {
  if (await chrome.offscreen.hasDocument()) {
    return;
  }
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['DOM_PARSER'],
    justification: 'Convert fetched SVG pages to PNG or JPEG using Canvas.'
  });
}

async function convertSvgViaOffscreen(svgText, imageFormat, scale) {
  await ensureOffscreenDocument();
  const res = await chrome.runtime.sendMessage({
    type: 'CONVERT_SVG',
    svgText,
    imageFormat,
    scale
  });
  if (!res || !res.ok) {
    throw new Error(res?.error || 'SVGから画像への変換に失敗しました');
  }
  return res;
}

// Executed inside the active tab's same-origin context so cookies/session are sent automatically.
async function fetchPageInTab(url) {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) {
      return { ok: false, status: res.status };
    }
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    const trimmed = text.trimStart();
    const looksLikeSvg =
      trimmed.startsWith('<svg') ||
      trimmed.startsWith('<?xml') ||
      trimmed.includes('<svg');

    if (!looksLikeSvg && contentType.toLowerCase().includes('text/html')) {
      return { ok: false, status: 404, reason: 'html_response' };
    }
    if (!trimmed) {
      return { ok: false, status: 404, reason: 'empty_response' };
    }
    return { ok: true, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
}

const pendingFilenames = new Map();
const activeBlobDownloads = new Map();

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId === chrome.runtime.id && pendingFilenames.has(item.url)) {
    const filename = pendingFilenames.get(item.url);
    pendingFilenames.delete(item.url);
    suggest({ filename, conflictAction: 'uniquify' });
  }
});

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if ((state === 'complete' || state === 'interrupted') && activeBlobDownloads.has(delta.id)) {
    const blobUrl = activeBlobDownloads.get(delta.id);
    activeBlobDownloads.delete(delta.id);
    pendingFilenames.delete(blobUrl);
    chrome.runtime.sendMessage({ type: 'REVOKE_BLOB_URL', blobUrl }).catch(() => {});
  }
});

async function downloadBase64(base64, mimeType, filename) {
  await ensureOffscreenDocument();
  const res = await chrome.runtime.sendMessage({
    type: 'CREATE_BLOB_URL',
    base64,
    mimeType
  });
  if (!res || !res.ok || !res.blobUrl) {
    throw new Error(res?.error || 'Blob URL の作成に失敗しました');
  }

  const blobUrl = res.blobUrl;
  pendingFilenames.set(blobUrl, filename);

  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url: blobUrl,
        filename,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          pendingFilenames.delete(blobUrl);
          chrome.runtime.sendMessage({ type: 'REVOKE_BLOB_URL', blobUrl }).catch(() => {});
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          activeBlobDownloads.set(downloadId, blobUrl);
          resolve(downloadId);
        }
      }
    );
  });
}

async function runDownloadJob(config) {
  if (isRunning) {
    return;
  }
  isRunning = true;
  isCancelled = false;

  const {
    tabId,
    origin,
    contentId,
    saveName,
    urlTemplate,
    mode,        // 'all' | 'range'
    startPage,
    endPage,
    format,      // 'zip' | 'individual'
    imageFormat = 'png', // 'png' | 'jpeg' | 'svg'
    scale = 2,
    delayMs = 100
  } = config;

  const safeName = sanitizeFilename(saveName || contentId);
  const ext = imageFormat === 'jpeg' ? 'jpg' : imageFormat;
  const start = Math.max(1, Number(startPage) || 1);
  const end = mode === 'range' ? Math.max(start, Number(endPage) || start) : Infinity;
  const totalPages = mode === 'range' ? end - start + 1 : null;

  await setState({
    status: 'running',
    currentPage: start,
    downloadedCount: 0,
    totalPages,
    lastUrl: '',
    message: `${start}ページ目から取得を開始します...`,
    startedAt: Date.now()
  });

  const collectedFiles = [];
  const encoder = new TextEncoder();
  let downloadedCount = 0;

  try {
    for (let page = start; page <= end; page++) {
      if (isCancelled) {
        await setState({
          status: 'cancelled',
          currentPage: page,
          downloadedCount,
          message: `中止しました（取得済み: ${downloadedCount}ページ）`
        });
        return;
      }

      const pageUrl = buildPageUrl(urlTemplate, origin, contentId, page);
      await setState({
        currentPage: page,
        lastUrl: pageUrl,
        message: totalPages
          ? `${page} / ${end} ページ目を処理中...`
          : `${page} ページ目を処理中...`
      });

      let execResult;
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          func: fetchPageInTab,
          args: [pageUrl]
        });
        execResult = results?.[0]?.result;
      } catch (err) {
        await setState({
          status: 'error',
          downloadedCount,
          message: `タブへのアクセスに失敗しました: ${err.message}`
        });
        return;
      }

      if (!execResult || !execResult.ok) {
        const status = execResult?.status ?? 0;

        // In 'all' mode, stopping on 404 after at least 1 page means we reached the end of the book.
        if (mode === 'all' && downloadedCount > 0 && (status === 404 || status === 410)) {
          break;
        }

        if (downloadedCount === 0) {
          const reason =
            status === 401 || status === 403
              ? `認証エラー (HTTP ${status})。ビューアにログインした状態で再試行してください。`
              : status > 0
                ? `${page}ページ目の取得に失敗しました (HTTP ${status})。URLパターンや Content ID を確認してください。`
                : `ネットワークエラー: ${execResult?.error || '取得できませんでした'}`;
          await setState({
            status: 'error',
            downloadedCount,
            message: reason
          });
          return;
        }

        await setState({
          status: 'error',
          downloadedCount,
          message: `${page}ページ目でエラーが発生しました (HTTP ${status})。取得済み: ${downloadedCount}ページ`
        });
        return;
      }

      const filename = `page_${padPage(page)}.${ext}`;

      if (imageFormat === 'svg') {
        const svgBytes = encoder.encode(execResult.text);
        if (format === 'zip') {
          collectedFiles.push({ name: filename, data: svgBytes });
        } else {
          const b64 = uint8ArrayToBase64(svgBytes);
          await downloadBase64(b64, 'image/svg+xml', `${safeName}/${filename}`);
        }
      } else {
        const converted = await convertSvgViaOffscreen(execResult.text, imageFormat, scale);
        if (format === 'zip') {
          collectedFiles.push({
            name: filename,
            data: base64ToUint8Array(converted.base64)
          });
        } else {
          await downloadBase64(
            converted.base64,
            converted.mimeType,
            `${safeName}/${filename}`
          );
        }
      }

      downloadedCount++;
      await setState({ downloadedCount });

      if (delayMs > 0 && page < end) {
        await sleep(delayMs);
      }
    }

    if (format === 'zip' && collectedFiles.length > 0) {
      await setState({ message: `ZIPファイルを作成中（${collectedFiles.length}ページ）...` });
      const zipBytes = await buildZip(collectedFiles);
      const zipBase64 = uint8ArrayToBase64(zipBytes);
      await downloadBase64(zipBase64, 'application/zip', `${safeName}.zip`);
    }

    await setState({
      status: 'completed',
      downloadedCount,
      message: `完了しました！ 合計 ${downloadedCount} ページをダウンロードしました。`
    });
  } catch (err) {
    await setState({
      status: 'error',
      downloadedCount,
      message: `予期しないエラー: ${err.message}`
    });
  } finally {
    isRunning = false;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'START_DOWNLOAD') {
    if (isRunning) {
      sendResponse({ ok: false, error: 'すでにダウンロードを実行中です。' });
      return true;
    }
    runDownloadJob(msg.config);
    sendResponse({ ok: true });
    return true;
  }

  if (msg?.type === 'CANCEL_DOWNLOAD') {
    isCancelled = true;
    sendResponse({ ok: true });
    return true;
  }

  if (msg?.type === 'GET_STATE') {
    getState().then((state) => sendResponse({ ok: true, state }));
    return true;
  }

  if (msg?.type === 'RESET_STATE') {
    setState({
      status: 'idle',
      currentPage: 0,
      downloadedCount: 0,
      totalPages: null,
      lastUrl: '',
      message: '',
      startedAt: 0
    }).then((state) => sendResponse({ ok: true, state }));
    return true;
  }

  return false;
});
