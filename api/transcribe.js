// xKELLA: serwer transkrypcji (Vercel Function).
// Przyjmuje krótki fragment audio (WAV), wysyła go do OpenAI (whisper-1) i zwraca linijki z czasami słów.
// Klucze trzymasz w zmiennych środowiskowych Vercela, nigdy w kodzie ani na GitHubie:
//   OPENAI_API_KEY        - klucz OpenAI
//   SUPABASE_SERVICE_KEY  - klucz TAJNY Supabase (sb_secret_...), do sprawdzania planu i liczenia limitów
//   APP_TOKEN             - (opcjonalnie) token właściciela: omija konta i limity, do Twoich testów
//   SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY - (opcjonalnie) domyślnie projekt versecut

const MAX_BYTES = 2150000;   // ok. 67 s audio (plan Pro: klip do 60 s + zapas) (WAV 16 kHz, mono, 16 bit); chroni przed dużymi rachunkami
const MAX_GAP = 0.8;         // pauza (s), po której zaczyna się nowa linijka
const MAX_CHARS = 42;        // dłuższe linijki są dzielone w miejscu największej pauzy
const MODEL = "whisper-1";
const SB_URL_DEFAULT = "https://czpwadifkkkldgubbjsx.supabase.co";
const SB_PUB_DEFAULT = "sb_publishable_OeHIoCE1OpeNs-TYCf1v9w_WzFWuCLe";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Token, Authorization",
  "Access-Control-Max-Age": "86400",
};

function reply(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

function safeEqual(a, b) {
  a = String(a || ""); b = String(b || "");
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// Segmenty, w których model sam uważa, że nie ma mowy (no_speech), a mimo to coś „napisał",
// to prawie zawsze halucynacja: krótkie, ultraszybkie albo wyraźnie „bez mowy".
function dropNoSpeechWords(words, segments) {
  const bad = (segments || []).filter((s) => {
    const ns = Number(s.no_speech_prob ?? 0);
    const dur = Math.max(0.01, Number(s.end) - Number(s.start));
    const n = String(s.text || "").trim().split(/\s+/).filter(Boolean).length;
    const rate = n / dur;
    const lp = s.avg_logprob === undefined ? 0 : Number(s.avg_logprob);
    const cr = Number(s.compression_ratio ?? 0);
    const txt = String(s.text || "").toLowerCase();
    // typowe „zakończenia" doklejane do ciszy/podkładu: prośby o follow/subskrypcję/lajk
    const cta = /(follow|zafollow|obserwuj|subskry|zasubskry|facebook|instagram|youtube|tiktok|polub|lajk|łapk|kanał|komentarz|dzwonek|zobaczenia|odcink|oglądani|dziękuj|dzięki za|napisy|amara|thanks for|thank you for)/.test(txt);
    // no_speech_prob bywa wysoki na początku (podkład przed wokalem), choć tekst jest pewny (dobry logprob):
    // takie segmenty zostają. Odrzucamy, gdy brak mowy idzie w parze z niepewnym tekstem.
    return (ns >= 0.6 && lp < -0.5) || (ns >= 0.4 && lp < -0.8) || lp < -1.1 || cr > 2.4
      || (cta && (ns >= 0.15 || lp < -0.5)) || (ns >= 0.3 && lp < -0.4 && (dur < 2.5 || rate > 6)) || rate > 9;
  });
  if (!bad.length) return words;
  return words.filter((w) => {
    const t = Number(w.start ?? w.time ?? 0);
    return !bad.some((s) => t >= s.start - 0.05 && t <= s.end + 0.05);
  });
}

// Gdy w klipie nie ma wokalu, Whisper zwykle zmyśla JEDNO krótkie zdanie (często na początku/końcu).
// Prawdziwy tekst to wiele segmentów i dużo słów. Dlatego: mało słów + niepewność modelu = nic nie zwracamy.
function segDoubt(s) {
  const ns = Number(s.no_speech_prob ?? 0);
  const lp = s.avg_logprob === undefined ? 0 : Number(s.avg_logprob);
  const cr = Number(s.compression_ratio ?? 0);
  return ns >= 0.2 || lp < -0.5 || cr > 2.0;
}
function dropSparseDoubt(words, segments) {
  if (!words.length) return words;
  const segs = (segments || []).filter((s) => words.some((w) => {
    const t = Number(w.start ?? 0);
    return t >= s.start - 0.05 && t <= s.end + 0.05;
  }));
  if (!segs.length) return words;
  // A) w całym klipie bardzo mało słów i któryś segment jest niepewny -> to nie jest wokal
  if (words.length <= 10 && segs.some(segDoubt)) return [];
  // B) krótki, niepewny segment osamotniony (>=4 s od innych segmentów)
  const bad = segs.filter((s, i) => {
    const n = String(s.text || "").trim().split(/\s+/).filter(Boolean).length;
    if (n > 8 || !segDoubt(s)) return false;
    const prev = segs[i - 1], next = segs[i + 1];
    const gapPrev = prev ? s.start - prev.end : Infinity;
    const gapNext = next ? next.start - s.end : Infinity;
    return Math.min(gapPrev, gapNext) >= 4;
  });
  if (!bad.length) return words;
  return words.filter((w) => {
    const t = Number(w.start ?? 0);
    return !bad.some((s) => t >= s.start - 0.05 && t <= s.end + 0.05);
  });
}

// Gdy w nagraniu jest sam podkład, Whisper potrafi „przepisać" podpowiedź (hint) z pola w aplikacji
// (np. „muzyczka tekst piosenki slang wulgaryzmy") albo w kółko powtarzać jej słowa. Wycinamy to.
const hintStem = (t) => String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 6);
function dropHintEcho(words, segments, hint) {
  const stems = new Set(String(hint || "").split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 4).map(hintStem));
  if (!stems.size) return words;
  const isHint = (t) => stems.has(hintStem(t));
  const bad = (segments || []).filter((s) => {
    const toks = String(s.text || "").split(/\s+/).filter(Boolean);
    if (!toks.length) return false;
    const frac = toks.filter(isHint).length / toks.length;
    const ns = Number(s.no_speech_prob ?? 0);
    return (toks.length >= 2 && frac >= 0.6) || (toks.length === 1 && frac === 1 && ns >= 0.3);
  });
  let out = bad.length
    ? words.filter((w) => { const t = Number(w.start ?? 0); return !bad.some((s) => t >= s.start - 0.05 && t <= s.end + 0.05); })
    : words;
  // serie 3+ tych samych słów z podpowiedzi pod rząd (np. „wulgaryzmy wulgaryzmy wulgaryzmy")
  const drop = new Set();
  for (let i = 0; i < out.length;) {
    let j = i;
    while (j + 1 < out.length && hintStem(out[j + 1].word) === hintStem(out[i].word)) j++;
    if (j - i + 1 >= 3 && isHint(out[i].word)) for (let k = i; k <= j; k++) drop.add(k);
    i = j + 1;
  }
  return drop.size ? out.filter((_, i) => !drop.has(i)) : out;
}

