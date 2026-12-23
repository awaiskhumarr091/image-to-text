// Cloudflare Worker that runs the Image to Text site.
// It serves the static files in /public and gives the same /api/status and
// /api/ocr answers as server.js, so the browser script works on both hosts.

const OCR_ENDPOINT = 'https://api.ocr.space/parse/image';
const MAX_IMAGE_BYTES = 1024 * 1024; // OCR.space free plan limit: 1 MB
const MAX_BODY_BYTES = 8 * 1024 * 1024;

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

// Daily Cloud AI counter per visitor. Kept in the memory of the Worker, so it
// resets when the Worker restarts. It matches the in-memory counter in server.js.
const usage = new Map();

// Real page URLs and the asset path that holds each page's HTML.
// The hosting assets layer redirects /about.html to /about, so the Worker
// fetches the clean path and returns it at the .html address with a 200 answer.
const HTML_PAGES = {
  '/': '/',
  '/index.html': '/',
  '/about.html': '/about',
  '/contact.html': '/contact',
  '/privacy.html': '/privacy',
  '/terms.html': '/terms',
  '/cookies.html': '/cookies',
  '/disclaimer.html': '/disclaimer',
  '/404.html': '/404',
};

// Clean addresses such as /about are not real pages, the same as server.js.
const CLEAN_ALIASES = new Set([
  '/index',
  '/about',
  '/contact',
  '/privacy',
  '/terms',
  '/cookies',
  '/disclaimer',
  '/404',
]);

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function visitorId(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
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

function apiKey(env) {
  return String((env && env.OCR_SPACE_API_KEY) || '').trim();
}

function engine(env) {
  return env && env.OCR_SPACE_ENGINE === '3' ? '3' : '2';
}

function dailyLimit(env) {
  const raw = Number(env && env.CLOUD_DAILY_LIMIT);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 10;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

async function handleOcr(request, env) {
  const key = apiKey(env);
  if (!key) {
    return json(
      {
        error:
          'Cloud AI OCR is not set up yet. Add a free OCR.space API key on the server (OCR_SPACE_API_KEY), or use Local OCR.',
      },
      503
    );
  }

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) {
    return json({ error: 'Send a PNG or JPG image as a base64 data URL.' }, 400);
  }

  let body = null;
  try {
    body = await request.json();
  } catch (err) {
    body = null;
  }
  if (!body || typeof body !== 'object') body = {};

  const image = typeof body.image === 'string' ? body.image : '';
  if (!/^data:image\/(png|jpeg|jpg);base64,[A-Za-z0-9+/=]+$/.test(image)) {
    return json({ error: 'Send a PNG or JPG image as a base64 data URL.' }, 400);
  }

  const base64 = image.slice(image.indexOf(',') + 1);
  const bytes = Math.floor((base64.length * 3) / 4);
  if (bytes > MAX_IMAGE_BYTES) {
    return json(
      {
        error:
          'This image is too large for Cloud AI. The free limit is 1 MB. Use Local OCR, or try a smaller image.',
      },
      413
    );
  }

  const limit = dailyLimit(env);
  const id = visitorId(request);
  if (usedToday(id) >= limit) {
    return json(
      {
        error: `You have used all ${limit} Cloud AI reads for today. Wait until tomorrow (UTC), or use Local OCR.`,
      },
      429
    );
  }
  countRead(id);
  const remaining = Math.max(0, limit - usedToday(id));

  const langKey = String(body.language || '')
    .split('+')[0]
    .trim();
  const language = CLOUD_LANG[langKey];

  const form = new URLSearchParams();
  form.set('base64Image', image);
  form.set('OCREngine', engine(env));
  form.set('scale', 'true');
  form.set('detectOrientation', 'true');
  form.set('isOverlayRequired', 'false');
  if (language) form.set('language', language);

  let data = null;
  try {
    const upstream = await fetch(OCR_ENDPOINT, {
      method: 'POST',
      headers: {
        apikey: key,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(60000),
    });
    data = await upstream.json().catch(() => null);
  } catch (err) {
    console.error('[ocr] upstream request failed:', err && err.message);
    return json({ error: 'Cloud AI did not answer in time. Try again, or use Local OCR.' }, 502);
  }

  if (!data || typeof data !== 'object') {
    return json({ error: 'Cloud AI sent an unexpected reply. Try again, or use Local OCR.' }, 502);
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
    return json({ error: message }, 502);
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
    return json(
      {
        error: text
          ? `Cloud AI could not read this image: ${text}`
          : 'Cloud AI could not read this image. Try again, or use Local OCR.',
      },
      502
    );
  }

  const pages = Array.isArray(data.ParsedResults) ? data.ParsedResults : [];
  const text = pages
    .map((page) => (page && page.ParsedText) || '')
    .join('\n')
    .replace(/\r\n?/g, '\n')
    .trim();

  return json({ text, engine: 'cloud', remaining }, 200, {
    'X-Cloud-Remaining': String(remaining),
  });
}

async function notFoundPage(request, env, origin) {
  let page = await env.ASSETS.fetch(new Request(new URL('/404', origin).toString()));
  // If the assets layer redirects this path, follow it once.
  if (page.status >= 300 && page.status < 400) {
    const location = page.headers.get('Location');
    if (location) {
      page = await env.ASSETS.fetch(new Request(new URL(location, origin).toString()));
    }
  }
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
  });
  if (page.ok) {
    return new Response(request.method === 'HEAD' ? null : page.body, { status: 404, headers });
  }
  return new Response(
    request.method === 'HEAD' ? null : '<!doctype html><meta charset="utf-8"><title>Page not found</title><h1>Page not found</h1>',
    { status: 404, headers }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === '/api/status') {
      if (method !== 'GET' && method !== 'HEAD') {
        return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, HEAD' });
      }
      return json({
        cloudReady: Boolean(apiKey(env)),
        dailyLimit: dailyLimit(env),
        engine: engine(env),
      });
    }

    if (path === '/api/ocr') {
      if (method !== 'POST') {
        return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
      }
      return handleOcr(request, env);
    }

    if (path.startsWith('/api/')) {
      return json({ error: 'Not found.' }, 404);
    }

    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const origin = url.origin;

    // Pages answer at their real .html addresses, with no redirect.
    if (Object.prototype.hasOwnProperty.call(HTML_PAGES, path)) {
      const target = new URL(HTML_PAGES[path], origin);
      const page = await env.ASSETS.fetch(new Request(target.toString(), { method: 'GET' }));
      if (page.ok) {
        const headers = new Headers(page.headers);
        headers.set('Cache-Control', 'no-store');
        return new Response(method === 'HEAD' ? null : page.body, { status: 200, headers });
      }
      return notFoundPage(request, env, origin);
    }

    // Clean aliases such as /about are not real pages, same as server.js.
    if (CLEAN_ALIASES.has(path)) {
      return notFoundPage(request, env, origin);
    }

    // Only real files are served. Unknown URLs, such as /nope, get the 404 page.
    const response = await env.ASSETS.fetch(request);
    if (response.status === 404) return notFoundPage(request, env, origin);
    return response;
  },
};
