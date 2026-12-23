(() => {
  'use strict';

  const MAX_IMAGES = 20;
  const MAX_SIDE_LOCAL = 2400;
  const MAX_SIDE_CLOUD = 2000;
  const CLOUD_MAX_BYTES = 900 * 1024;

  const $ = (selector, root = document) => root.querySelector(selector);

  const el = {
    dropzone: $('#dropzone'),
    fileInput: $('#fileInput'),
    resultList: $('#resultList'),
    resultsEmpty: $('#resultsEmpty'),
    resultsActions: $('#resultsActions'),
    resultsCount: $('#resultsCount'),
    convertBtn: $('#convertBtn'),
    notice: $('#notice'),
    progressWrap: $('#progressWrap'),
    progressLabel: $('#progressLabel'),
    progressPct: $('#progressPct'),
    progressBar: $('#progressBar'),
    progressFill: $('#progressFill'),
    langSelect: $('#langSelect'),
    mixedEnglish: $('#mixedEnglish'),
    cleanupToggle: $('#cleanupToggle'),
    cloudNote: $('#cloudNote'),
    cloudLimitTag: $('#cloudLimitTag'),
    engineHint: $('#engineHint'),
    toolPrivacy: $('#toolPrivacy'),
    copyAll: $('#copyAll'),
    downloadAll: $('#downloadAll'),
    clearAll: $('#clearAll'),
  };

  const state = {
    items: [],
    busy: false,
    engine: 'local',
    cloudReady: true,
    dailyLimit: 10,
    pasteCount: 0,
  };

  let workerState = null;
  let noticeTimer = null;
  let progressCtx = null;

  const WEIGHTS = {
    'loading tesseract core': [0, 0.08],
    'initializing tesseract': [0.08, 0.12],
    'loading language traineddata': [0.12, 0.35],
    'initializing api': [0.35, 0.45],
    'recognizing text': [0.45, 1],
  };

  const HINTS = {
    local:
      'Local OCR: your images stay on your device. If a result looks wrong, you can send that one image to Cloud AI.',
    cloud:
      'Cloud AI OCR: the image is sent through our server to OCR.space, which reads it and sends the text back. We do not save it.',
  };

  /* ---------- Small helpers ---------- */

  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  function isImageFile(file) {
    if (!file) return false;
    if (file.type && file.type.startsWith('image/')) return true;
    return /\.(jpe?g|png|webp|bmp|gif|heic|heif)$/i.test(file.name || '');
  }

  function normalizeText(text) {
    return String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function engineLabel(engine) {
    return engine === 'cloud' ? 'Cloud AI OCR' : 'Local OCR';
  }

  function notify(message, kind = 'info', sticky = false) {
    window.clearTimeout(noticeTimer);
    el.notice.textContent = message;
    el.notice.dataset.kind = kind;
    el.notice.hidden = false;
    if (!sticky) {
      noticeTimer = window.setTimeout(() => {
        el.notice.hidden = true;
      }, 8000);
    }
  }

  function clearNotice() {
    window.clearTimeout(noticeTimer);
    el.notice.hidden = true;
    el.notice.textContent = '';
  }

  /* ---------- Progress ---------- */

  function showProgress(label, pct) {
    const value = Math.max(0, Math.min(100, Math.round(pct)));
    el.progressWrap.hidden = false;
    el.progressLabel.textContent = label;
    el.progressPct.textContent = `${value}%`;
    el.progressFill.style.width = `${value}%`;
    el.progressBar.setAttribute('aria-valuenow', String(value));
  }

  function hideProgress() {
    el.progressWrap.hidden = true;
    el.progressFill.style.width = '0%';
  }

  function updateOverallProgress() {
    if (!progressCtx) return;
    const { label, base, total, item } = progressCtx;
    const pct = ((base + Math.min(1, Math.max(0, item.progress || 0))) / total) * 100;
    showProgress(label, pct);
    const card = el.resultList.querySelector(`.result-card[data-id="${item.id}"] .mini-progress span`);
    if (card) card.style.width = `${Math.round((item.progress || 0) * 100)}%`;
  }

  /* ---------- Adding and removing images ---------- */

  function addFiles(fileList) {
    const files = Array.from(fileList || []).filter(isImageFile);
    if (!files.length) {
      notify('That file is not an image. Choose a JPG, PNG, WEBP, HEIC, BMP or GIF file.', 'error');
      return;
    }

    const slots = MAX_IMAGES - state.items.length;
    if (slots <= 0) {
      notify(`You can add up to ${MAX_IMAGES} images at once. Remove some first.`, 'error');
      return;
    }

    const take = files.slice(0, slots);
    take.forEach((file, index) => {
      state.items.push({
        id: uid(),
        file,
        name: file.name || `image-${state.items.length + index + 1}.png`,
        size: file.size || 0,
        url: URL.createObjectURL(file),
        rotate: 0,
        status: 'queued',
        progress: 0,
        text: '',
        error: '',
        engineUsed: null,
        confidence: null,
      });
    });

    if (files.length > slots) {
      notify(`${files.length - slots} image(s) were skipped. The limit is ${MAX_IMAGES} at once.`, 'info');
    }

    render();
  }

  function removeItem(item) {
    const index = state.items.indexOf(item);
    if (index === -1) return;
    URL.revokeObjectURL(item.url);
    state.items.splice(index, 1);
    render();
  }

  function clearAll() {
    if (state.busy) return;
    state.items.forEach((item) => URL.revokeObjectURL(item.url));
    state.items = [];
    clearNotice();
    hideProgress();
    render();
  }

  /* ---------- Rendering ---------- */

  function setBusy(busy) {
    state.busy = busy;
    document.body.classList.toggle('is-busy', busy);
    render();
  }

  function syncEngineUI() {
    const cloud = state.engine === 'cloud';
    el.engineHint.textContent = cloud ? HINTS.cloud : HINTS.local;
    el.toolPrivacy.classList.toggle('is-cloud', cloud);
    const label = $('#toolPrivacyText');
    if (label) label.textContent = cloud ? 'Online: image is sent to OCR.space' : 'Private: images stay on your device';
  }

  function statusText(item) {
    if (item.status === 'working') return 'Reading…';
    if (item.status === 'queued') return 'Waiting';
    if (item.status === 'done') {
      const conf = item.confidence != null ? ` · ${item.confidence}%` : '';
      return `Done · ${engineLabel(item.engineUsed)}${conf}`;
    }
    return 'Not read';
  }

  function cardHTML(item) {
    const done = item.status === 'done';
    const working = item.status === 'working';
    const failed = item.status === 'error';
    const name = esc(item.name);
    const status = esc(statusText(item));

    let body = '';
    if (working) {
      body = `<div class="mini-progress"><span style="width:${Math.round((item.progress || 0) * 100)}%"></span></div>`;
    } else if (failed) {
      body = `<p class="result-error">${esc(item.error)}</p>
        <div class="result-actions">
          <button type="button" class="btn btn-small btn-ink" data-action="retry">Try again</button>
        </div>`;
    } else if (done) {
      body = `<textarea class="result-text" data-text spellcheck="false" aria-label="Text from ${name}" placeholder="No text was found in this image.">${esc(item.text)}</textarea>
        <div class="result-actions">
          <button type="button" class="btn btn-small btn-ink" data-action="copy">Copy text</button>
          <button type="button" class="btn btn-small" data-action="download">Download .txt</button>
          ${
            item.engineUsed === 'local'
              ? '<button type="button" class="btn btn-small btn-ghost" data-action="cloud">Read with Cloud AI</button>'
              : ''
          }
        </div>`;
    } else {
      body = `<p class="result-wait">Ready when you press <strong>Convert to text</strong>.</p>`;
    }

    return `<article class="result-card is-${item.status}" data-id="${item.id}">
      <div class="result-head">
        <div class="thumb-wrap"><img class="thumb" src="${item.url}" alt="" /></div>
        <div class="result-meta">
          <div class="result-name" title="${name}">${name}</div>
          <div class="result-status">${status}</div>
        </div>
        <div class="result-tools">
          <button type="button" class="icon-btn" data-action="rotate" title="Rotate 90° and read again" aria-label="Rotate ${name} 90 degrees">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/></svg>
          </button>
          <button type="button" class="icon-btn" data-action="remove" title="Remove image" aria-label="Remove ${name}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>
          </button>
        </div>
      </div>
      ${body}
    </article>`;
  }

  function render() {
    const total = state.items.length;
    const done = state.items.filter((item) => item.status === 'done').length;
    const toRead = state.items.filter((item) => item.status === 'queued' || item.status === 'error').length;

    if (!total) {
      el.resultsCount.textContent = 'No images yet';
    } else {
      const parts = [`${total} image${total === 1 ? '' : 's'}`, `${done} done`];
      if (toRead) parts.push(`${toRead} to read`);
      el.resultsCount.textContent = parts.join(' · ');
    }

    el.resultsEmpty.hidden = total > 0;
    el.resultsActions.hidden = done === 0;
    el.resultList.innerHTML = state.items.map(cardHTML).join('');
    el.convertBtn.disabled = state.busy;
    el.convertBtn.textContent = state.busy
      ? `Reading with ${state.engine === 'cloud' ? 'Cloud AI' : 'Local OCR'}…`
      : 'Convert to text';
  }

  /* ---------- Decoding and cleaning images ---------- */

  function loadHtmlImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('decode failed'));
      img.src = url;
    });
  }

  async function decodeImage(file) {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close && bitmap.close() };
    } catch (err) {
      // some browsers (e.g. Safari) can open HEIC only through an <img> tag
    }

    const url = URL.createObjectURL(file);
    try {
      const img = await loadHtmlImage(url);
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (!width || !height) throw new Error('empty image');
      return { source: img, width, height, close: () => {} };
    } catch (err) {
      throw new Error(
        'This browser cannot open this image. It may be a HEIC photo or a damaged file. Convert it to JPG or PNG and try again.'
      );
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function boxBlur(src, w, h, radius) {
    const sw = w + 1;
    const integral = new Float64Array(sw * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      const rowOffset = (y + 1) * sw;
      const prevOffset = y * sw;
      const srcOffset = y * w;
      for (let x = 0; x < w; x++) {
        rowSum += src[srcOffset + x];
        integral[rowOffset + x + 1] = integral[prevOffset + x + 1] + rowSum;
      }
    }

    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h, y + radius + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - radius);
        const x1 = Math.min(w, x + radius + 1);
        const sum =
          integral[y1 * sw + x1] - integral[y0 * sw + x1] - integral[y1 * sw + x0] + integral[y0 * sw + x0];
        out[y * w + x] = sum / ((x1 - x0) * (y1 - y0));
      }
    }
    return out;
  }

  function percentileFromHist(hist, total, ratio) {
    const target = total * ratio;
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return 255;
  }

  function otsuThreshold(gray) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
    const total = gray.length;
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];

    let sumB = 0;
    let wB = 0;
    let best = -1;
    let threshold = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) {
        best = between;
        threshold = t;
      }
    }
    return threshold;
  }

  // Estimate the tilt of the text in degrees. Positive = rotate clockwise to fix it.
  function estimateSkew(u8, w, h) {
    const maxSide = 900;
    const s = Math.min(1, maxSide / Math.max(w, h));
    const sw = Math.max(8, Math.round(w * s));
    const sh = Math.max(8, Math.round(h * s));

    const small = new Uint8Array(sw * sh);
    for (let y = 0; y < sh; y++) {
      const sy = Math.min(h - 1, Math.floor(y / s));
      for (let x = 0; x < sw; x++) {
        const sx = Math.min(w - 1, Math.floor(x / s));
        small[y * sw + x] = u8[sy * w + sx];
      }
    }

    const threshold = otsuThreshold(small);
    const xs = [];
    const ys = [];
    for (let i = 0; i < small.length; i++) {
      if (small[i] < threshold) {
        xs.push(i % sw);
        ys.push((i / sw) | 0);
      }
    }

    const count = xs.length;
    const ratio = count / small.length;
    if (count < 160 || ratio > 0.6) return 0;

    // Subsample very dark images to keep the scan fast.
    let step = 1;
    if (count > 70000) step = Math.ceil(count / 70000);

    const cx = sw / 2;
    const cy = sh / 2;
    const rows = new Int32Array(sh * 2 + 4);
    const offset = sh + 1;

    const score = (deg) => {
      rows.fill(0);
      const rad = (deg * Math.PI) / 180;
      const sin = Math.sin(rad);
      const cos = Math.cos(rad);
      for (let k = 0; k < count; k += step) {
        const dx = xs[k] - cx;
        const dy = ys[k] - cy;
        const r = Math.round(dx * sin + dy * cos + cy) + offset;
        if (r >= 0 && r < rows.length) rows[r]++;
      }
      let sum = 0;
      for (let r = 0; r < rows.length; r++) sum += rows[r] * rows[r];
      return sum;
    };

    const baseScore = score(0);
    let bestDeg = 0;
    let bestScore = baseScore;
    for (let deg = -12; deg <= 12; deg += 1) {
      const sc = score(deg);
      if (sc > bestScore) {
        bestScore = sc;
        bestDeg = deg;
      }
    }

    if (bestScore < baseScore * 1.06) return 0;

    let fine = bestDeg;
    let fineScore = bestScore;
    for (let d = -0.75; d <= 0.7501; d += 0.25) {
      const deg = bestDeg + d;
      const sc = score(deg);
      if (sc > fineScore) {
        fineScore = sc;
        fine = deg;
      }
    }
    return fine;
  }

  function rotateCanvas(canvas, degrees) {
    const rad = (degrees * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const w = canvas.width;
    const h = canvas.height;
    const out = document.createElement('canvas');
    out.width = Math.ceil(Math.abs(w * cos) + Math.abs(h * sin));
    out.height = Math.ceil(Math.abs(w * sin) + Math.abs(h * cos));
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate(rad);
    ctx.drawImage(canvas, -w / 2, -h / 2);
    return out;
  }

  // Remove shadows, stretch contrast, straighten the page.
  function cleanCanvas(canvas) {
    const w = canvas.width;
    const h = canvas.height;
    const n = w * h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, w, h);
    const data = img.data;

    const gray = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }

    const radius = Math.max(12, Math.round(Math.max(w, h) / 45));
    const bg = boxBlur(gray, w, h, radius);

    const norm = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      norm[i] = Math.min(255, (gray[i] / Math.max(bg[i], 8)) * 255);
    }

    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[Math.min(255, norm[i] | 0)]++;
    const lo = percentileFromHist(hist, n, 0.015);
    const hi = percentileFromHist(hist, n, 0.985);
    const span = hi - lo;

    const out = new Uint8ClampedArray(n);
    for (let i = 0; i < n; i++) {
      out[i] = span < 8 ? norm[i] : ((norm[i] - lo) / span) * 255;
    }

    const grayCanvas = document.createElement('canvas');
    grayCanvas.width = w;
    grayCanvas.height = h;
    const gctx = grayCanvas.getContext('2d');
    const outImage = gctx.createImageData(w, h);
    const od = outImage.data;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const v = out[i];
      od[p] = v;
      od[p + 1] = v;
      od[p + 2] = v;
      od[p + 3] = 255;
    }
    gctx.putImageData(outImage, 0, 0);

    const angle = estimateSkew(out, w, h);
    if (Math.abs(angle) < 0.35) return grayCanvas;
    return rotateCanvas(grayCanvas, angle);
  }

  async function prepareImage(file, { rotate, cleanup, cloud }) {
    const decoded = await decodeImage(file);
    const { source, width, height } = decoded;

    const maxSide = cloud ? MAX_SIDE_CLOUD : MAX_SIDE_LOCAL;
    const longSide = Math.max(width, height);
    let scale = 1;
    if (longSide > maxSide) scale = maxSide / longSide;
    if (cleanup && longSide < 1000) scale = Math.max(scale, Math.min(3, 1000 / longSide));

    const rot = ((rotate % 360) + 360) % 360;
    const swap = rot === 90 || rot === 270;
    const cw = Math.max(1, Math.round((swap ? height : width) * scale));
    const ch = Math.max(1, Math.round((swap ? width : height) * scale));

    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(cw / 2, ch / 2);
    ctx.rotate((rot * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.drawImage(source, -width / 2, -height / 2, width, height);
    decoded.close();

    if (!cleanup) return canvas;
    return cleanCanvas(canvas);
  }

  /* ---------- Local OCR (Tesseract in the browser) ---------- */

  function localLangString() {
    const base = el.langSelect.value || 'eng';
    if (el.mixedEnglish.checked && base !== 'eng') return `${base}+eng`;
    return base;
  }

  function createWorkerFor(lang, onLog) {
    if (typeof window.Tesseract === 'undefined') {
      return Promise.reject(
        new Error('The local OCR engine did not load. Check your internet connection and reload the page.')
      );
    }

    const entry = { lang, onLog, promise: null };
    // Tesseract fetches its worker, core and language files from the jsDelivr CDN.
    entry.promise = window.Tesseract.createWorker(lang, 1, {
      logger: (msg) => {
        if (workerState === entry && entry.onLog) entry.onLog(msg);
      },
    }).catch((err) => {
      if (workerState === entry) workerState = null;
      const text = String((err && err.message) || err || '');
      if (/fetch|network|failed|traineddata|language/i.test(text)) {
        throw new Error('Local OCR could not download its language file. Check your internet connection and try again.');
      }
      throw new Error(text || 'The local OCR engine could not start.');
    });

    workerState = entry;
    return entry.promise;
  }

  function getWorker(lang, onLog) {
    if (workerState) {
      workerState.onLog = onLog;
      if (workerState.lang === lang) return workerState.promise;
      const previous = workerState;
      workerState = null;
      return previous.promise
        .then((worker) => worker.terminate())
        .catch(() => {})
        .then(() => createWorkerFor(lang, onLog));
    }
    return createWorkerFor(lang, onLog);
  }

  function onWorkerLog(item, msg) {
    if (!msg) return;
    const range = WEIGHTS[msg.status];
    const progress = typeof msg.progress === 'number' && Number.isFinite(msg.progress) ? msg.progress : 0;
    if (range) {
      item.progress = range[0] + (range[1] - range[0]) * Math.min(1, Math.max(0, progress));
      updateOverallProgress();
    }
  }

  /* ---------- Cloud AI OCR (through our server) ---------- */

  function canvasToCloudJpeg(canvas) {
    let current = canvas;
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const quality of [0.9, 0.82, 0.74, 0.66, 0.58]) {
        const url = current.toDataURL('image/jpeg', quality);
        if (url.length * 0.75 <= CLOUD_MAX_BYTES) return url;
      }
      const nw = Math.max(400, Math.round(current.width * 0.75));
      const nh = Math.max(300, Math.round(current.height * 0.75));
      const smaller = document.createElement('canvas');
      smaller.width = nw;
      smaller.height = nh;
      const ctx = smaller.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, nw, nh);
      ctx.drawImage(current, 0, 0, nw, nh);
      current = smaller;
    }
    throw new Error('This image is too large for Cloud AI. Try Local OCR instead.');
  }

  async function cloudRead(image, language) {
    let response;
    try {
      response = await fetch('/api/ocr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image, language }),
      });
    } catch (err) {
      throw new Error('Cloud AI could not be reached. Check your internet connection and try again.');
    }

    let data = null;
    try {
      data = await response.json();
    } catch (err) {
      // not JSON
    }

    if (!response.ok || !data || typeof data.text !== 'string') {
      throw new Error(
        (data && data.error) || 'Cloud AI could not read this image right now. Try again, or use Local OCR.'
      );
    }
    return data;
  }

  /* ---------- Reading one image ---------- */

  async function readItem(item, engine) {
    item.status = 'working';
    item.error = '';
    item.progress = 0;
    item.confidence = null;
    item.engineUsed = engine;
    render();

    try {
      if (engine === 'cloud' && !state.cloudReady) {
        throw new Error(
          'Cloud AI OCR is not set up yet. Add a free OCR.space API key on the server (OCR_SPACE_API_KEY), or use Local OCR.'
        );
      }

      const prepared = await prepareImage(item.file, {
        rotate: item.rotate,
        cleanup: el.cleanupToggle.checked,
        cloud: engine === 'cloud',
      });

      let text = '';
      if (engine === 'local') {
        const worker = await getWorker(localLangString(), (msg) => onWorkerLog(item, msg));
        const result = await worker.recognize(prepared);
        const data = (result && result.data) || {};
        text = normalizeText(data.text);
        item.confidence = typeof data.confidence === 'number' ? Math.round(data.confidence) : null;
      } else {
        const image = canvasToCloudJpeg(prepared);
        const data = await cloudRead(image, el.langSelect.value || 'eng');
        text = normalizeText(data.text);
      }

      item.text = text;
      item.progress = 1;
      item.status = 'done';
    } catch (err) {
      item.status = 'error';
      item.error = (err && err.message) || 'Something went wrong while reading this image.';
      console.error('[ocr]', err);
    }

    if (progressCtx) progressCtx.item = item;
    updateOverallProgress();
    render();
  }

  async function convertAll() {
    if (state.busy) return;

    if (!state.items.length) {
      notify('Add an image first. Drop a file, choose images, or paste a screenshot.', 'info');
      return;
    }

    const targets = state.items.filter((item) => item.status === 'queued' || item.status === 'error');
    if (!targets.length) {
      notify('All images are done. Add more images, or clear the list to start again.', 'info');
      return;
    }

    clearNotice();
    const engine = state.engine;
    state.busy = true;
    render();

    try {
      for (let index = 0; index < targets.length; index++) {
        const item = targets[index];
        const label = `Reading image ${index + 1} of ${targets.length} · ${engineLabel(engine)}`;
        progressCtx = { label, base: index, total: targets.length, item };
        showProgress(label, (index / targets.length) * 100);
        await readItem(item, engine);
      }
    } finally {
      progressCtx = null;
      state.busy = false;
      hideProgress();
      render();
    }

    const failed = targets.filter((item) => item.status === 'error').length;
    if (failed) {
      notify(
        `${failed} of ${targets.length} image${targets.length === 1 ? '' : 's'} could not be read. Check the message on the card and try again.`,
        'error',
        true
      );
    }
  }

  async function singleRead(item, engine) {
    if (state.busy) {
      notify('Please wait until the current read finishes.', 'info');
      return;
    }

    clearNotice();
    state.busy = true;
    render();

    const label = `${engine === 'cloud' ? 'Cloud AI OCR' : 'Local OCR'} · ${item.name}`;
    progressCtx = { label, base: 0, total: 1, item };
    showProgress(label, 0);

    try {
      await readItem(item, engine);
    } finally {
      progressCtx = null;
      state.busy = false;
      hideProgress();
      render();
    }
  }

  /* ---------- Copy and download ---------- */

  function legacyCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } finally {
      area.remove();
    }
    if (!ok) throw new Error('copy failed');
  }

  async function copyText(text) {
    if (!text) {
      notify('There is no text to copy yet.', 'info');
      return;
    }
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        legacyCopy(text);
      }
      notify('Copied to clipboard.', 'ok');
    } catch (err) {
      try {
        legacyCopy(text);
        notify('Copied to clipboard.', 'ok');
      } catch (err2) {
        notify('Could not copy. Select the text and copy it by hand.', 'error');
      }
    }
  }

  function downloadText(filename, text) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const txtName = (name) => String(name || 'image').replace(/\.[^.]+$/, '') + '.txt';

  /* ---------- Events ---------- */

  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      el.fileInput.click();
    }
  });
  el.fileInput.addEventListener('change', () => {
    addFiles(el.fileInput.files);
    el.fileInput.value = '';
  });

  let dragDepth = 0;
  const setDrag = (on) => el.dropzone.classList.toggle('is-drag', on);

  window.addEventListener('dragenter', (event) => {
    if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return;
    dragDepth++;
    setDrag(true);
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) setDrag(false);
  });
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    setDrag(false);
    if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
      addFiles(event.dataTransfer.files);
    }
  });

  document.addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard || !clipboard.items) return;
    const files = [];
    for (const entry of clipboard.items) {
      if (entry.kind === 'file' && entry.type && entry.type.startsWith('image/')) {
        const file = entry.getAsFile();
        if (file) {
          state.pasteCount++;
          const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
          files.push(new File([file], `pasted-image-${state.pasteCount}.${ext}`, { type: file.type }));
        }
      }
    }
    if (files.length) {
      event.preventDefault();
      addFiles(files);
      const tool = $('#tool');
      if (tool) tool.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  document.querySelectorAll('input[name="engine"]').forEach((input) => {
    input.addEventListener('change', () => {
      if (!input.checked) return;
      state.engine = input.value;
      syncEngineUI();
      render();
    });
  });

  el.convertBtn.addEventListener('click', convertAll);

  el.resultList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const card = button.closest('.result-card');
    if (!card) return;
    const item = state.items.find((entry) => entry.id === card.dataset.id);
    if (!item) return;

    const action = button.dataset.action;
    if (action === 'copy') copyText(item.text);
    else if (action === 'download') downloadText(txtName(item.name), item.text || '');
    else if (action === 'remove') {
      if (state.busy && item.status === 'working') {
        notify('This image is being read right now. Remove it when the read finishes.', 'info');
        return;
      }
      removeItem(item);
    } else if (action === 'retry') singleRead(item, state.engine);
    else if (action === 'cloud') singleRead(item, 'cloud');
    else if (action === 'rotate') {
      item.rotate = (item.rotate + 90) % 360;
      if (item.status === 'done' || item.status === 'error') {
        singleRead(item, item.status === 'done' ? item.engineUsed || state.engine : state.engine);
      } else {
        item.status = 'queued';
        item.text = '';
        item.error = '';
        render();
      }
    }
  });

  el.resultList.addEventListener('input', (event) => {
    const area = event.target.closest('textarea[data-text]');
    if (!area) return;
    const card = area.closest('.result-card');
    if (!card) return;
    const item = state.items.find((entry) => entry.id === card.dataset.id);
    if (item) item.text = area.value;
  });

  el.copyAll.addEventListener('click', () => {
    const text = state.items
      .filter((item) => item.status === 'done')
      .map((item) => item.text)
      .filter((value) => value !== '')
      .join('\n\n');
    copyText(text);
  });

  el.downloadAll.addEventListener('click', () => {
    const parts = state.items
      .filter((item) => item.status === 'done')
      .map((item) => `=== ${item.name} ===\n${item.text}`)
      .join('\n\n');
    if (!parts) {
      notify('There is no text to download yet.', 'info');
      return;
    }
    downloadText('image-to-text.txt', parts);
  });

  el.clearAll.addEventListener('click', clearAll);

  /* ---------- Start ---------- */

  async function loadStatus() {
    try {
      const response = await fetch('/api/status');
      if (!response.ok) return;
      const data = await response.json();
      state.cloudReady = Boolean(data.cloudReady);
      state.dailyLimit = Number(data.dailyLimit) || 10;
      if (el.cloudLimitTag) el.cloudLimitTag.textContent = `${state.dailyLimit} a day`;
      if (!state.cloudReady) {
        el.cloudNote.classList.add('is-warn');
        el.cloudNote.textContent =
          'Cloud AI is not active yet. The site owner must add a free OCR.space API key (OCR_SPACE_API_KEY) on the server. Local OCR works now.';
      }
    } catch (err) {
      // keep the default text
    }
  }

  syncEngineUI();
  render();
  loadStatus();
})();