// Słowo z wielkiej litery na końcu linijki to zwykle początek następnej: przenosimy je do niej.
function pullCapitalsForward(lines) {
  for (let i = 0; i < lines.length - 1; i++) {
    const cur = lines[i], next = lines[i + 1];
    if (!cur.words || !next.words || cur.words.length < 2) continue;
    const last = cur.words[cur.words.length - 1];
    if (!/^\p{Lu}/u.test(last.text)) continue;
    cur.words.pop();
    next.words.unshift(last);
    cur.text = cur.words.map((w) => w.text).join(" ");
    next.text = next.words.map((w) => w.text).join(" ");
    next.time = Math.min(next.time, last.time);
  }
  return lines;
}

function buildLines(words, segments, offset) {
  const segOf = (t) => {
    for (const s of segments) if (t >= s.start - 0.05 && t <= s.end + 0.05) return s.id;
    return 0;
  };
  const ws = words
    .map((w) => ({ s: w.start + offset, e: w.end + offset, t: String(w.word || "").trim(), seg: segOf(w.start) }))
    .filter((w) => w.t);
  const text = (arr) => arr.map((w) => w.t).join(" ");

  // Za długi wers tniemy w miejscu największej pauzy (z lekką preferencją środka).
  const splitLong = (arr) => {
    if (text(arr).length <= MAX_CHARS || arr.length < 4) return [arr];
    let best = -1, bestScore = -Infinity;
    for (let i = 1; i < arr.length; i++) {
      const left = text(arr.slice(0, i)), right = text(arr.slice(i));
      if (left.length < 12 || right.length < 12) continue;
      const gap = arr[i].s - arr[i - 1].e;
      const score = gap - 0.003 * Math.abs(left.length - right.length);
      if (score > bestScore) { best = i; bestScore = score; }
    }
    if (best < 0) return [arr];
    return [...splitLong(arr.slice(0, best)), ...splitLong(arr.slice(best))];
  };

  const chunks = [];
  let cur = [];
  for (const w of ws) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      if (w.seg !== prev.seg || w.s - prev.e > MAX_GAP) { chunks.push(cur); cur = []; }
    }
    cur.push(w);
  }
  if (cur.length) chunks.push(cur);

  const lines = [];
  for (const ch of chunks) {
    for (const part of splitLong(ch)) {
      lines.push({
        time: Number(Math.min(...part.map((w) => w.s)).toFixed(2)),
        text: text(part),
        words: part.map((w) => ({ time: Number(w.s.toFixed(2)), text: w.t })),
      });
    }
  }
  return lines;
}

