// Vercel Serverless Function: GET /api/track-meta?url=...
// Pobiera tytuł, artystę i okładkę dla SoundCloud, YT Music, Apple Music, Tidal oraz Spotify.

let spotifyTokenCache = {
  token: null,
  expiresAt: 0
};

function detectPlatform(rawUrl) {
  const lower = String(rawUrl || '').toLowerCase();
  if (lower.includes('spotify.com')) return 'spotify';
  if (lower.includes('music.apple.com') || lower.includes('itunes.apple.com')) return 'apple';
  if (lower.includes('music.youtube.com') || lower.includes('youtu.be') || lower.includes('youtube.com')) return 'ytmusic';
  if (lower.includes('tidal.com')) return 'tidal';
  if (lower.includes('soundcloud.com')) return 'soundcloud';
  return 'unknown';
}

function isAllowedHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch (_) {
    return false;
  }
}

function toProxiedCoverUrl(coverUrl) {
  const clean = String(coverUrl || '').trim();
  if (!clean || !isAllowedHttpUrl(clean)) return '';
  return `/api/cover-proxy?url=${encodeURIComponent(clean)}`;
}

async function fetchJsonSafe(url, timeoutMs = 5500, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; xKELLA-MetaBot/1.0)',
        'Accept': 'application/json,text/html,*/*',
        ...headers
      }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractOpenGraph(html) {
  const pickMeta = (prop) => {
    const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i');
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i');
    return (html.match(re1)?.[1] || html.match(re2)?.[1] || '').trim();
  };

  const title = pickMeta('og:title') || pickMeta('twitter:title');
  const coverUrl = pickMeta('og:image') || pickMeta('twitter:image');
  const description = pickMeta('og:description') || '';
  return { title, coverUrl, description };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseSpotifyArtistFromDescription(description, title) {
  const cleanDesc = decodeHtmlEntities(description || '').trim();
  const cleanTitle = decodeHtmlEntities(title || '').trim();
  if (!cleanDesc) return '';

  const dotParts = cleanDesc.split('·').map((p) => p.trim()).filter(Boolean);
  if (dotParts.length >= 2) {
    const candidate = dotParts[0].replace(/^Listen to\s+/i, '').trim();
    if (candidate && candidate.toLowerCase() !== cleanTitle.toLowerCase()) {
      return candidate;
    }
  }

  const byMatch = cleanDesc.match(/(?:song|track|album)\s+by\s+([^.·•|]+)/i);
  if (byMatch?.[1]) return byMatch[1].trim();

  return '';
}

async function fetchOpenGraphFallback(targetUrl, timeoutMs = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(targetUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });
    if (!res.ok) return null;
    const html = await res.text();
    return extractOpenGraph(html);
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getSpotifyAccessToken() {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  const now = Date.now();
  if (spotifyTokenCache.token && now < spotifyTokenCache.expiresAt - 10000) {
    return spotifyTokenCache.token;
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials'
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.access_token) return null;

    spotifyTokenCache = {
      token: data.access_token,
      expiresAt: now + (Number(data.expires_in || 3600) * 1000)
    };
    return data.access_token;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseSpotifyResource(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const intlIdx = parts.findIndex((p) => p.startsWith('intl-'));
    const cleanParts = intlIdx >= 0 ? parts.slice(intlIdx + 1) : parts;
    const type = cleanParts[0];
    const id = cleanParts[1];
    if (['track', 'album', 'episode'].includes(type) && id) {
      return { type, id };
    }
  } catch (_) {}
  return null;
}

async function fetchSpotifyMeta(targetUrl) {
  const resource = parseSpotifyResource(targetUrl);
  const token = await getSpotifyAccessToken();

  if (token && resource) {
    const endpointMap = {
      track: `https://api.spotify.com/v1/tracks/${encodeURIComponent(resource.id)}`,
      album: `https://api.spotify.com/v1/albums/${encodeURIComponent(resource.id)}`,
      episode: `https://api.spotify.com/v1/episodes/${encodeURIComponent(resource.id)}`
    };
    const apiUrl = endpointMap[resource.type];
    const data = await fetchJsonSafe(apiUrl, 5500, {
      'Authorization': `Bearer ${token}`
    });

    if (data && data.name) {
      const artists = Array.isArray(data.artists)
        ? data.artists.map((a) => a.name).filter(Boolean).join(', ')
        : (data.show?.name || 'Spotify');
      const images = data.album?.images || data.images || [];
      const coverUrl = images[0]?.url || '';

      return {
        platform: 'spotify',
        title: String(data.name).trim(),
        artist: String(artists || 'Spotify').trim(),
        coverUrl: toProxiedCoverUrl(coverUrl)
      };
    }
  }

  const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(targetUrl)}`;
  const oembed = await fetchJsonSafe(oembedUrl);
  const og = await fetchOpenGraphFallback(targetUrl);

  if (oembed && oembed.title) {
    const title = decodeHtmlEntities(oembed.title).trim();
    const parsedArtist =
      parseSpotifyArtistFromDescription(og?.description, title) ||
      decodeHtmlEntities(oembed.author_name || '').trim();
    const artist =
      parsedArtist && parsedArtist.toLowerCase() !== 'spotify'
        ? parsedArtist
        : 'Spotify';

    const rawCover = oembed.thumbnail_url ? String(oembed.thumbnail_url) : (og?.coverUrl || '');
    return {
      platform: 'spotify',
      title,
      artist,
      coverUrl: toProxiedCoverUrl(rawCover)
    };
  }

  if (og?.title) {
    const title = decodeHtmlEntities(og.title).trim();
    const parsedArtist = parseSpotifyArtistFromDescription(og.description, title);
    return {
      platform: 'spotify',
      title,
      artist: parsedArtist || 'Spotify',
      coverUrl: toProxiedCoverUrl(og.coverUrl || '')
    };
  }

  return null;
}

async function fetchSoundCloudMeta(targetUrl) {
  const oembedUrl = `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(targetUrl)}`;
  const data = await fetchJsonSafe(oembedUrl);
  if (data && data.title) {
    const rawCover = data.thumbnail_url ? String(data.thumbnail_url).replace('-large.', '-t500x500.') : '';
    return {
      platform: 'soundcloud',
      title: String(data.title).trim(),
      artist: String(data.author_name || 'SoundCloud').trim(),
      coverUrl: toProxiedCoverUrl(rawCover)
    };
  }
  return null;
}

async function fetchYouTubeMeta(targetUrl) {
  const oembedUrl = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(targetUrl)}`;
  const data = await fetchJsonSafe(oembedUrl);
  if (data && data.title) {
    return {
      platform: 'ytmusic',
      title: String(data.title).trim(),
      artist: String(data.author_name || 'YouTube Music').trim(),
      coverUrl: toProxiedCoverUrl(data.thumbnail_url ? String(data.thumbnail_url) : '')
    };
  }
  return null;
}

