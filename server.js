'use strict';

const path = require('path');
const express = require('express');

// Load .env if present (Node 20.12+). A missing file is fine.
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch (err) {
  // no .env file: use the real environment only
}

const PORT = Number(process.env.PORT) || 3000;
const OCR_API_KEY = (process.env.OCR_SPACE_API_KEY || '').trim();
const OCR_ENGINE = process.env.OCR_SPACE_ENGINE === '3' ? '3' : '2';
const envLimit = Number(process.env.CLOUD_DAILY_LIMIT);
const DAILY_LIMIT = Number.isFinite(envLimit) && envLimit >= 0 ? Math.floor(envLimit) : 10;
const OCR_ENDPOINT = 'https://api.ocr.space/parse/image';
const MAX_IMAGE_BYTES = 1024 * 1024; // OCR.space free plan limit: 1 MB
const PUBLIC_DIR = path.join(__dirname, 'public');

// Tesseract language code -> OCR.space language code.
// Codes not in this map (ind, hin, heb) are not in the OCR.space Engine 2 list,
// so the language field is left out and OCR.space detects the language itself.
const CLOUD_LANG = {
  eng: 'eng',
  spa: 'spa',
  fra: 'fre',
  deu: 'ger',
  ita: 'ita',
  por: 'por',
  nld: 'dut',
  pol: 'pol',
  tur: 'tur',
  vie: 'vnm',
  rus: 'rus',
  ara: 'ara',
  tha: 'tha',
  chi_sim: 'chs',
  chi_tra: 'cht',
  jpn: 'jpn',
  kor: 'kor',
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Daily Cloud AI counter per visitor. Kept in memory, so it resets on restart.
const usage = new Map();

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function visitorId(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function usedToday(id) {
  const entry = usage.get(id);
  if (!entry || entry.day !== todayKey()) return 0;
  return entry.count;
}

function countRead(id) {
  const day = todayKey();
  const entry = usage.get(id);
  usage.set(id, { day, count: entry && entry.day === day ? entry.count + 1 : 1 });
  if (usage.size > 5000) {
    for (const [key, value] of usage) {
      if (value.day !== day) usage.delete(key);
    }
  }
}

app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    cloudReady: Boolean(OCR_API_KEY),
    dailyLimit: DAILY_LIMIT,
    engine: OCR_ENGINE,
  });
});

app.post('/api/ocr', express.json({ limit: '8mb' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');

  if (!OCR_API_KEY) {
    return res.status(503).json({
      error:
        'Cloud AI OCR is not set up yet. Add a free OCR.space API key on the server (OCR_SPACE_API_KEY), or use Local OCR.',
    });
  }

  const body = req.body || {};
  const image = typeof body.image === 'string' ? body.image : '';
  if (!/^data:image\/(png|jpeg|jpg);base64,[A-Za-z0-9+/=]+$/.test(image)) {
    return res.status(400).json({ error: 'Send a PNG or JPG image as a base64 data URL.' });
  }

  const base64 = image.slice(image.indexOf(',') + 1);
  const bytes = Math.floor((base64.length * 3) / 4);
  if (bytes > MAX_IMAGE_BYTES) {
    return res.status(413).json({
      error:
        'This image is too large for Cloud AI. The free limit is 1 MB. Use Local OCR, or try a smaller image.',
    });
  }

  const id = visitorId(req);
  if (usedToday(id) >= DAILY_LIMIT) {
    return res.status(429).json({
      error: `You have used all ${DAILY_LIMIT} Cloud AI reads for today. Wait until tomorrow (UTC), or use Local OCR.`,
    });
  }
  countRead(id);
  const remaining = Math.max(0, DAILY_LIMIT - usedToday(id));
  res.set('X-Cloud-Remaining', String(remaining));

  const langKey = String(body.language || '')
    .split('+')[0]
    .trim();
  const language = CLOUD_LANG[langKey];

  const form = new URLSearchParams();
  form.set('base64Image', image);
  form.set('OCREngine', OCR_ENGINE);
  form.set('scale', 'true');
  form.set('detectOrientation', 'true');
  form.set('isOverlayRequired', 'false');
  if (language) form.set('language', language);

  let data = null;
  try {
    const upstream = await fetch(OCR_ENDPOINT, {
      method: 'POST',
      headers: {
        apikey: OCR_API_KEY,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(60000),
    });
    data = await upstream.json().catch(() => null);
  } catch (err) {
    console.error('[ocr] upstream request failed:', err && err.message);
    return res.status(502).json({
      error: 'Cloud AI did not answer in time. Try again, or use Local OCR.',
    });
  }

  if (!data || typeof data !== 'object') {
    return res.status(502).json({
      error: 'Cloud AI sent an unexpected reply. Try again, or use Local OCR.',
    });
  }

  // OCR.space reports refusals as { error: "E581: ...", retryAfter: ... }.
  if (typeof data.error === 'string' && data.error) {
    const code = (data.error.match(/E\d{3}/) || [''])[0];
    let message = 'Cloud AI is busy right now. Try again in a few minutes, or use Local OCR.';
    if (code === 'E550' || code === 'E555' || code === 'E556') {
      message = 'The Cloud AI key on this site is not valid. The site owner must check OCR_SPACE_API_KEY.';
    } else if (code === 'E583') {
      message =
        'The Cloud AI key on this site is an older free key with lower limits. The site owner should get a new free key from OCR.space.';
    }
    console.warn('[ocr] OCR.space error:', data.error);
    return res.status(502).json({ error: message });
  }

  if (data.IsErroredOnProcessing) {
    let details = data.ErrorMessage || data.ErrorDetails || '';
    if (!Array.isArray(details)) details = [details];
    const text = details
      .map(String)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    console.warn('[ocr] OCR.space processing error:', text);
    return res.status(502).json({
      error: text
        ? `Cloud AI could not read this image: ${text}`
        : 'Cloud AI could not read this image. Try again, or use Local OCR.',
    });
  }

  const pages = Array.isArray(data.ParsedResults) ? data.ParsedResults : [];
  const text = pages
    .map((page) => (page && page.ParsedText) || '')
    .join('\n')
    .replace(/\r\n?/g, '\n')
    .trim();

  return res.json({ text, engine: 'cloud', remaining });
});

// Only real files are served. Unknown URLs, such as /about or /nope, get the 404 page.
app.use(express.static(PUBLIC_DIR, { maxAge: 0 }));

app.use((req, res) => {
  res.status(404).set('X-Robots-Tag', 'noindex').sendFile(path.join(PUBLIC_DIR, '404.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Image to Text is running at http://localhost:${PORT}`);
  if (!OCR_API_KEY) {
    console.log('Cloud AI OCR is off. Add OCR_SPACE_API_KEY to .env to turn it on.');
  }
});