// --- konta i limity (Supabase) ---
async function sbUser(request, env) {
  const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  try {
    const r = await fetch((env.SUPABASE_URL || SB_URL_DEFAULT) + "/auth/v1/user", {
      headers: { Authorization: "Bearer " + m[1], apikey: env.SUPABASE_PUBLISHABLE_KEY || SB_PUB_DEFAULT },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id ? u : null;
  } catch (_) { return null; }
}
function sbRest(env, path, init = {}) {
  return fetch((env.SUPABASE_URL || SB_URL_DEFAULT) + "/rest/v1/" + path, {
    ...init,
    headers: { apikey: env.SUPABASE_SERVICE_KEY, "Content-Type": "application/json", ...(init.headers || {}) },
    signal: AbortSignal.timeout(8000),
  });
}
// Zwraca { limit, used } albo { error, status, code }
async function checkQuota(env, userId) {
  try {
    const pr = await sbRest(env, "profiles?id=eq." + encodeURIComponent(userId) + "&select=plan");
    if (!pr.ok) throw new Error("profiles " + pr.status);
    const planId = ((await pr.json())[0] || {}).plan || "free";
    const pl = await sbRest(env, "plans?id=eq." + encodeURIComponent(planId) + "&select=ai_per_month,name");
    if (!pl.ok) throw new Error("plans " + pl.status);
    const plan = (await pl.json())[0] || { ai_per_month: 0, name: "Free" };
    const limit = Number(plan.ai_per_month) || 0;
    if (limit <= 0) return { error: "Wykrywanie tekstu (AI) jest dostępne w planach Basic i Pro.", status: 403, code: "plan" };
    const d = new Date();
    const since = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
    const ur = await sbRest(env, "usage_log?user_id=eq." + encodeURIComponent(userId) + "&created_at=gte." + encodeURIComponent(since) + "&select=id", {
      headers: { Prefer: "count=exact", Range: "0-0" },
    });
    if (!ur.ok && ur.status !== 206) throw new Error("usage " + ur.status);
    const used = Number(((ur.headers.get("content-range") || "").split("/")[1])) || 0;
    if (used >= limit) return { error: "Wykorzystałeś limit " + limit + " wykryć tekstu w tym miesiącu. Limit odnowi się 1. dnia miesiąca.", status: 429, code: "limit" };
    return { limit, used };
  } catch (e) {
    console.log("quota error", String(e).slice(0, 200));
    return { error: "Nie udało się sprawdzić Twojego planu. Spróbuj ponownie za chwilę.", status: 503, code: "quota" };
  }
}

const handler = {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return reply({ error: "Użyj metody POST." }, 405);

    if (!env.OPENAI_API_KEY) {
      return reply({ error: "Serwer nie jest skonfigurowany: brakuje sekretu OPENAI_API_KEY." }, 500);
    }
    // 1) token właściciela (testy, bez limitów) albo 2) konto użytkownika z limitem planu
    const sentToken = request.headers.get("X-App-Token");
    const owner = !!(sentToken && env.APP_TOKEN && safeEqual(sentToken, env.APP_TOKEN));
    if (sentToken && !owner) return reply({ error: "Nieprawidłowy token. Sprawdź token w ustawieniach aplikacji.", code: "token" }, 401);
    let user = null, quota = null;
    if (!owner) {
      if (!env.SUPABASE_SERVICE_KEY) return reply({ error: "Serwer nie jest skonfigurowany: brakuje SUPABASE_SERVICE_KEY." }, 500);
      user = await sbUser(request, env);
      if (!user) return reply({ error: "Zaloguj się, aby korzystać z wykrywania tekstu.", code: "auth" }, 401);
      quota = await checkQuota(env, user.id);
      if (quota.error) return reply({ error: quota.error, code: quota.code }, quota.status);
    }

    const declared = Number(request.headers.get("Content-Length") || 0);
    if (declared > MAX_BYTES) return reply({ error: "Fragment audio jest za długi (limit ok. 65 s)." }, 413);
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BYTES) return reply({ error: "Fragment audio jest za długi (limit ok. 65 s)." }, 413);
    if (body.byteLength < 20000) return reply({ error: "Fragment audio jest za krótki albo pusty." }, 400);

    const url = new URL(request.url);
    const start = Math.max(0, Math.min(86400, parseFloat(url.searchParams.get("start")) || 0));
    const lang = (url.searchParams.get("lang") || "").toLowerCase();
    const hint = (url.searchParams.get("hint") || "").slice(0, 400);

    const form = new FormData();
    form.append("file", new Blob([body], { type: "audio/wav" }), "clip.wav");
    form.append("model", MODEL);
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "word");
    form.append("timestamp_granularities[]", "segment");
    form.append("temperature", "0");
    if (/^[a-z]{2}$/.test(lang)) form.append("language", lang);
    if (hint) form.append("prompt", hint);

    let res;
    try {
      res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: "Bearer " + env.OPENAI_API_KEY },
        body: form,
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      return reply({ error: "Nie udało się połączyć z OpenAI (przekroczono czas lub brak połączenia)." }, 504);
    }
    if (!res.ok) {
      console.log("OpenAI error", res.status, (await res.text()).slice(0, 300));
      const msg = res.status === 401 ? "OpenAI odrzuciło klucz API (sprawdź OPENAI_API_KEY)."
        : res.status === 429 ? "Limit OpenAI wyczerpany lub brak środków na koncie API."
        : "OpenAI zwróciło błąd " + res.status + ".";
      return reply({ error: msg }, 502);
    }
    const data = await res.json();
    let usage = null;
    if (user && quota) {
      // zapisujemy użycie od razu po udanym wywołaniu OpenAI (koszt został poniesiony)
      try {
        await sbRest(env, "usage_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id: user.id, seconds: Math.round(((body.byteLength - 44) / 32000) * 10) / 10 }) });
      } catch (e) { console.log("usage insert error", String(e).slice(0, 200)); }
      usage = { used: quota.used + 1, limit: quota.limit };
    }
    const lines = pullCapitalsForward(buildLines(dropSparseDoubt(dropHintEcho(dropNoSpeechWords(data.words || [], data.segments || []), data.segments || [], hint), data.segments || []), data.segments || [], start));
    const segInfo = (data.segments || []).slice(0, 40).map((x) => ({ s: +Number(x.start).toFixed(1), e: +Number(x.end).toFixed(1), t: String(x.text || "").trim().slice(0, 80), ns: +Number(x.no_speech_prob ?? 0).toFixed(2), lp: +Number(x.avg_logprob ?? 0).toFixed(2), cr: +Number(x.compression_ratio ?? 0).toFixed(1) }));
    const out = { lines, segs: segInfo, seconds: Math.round(((body.byteLength - 44) / 32000) * 10) / 10 };
    if (usage) out.usage = usage;
    if (url.searchParams.get("debug") === "1") {
      // diagnostyka: surowe segmenty i pierwsze słowa (czasy względem wysłanego audio, bez przesunięcia)
      out.raw = {
        segments: (data.segments || []).map((s) => ({ start: s.start, end: s.end, text: s.text, no_speech: s.no_speech_prob, logprob: s.avg_logprob })),
        firstWords: (data.words || []).slice(0, 25).map((w) => [w.word, w.start]),
      };
    }
    return reply(out);
  },
};

// Vercel przekazuje zmienne środowiskowe przez process.env
export default {
  fetch(request) {
    return handler.fetch(request, process.env);
  },
};
