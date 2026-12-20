// Vercel Serverless Function: GET /api/cover-proxy?url=...
// Pobiera okładkę po stronie serwera i zwraca ją z Access-Control-Allow-Origin: *,
// dzięki czemu <canvas> przy eksporcie JPG/wideo nie łapie blokady CORS.

const ALLOWED_HOSTS = [
  'sndcdn.com',
  'soundcloud.com',
  'scdn.co',
  'spotifycdn.com',
  'ytimg.com',
  'ggpht.com',
  'mzstatic.com',
  'tidal.com',
  'music.apple.com'
];

function isAllowedCoverUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch (_) {
    return false;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const rawUrl = String(req.query?.url || '').trim();
  if (!rawUrl || !isAllowedCoverUrl(rawUrl)) {
    return res.status(400).json({ error: 'Nieprawidłowy lub niedozwolony adres okładki.' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const upstream = await fetch(rawUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; xKELLA-CoverProxy/1.0)',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      }
    });

    if (!upstream.ok) {
      return res.status(502).json({ error: 'Nie udało się pobrać okładki ze źródła.' });
    }

    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    if (!contentType.toLowerCase().startsWith('image/')) {
      return res.status(415).json({ error: 'Zasób nie jest obrazkiem.' });
    }

    const arrayBuffer = await upstream.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Twardy bezpiecznik rozmiaru (max 6 MB), żeby proxy nie było nadużywane
    if (buffer.length === 0 || buffer.length > 6 * 1024 * 1024) {
      return res.status(413).json({ error: 'Zbyt duży plik okładki.' });
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    return res.status(200).send(buffer);
  } catch (_) {
    return res.status(504).json({ error: 'Timeout podczas pobierania okładki.' });
  } finally {
    clearTimeout(timer);
  }
}
