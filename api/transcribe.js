// xKELLA: serwer transkrypcji (Vercel Function).
// Przyjmuje krótki fragment audio (WAV), wysyła go do OpenAI (whisper-1) i zwraca linijki z czasami słów.
// Klucze trzymasz w zmiennych środowiskowych Vercela (OPENAI_API_KEY, APP_TOKEN), nigdy w kodzie ani na GitHubie.

const MAX_BYTES = 1500000;   // ok. 46 s audio (WAV 16 kHz, mono, 16 bit); chroni przed dużymi rachunkami
const MAX_GAP = 0.8;         // pauza (s), po której zaczyna się nowa linijka
const MAX_CHARS = 42;        // dłuższe linijki są dzielone w miejscu największej pauzy
const MODEL = "whisper-1";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Token",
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

// Whisper przy ciszy/samym podkładzie dopisuje frazy z napisów do filmów. Wycinamy znane.
const GHOST_PHRASES = [
  "napisy stworzone przez społeczność amara org",
  "napisy stworzone przez społeczność amara",
  "napisy przez społeczność amara org",
  "napisy wykonane przez społeczność amara org",
  "dziękuję za oglądanie",
  "dzięki za oglądanie",
  "subskrybuj kanał",
  "thanks for watching",
  "thank you for watching",
  "subtitles by the amara org community",
  "i do zobaczenia w kolejnym odcinku",
  "i do zobaczenia w następnym odcinku",
  "do zobaczenia w kolejnym odcinku",
  "do zobaczenia w następnym odcinku",
  "do zobaczenia w następnym filmie",
  "do zobaczenia w kolejnym filmie",
  "zapraszam do subskrypcji",
  "zapraszam do subskrybowania",
  "dziękuję za uwagę",
  "dzięki za uwagę",
  "dziękujemy za oglądanie",
  "nie zapomnij zasubskrybować",
  "nie zapomnijcie zasubskrybować",
  "nie zapomnijcie zasubskrybować kanału",
  "nie zapomnij zasubskrybować kanału",
  "nie zapomnij subskrybować",
  "nie zapomnijcie subskrybować",
  "zasubskrybuj kanał",
  "zasubskrybujcie kanał",
  "zostaw łapkę w górę",
  "zostawcie łapkę w górę",
  "zostaw suba",
  "dzięki za uwagę",
  "dziękuję za obejrzenie",
  "dzięki za obejrzenie",
  "dziękuję bardzo za oglądanie",
].map((p) => p.split(" "));

const GHOST_ONLY = new Set(["dziękuję", "dzięki", "dzięki wielkie", "cześć", "do zobaczenia", "napisy", "tak", "no", "hej", "thank you", "thanks"]);

// Segmenty, w których model sam uważa, że nie ma mowy (no_speech), a mimo to coś „napisał",
// to prawie zawsze halucynacja: krótkie, ultraszybkie albo wyraźnie „bez mowy".
function dropNoSpeechWords(words, segments) {
  const bad = (segments || []).filter((s) => {
    const ns = Number(s.no_speech_prob ?? 0);
    const dur = Math.max(0.01, Number(s.end) - Number(s.start));
    const n = String(s.text || "").trim().split(/\s+/).filter(Boolean).length;
    const rate = n / dur;
    return ns >= 0.85 || (ns >= 0.6 && (dur < 2.5 || rate > 6)) || rate > 9;
  });
  if (!bad.length) return words;
  return words.filter((w) => {
    const t = Number(w.start ?? w.time ?? 0);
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

function dropGhostPhrases(words) {
  const whole = words.map((w) => String(w.word || "").toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, "").trim()).join(" ").replace(/\s+/g, " ").trim();
  if (words.length <= 3 && GHOST_ONLY.has(whole)) return [];
  const toks = [];
  words.forEach((w, i) => {
    String(w.word || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
      .forEach((t) => toks.push({ t, i }));
  });
  const drop = new Set();
  for (let k = 0; k < toks.length; k++) {
    let best = 0;
    for (const ph of GHOST_PHRASES) {
      if (ph.length > best && ph.every((t, j) => toks[k + j] && toks[k + j].t === t)) best = ph.length;
    }
    if (best) {
      for (let j = 0; j < best; j++) drop.add(toks[k + j].i);
      k += best - 1;
    }
  }
  return drop.size ? words.filter((_, i) => !drop.has(i)) : words;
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

const handler = {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return reply({ error: "Użyj metody POST." }, 405);

    if (!env.OPENAI_API_KEY || !env.APP_TOKEN) {
      return reply({ error: "Serwer nie jest skonfigurowany: brakuje sekretu OPENAI_API_KEY lub APP_TOKEN." }, 500);
    }
    if (!safeEqual(request.headers.get("X-App-Token"), env.APP_TOKEN)) {
      return reply({ error: "Nieprawidłowy token. Sprawdź token w ustawieniach aplikacji." }, 401);
    }

    const declared = Number(request.headers.get("Content-Length") || 0);
    if (declared > MAX_BYTES) return reply({ error: "Fragment audio jest za długi (limit ok. 45 s)." }, 413);
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BYTES) return reply({ error: "Fragment audio jest za długi (limit ok. 45 s)." }, 413);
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
    const lines = pullCapitalsForward(buildLines(dropGhostPhrases(dropHintEcho(dropNoSpeechWords(data.words || [], data.segments || []), data.segments || [], hint)), data.segments || [], start));
    const out = { lines, seconds: Math.round(((body.byteLength - 44) / 32000) * 10) / 10 };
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
