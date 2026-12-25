import { providerFetch as fetch } from './network.js';
import { getAsync, setAsync, isFresh, searchTTL, seriesTTL } from './smartcache.js';

const BASE_ORIGIN = 'https://animesalt.cx';
const RAVOK_URL_RE = /https:\/\/ravok\.buzz\/video\/([0-9a-f]{32})/gi;
const STRICT_RAVOK_PATH_RE = /^\/video\/[0-9a-f]{32}$/;

const SCRAPE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'to', 'in', 'no', 'wa', 'ga']);

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&#0*39;|&apos;|&#8217;|&#x27;/gi, "'")
    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/gi, '-')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

export function normalizeTitle(raw = '') {
  return decodeHtmlEntities(raw)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(norm) {
  if (!norm) return [];
  return norm.split(' ').filter((tok) => tok && (/\d/.test(tok) || !STOP_WORDS.has(tok)));
}

function extractNumbers(norm) {
  return norm.split(' ').filter((tok) => /^\d+$/.test(tok));
}

function scoreTitlePair(candidateRaw, targetRaw) {
  const cNorm = normalizeTitle(candidateRaw);
  const tNorm = normalizeTitle(targetRaw);
  if (!cNorm || !tNorm) return 0;
  if (cNorm === tNorm) return 1.0;

  // Preserve numeric discriminators (e.g., "0" in "Jujutsu Kaisen 0", "2", "3").
  const cNums = extractNumbers(cNorm);
  const tNums = extractNumbers(tNorm);
  const numsMatch =
    cNums.length === tNums.length && cNums.every((num, idx) => num === tNums[idx]);

  const cTokens = tokenize(cNorm);
  const tTokens = tokenize(tNorm);
  if (!cTokens.length || !tTokens.length) return 0;

  const cSet = new Set(cTokens);
  const tSet = new Set(tTokens);
  let shared = 0;
  for (const tok of cSet) {
    if (tSet.has(tok)) shared++;
  }

  const dice = (2 * shared) / (cSet.size + tSet.size);
  const overlapMin = shared / Math.min(cSet.size, tSet.size);
  const score = numsMatch ? dice * 0.8 + overlapMin * 0.2 : dice * 0.45;
  return Number(score.toFixed(4));
}

function scoreCandidate(candidate, matchTitles) {
  let best = 0;
  const slugTitle = candidate.slug.replace(/-/g, ' ');
  for (const target of matchTitles) {
    best = Math.max(best, scoreTitlePair(candidate.title, target));
    best = Math.max(best, scoreTitlePair(slugTitle, target));
  }
  return best;
}

export async function searchAnimeSalt(query) {
  const cacheKey = `as:search:${normalizeTitle(query)}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  const url = `${BASE_ORIGIN}/?s=${encodeURIComponent(query)}`;
  let res;
  try {
    res = await fetch(url, { headers: SCRAPE_HEADERS, redirect: 'follow' });
  } catch (err) {
    console.error(`[animesalt-ravok] upstream=animesalt host=animesalt.cx stage=search query="${query}" error=${err?.message || err}`);
    throw err;
  }
  if (!res.ok) {
    console.error(`[animesalt-ravok] upstream=animesalt host=animesalt.cx stage=search query="${query}" status=${res.status}`);
    throw new Error(`animesalt search HTTP ${res.status}`);
  }
  const html = await res.text();
  const results = [];
  const seen = new Set();

  for (const m of html.matchAll(/<article[\s\S]*?<\/article>/gi)) {
    const block = m[0];
    const hrefMatch = block.match(/href=["'](https?:\/\/animesalt\.cx\/(movies|series)\/([^/"']+)\/?)["']/i);
    if (!hrefMatch) continue;
    const [, rawHref, kind, slug] = hrefMatch;
    const href = `${BASE_ORIGIN}/${kind.toLowerCase()}/${slug}/`;
    if (seen.has(href)) continue;
    seen.add(href);

    const titleMatch = block.match(/class=["']entry-title["'][^>]*>([\s\S]*?)<\/h\d>/i);
    const title = decodeHtmlEntities((titleMatch?.[1] || '').replace(/<[^>]+>/g, '').trim()) || slug.replace(/-/g, ' ');
    results.push({ href, kind: kind.toLowerCase(), slug, title });
  }

  await setAsync(cacheKey, results, searchTTL());
  return results;
}

export async function findBestAnimeSaltMatch(franchiseInfo) {
  const requiredKind = franchiseInfo.isMovie ? 'movies' : 'series';
  const MIN_CONFIDENCE = 0.78;
  let best = null;
  let bestScore = 0;

  // Limit to at most 3 search queries to stay well inside CF free-tier subrequest budget
  const queries = franchiseInfo.searchQueries.slice(0, 3);
  for (const query of queries) {
    const candidates = await searchAnimeSalt(query);
    for (const candidate of candidates) {
      if (candidate.kind !== requiredKind) continue;
      const score = scoreCandidate(candidate, franchiseInfo.matchTitles);
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    if (bestScore >= 0.99) break;
  }

  if (!best || bestScore < MIN_CONFIDENCE) return null;
  return { ...best, score: bestScore };
}

export async function fetchSeriesDetails(seriesUrl, status) {
  const cacheKey = `as:series:${seriesUrl}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  let res;
  try {
    res = await fetch(seriesUrl, { headers: SCRAPE_HEADERS, redirect: 'follow' });
  } catch (err) {
    console.error(`[animesalt-ravok] upstream=animesalt host=animesalt.cx stage=series url=${seriesUrl} error=${err?.message || err}`);
    throw err;
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    console.error(`[animesalt-ravok] upstream=animesalt host=animesalt.cx stage=series url=${seriesUrl} status=${res.status}`);
    throw new Error(`animesalt series HTTP ${res.status}`);
  }

  const html = await res.text();
  const seasons = new Set();
  for (const m of html.matchAll(/data-season=["'](\d+)["']/gi)) {
    seasons.add(Number(m[1]));
  }

  const episodeUrls = {};
  for (const m of html.matchAll(/href=["'](https?:\/\/animesalt\.cx\/episode\/([^/"']+)\/?)["']/gi)) {
    const [, rawHref, epSlug] = m;
    const seMatch = epSlug.match(/-(\d+)x(\d+)$/i);
    if (seMatch) {
      const key = `${Number(seMatch[1])}x${Number(seMatch[2])}`;
      episodeUrls[key] = rawHref.replace(/^http:/i, 'https:');
    }
  }

  const data = {
    seasons: [...seasons].sort((a, b) => a - b),
    episodeUrls,
  };
  await setAsync(cacheKey, data, seriesTTL(status));
  return data;
}

export function buildEpisodeUrl(seriesMatch, seriesDetails, seasonNumber, ep) {
  const key = `${seasonNumber}x${ep}`;
  if (seriesDetails?.episodeUrls?.[key]) {
    return seriesDetails.episodeUrls[key];
  }
  // Verify season exists when animesalt exposes season tabs
  if (seriesDetails?.seasons?.length > 0 && !seriesDetails.seasons.includes(Number(seasonNumber))) {
    return null;
  }
  return `${BASE_ORIGIN}/episode/${seriesMatch.slug}-${seasonNumber}x${ep}/`;
}

export function validateRavokUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:') return null;
    if (u.hostname !== 'ravok.buzz') return null;
    if (!STRICT_RAVOK_PATH_RE.test(u.pathname)) return null;
    return `https://ravok.buzz${u.pathname}`;
  } catch {
    return null;
  }
}

export function extractRavokEmbedFromHtml(html) {
  if (!html) return null;

  // 1. Prefer SERVER 1 (playX) container (#options-0)
  const options0Match = html.match(/id=["']options-0["'][^>]*>([\s\S]{0,1200})/i);
  if (options0Match) {
    const srcMatch = options0Match[1].match(/(?:data-src|src)=["']([^"']+)["']/i);
    const valid = validateRavokUrl(srcMatch?.[1]);
    if (valid) return valid;
  }

  // 2. Any iframe src / data-src matching strictly https://ravok.buzz/video/<32-hex>
  for (const m of html.matchAll(/<iframe[^>]+(?:data-src|src)=["']([^"']+)["']/gi)) {
    const valid = validateRavokUrl(m[1]);
    if (valid) return valid;
  }

  // 3. Fallback strict URL scan anywhere in page HTML
  RAVOK_URL_RE.lastIndex = 0;
  const rawMatch = RAVOK_URL_RE.exec(html);
  return rawMatch ? validateRavokUrl(rawMatch[0]) : null;
}

export async function fetchRavokFromPage(pageUrl) {
  let res;
  try {
    res = await fetch(pageUrl, { headers: SCRAPE_HEADERS, redirect: 'follow' });
  } catch (err) {
    console.error(`[animesalt-ravok] upstream=animesalt host=animesalt.cx stage=page url=${pageUrl} error=${err?.message || err}`);
    throw err;
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    console.error(`[animesalt-ravok] upstream=animesalt host=animesalt.cx stage=page url=${pageUrl} status=${res.status}`);
    throw new Error(`animesalt page HTTP ${res.status}`);
  }
  const html = await res.text();
  return extractRavokEmbedFromHtml(html);
}