async function fetchAppleMusicMeta(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    const idMatch = parsed.pathname.match(/\/(\d+)(?:$|\?)/) || parsed.searchParams.get('i')?.match(/(\d+)/);
    const storefront = (parsed.pathname.split('/')[1] || 'us').replace(/[^a-zA-Z]/g, '') || 'us';
    if (idMatch?.[1]) {
      const lookupUrl = `https://itunes.apple.com/lookup?id=${encodeURIComponent(idMatch[1])}&country=${encodeURIComponent(storefront)}`;
      const data = await fetchJsonSafe(lookupUrl);
      const track = data?.results?.[0];
      if (track && (track.trackName || track.collectionName)) {
        const rawCover = track.artworkUrl100 ? String(track.artworkUrl100).replace('100x100bb', '600x600bb') : '';
        return {
          platform: 'apple',
          title: String(track.trackName || track.collectionName).trim(),
          artist: String(track.artistName || 'Apple Music').trim(),
          coverUrl: toProxiedCoverUrl(rawCover)
        };
      }
    }
  } catch (_) {}

  const og = await fetchOpenGraphFallback(targetUrl);
  if (og?.title) {
    return {
      platform: 'apple',
      title: og.title,
      artist: 'Apple Music',
      coverUrl: toProxiedCoverUrl(og.coverUrl || '')
    };
  }
  return null;
}

async function fetchTidalMeta(targetUrl) {
  const og = await fetchOpenGraphFallback(targetUrl);
  if (og?.title) {
    const parts = og.title.split(' - ');
    const artist = parts.length > 1 ? parts[0].trim() : 'Tidal';
    const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : og.title;
    return {
      platform: 'tidal',
      title,
      artist,
      coverUrl: toProxiedCoverUrl(og.coverUrl || '')
    };
  }
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const rawUrl = String(req.query?.url || '').trim();
  if (!rawUrl || !isAllowedHttpUrl(rawUrl)) {
    return res.status(400).json({ error: 'Podaj poprawny link http(s) do utworu.' });
  }

  const platform = detectPlatform(rawUrl);

  try {
    let result = null;
    if (platform === 'spotify') {
      result = await fetchSpotifyMeta(rawUrl);
    } else if (platform === 'soundcloud') {
      result = await fetchSoundCloudMeta(rawUrl);
    } else if (platform === 'ytmusic') {
      result = await fetchYouTubeMeta(rawUrl);
    } else if (platform === 'apple') {
      result = await fetchAppleMusicMeta(rawUrl);
    } else if (platform === 'tidal') {
      result = await fetchTidalMeta(rawUrl);
    }

    if (!result) {
      const og = await fetchOpenGraphFallback(rawUrl);
      if (og?.title) {
        result = {
          platform: platform === 'unknown' ? 'soundcloud' : platform,
          title: og.title,
          artist: og.description ? og.description.slice(0, 60) : 'Nieznany artysta',
          coverUrl: toProxiedCoverUrl(og.coverUrl || '')
        };
      }
    }

    if (!result) {
      return res.status(404).json({
        platform,
        fallback: true,
        error: 'Nie udało się automatycznie pobrać metadanych z tego linku.'
      });
    }

    return res.status(200).json({
      ...result,
      fallback: false
    });
  } catch (err) {
    return res.status(502).json({
      platform,
      fallback: true,
      error: 'Błąd podczas pobierania metadanych.'
    });
  }
}
