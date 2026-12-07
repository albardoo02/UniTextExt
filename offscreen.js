function parseLength(attrValue) {
  if (!attrValue) return null;
  const trimmed = attrValue.trim();
  if (trimmed.endsWith('%')) return null;
  const num = parseFloat(trimmed);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function prepareSvg(svgText) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.documentElement;

  if (!svgEl || svgEl.nodeName.toLowerCase() !== 'svg') {
    return { svgText, width: null, height: null };
  }

  let vbWidth = null;
  let vbHeight = null;
  const viewBox = svgEl.getAttribute('viewBox');
  if (viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      vbWidth = parts[2];
      vbHeight = parts[3];
    }
  }

  let width = parseLength(svgEl.getAttribute('width')) ?? vbWidth;
  let height = parseLength(svgEl.getAttribute('height')) ?? vbHeight;

  // Ensure explicit pixel dimensions on the root <svg> so Chromium renders at full resolution.
  if (width && height) {
    svgEl.setAttribute('width', String(width));
    svgEl.setAttribute('height', String(height));
    const serialized = new XMLSerializer().serializeToString(doc);
    return { svgText: serialized, width, height };
  }

  return { svgText, width: null, height: null };
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const chunks = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(''));
}

async function convertSvg({ svgText, imageFormat, scale = 2, jpegQuality = 0.92 }) {
  const { svgText: preparedSvg, width: parsedW, height: parsedH } = prepareSvg(svgText);
  const blob = new Blob([preparedSvg], { type: 'image/svg+xml;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);

  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('SVG画像のデコードに失敗しました'));
      image.src = objectUrl;
    });

    const baseW = parsedW || img.naturalWidth || 1000;
    const baseH = parsedH || img.naturalHeight || 1400;

    const maxSide = 8192;
    const clampedScale = Math.min(
      Number(scale) || 1,
      maxSide / baseW,
      maxSide / baseH
    );
    const targetW = Math.max(1, Math.round(baseW * clampedScale));
    const targetH = Math.max(1, Math.round(baseH * clampedScale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');

    if (imageFormat === 'jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
    }

    ctx.drawImage(img, 0, 0, targetW, targetH);

    const mimeType = imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
    const outBlob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Canvasからの画像出力に失敗しました'))),
        mimeType,
        imageFormat === 'jpeg' ? jpegQuality : undefined
      );
    });

    const buffer = await outBlob.arrayBuffer();
    return { ok: true, base64: arrayBufferToBase64(buffer), mimeType };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'CONVERT_SVG') {
    convertSvg(msg)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type === 'CREATE_BLOB_URL') {
    try {
      const bytes = base64ToUint8Array(msg.base64);
      const blob = new Blob([bytes], { type: msg.mimeType || 'application/octet-stream' });
      const blobUrl = URL.createObjectURL(blob);
      sendResponse({ ok: true, blobUrl });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
    return true;
  }

  if (msg?.type === 'REVOKE_BLOB_URL') {
    if (msg.blobUrl) {
      URL.revokeObjectURL(msg.blobUrl);
    }
    sendResponse({ ok: true });
    return true;
  }

  return false;
});
