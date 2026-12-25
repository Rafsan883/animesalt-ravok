import { providerFetch as fetch } from './network.js';
import { getAsync, setAsync, isFresh, anilistTTL } from './smartcache.js';

const ANILIST_URL = 'https://graphql.anilist.co';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SERIES_FORMATS = new Set(['TV', 'TV_SHORT', 'ONA']);
const MAX_PREQUEL_HOPS = 12;

const MEDIA_QUERY = `query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    format
    status
    seasonYear
    episodes
    title {
      english
      romaji
      native
    }
    synonyms
    relations {
      edges {
        relationType
        node {
          id
          type
          format
          seasonYear
          episodes
          title {
            english
            romaji
            native
          }
        }
      }
    }
  }
}`;

const inflight = new Map();

export async function getMedia(anilistId) {
  const id = Number(anilistId);
  const cacheKey = `anilist:${id}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  if (inflight.has(id)) return inflight.get(id);

  const promise = (async () => {
    const res = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': UA,
      },
      body: JSON.stringify({ query: MEDIA_QUERY, variables: { id } }),
      signal: AbortSignal.timeout(7000),
    });

    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`AniList HTTP ${res.status}`);
    }

    const json = await res.json();
    const media = json?.data?.Media ?? null;
    if (!media) return null;

    await setAsync(cacheKey, media, anilistTTL(media.status));
    return media;
  })().finally(() => inflight.delete(id));

  inflight.set(id, promise);
  return promise;
}

export function cleanBaseTitle(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let t = raw.trim();
  // Remove explicit sequel/season/part suffixes while keeping digits like "0" in "Jujutsu Kaisen 0"
  t = t
    .replace(/[:\-–—]?\s*\bseason\s+\d+\b.*$/i, '')
    .replace(/[:\-–—]?\s*\b\d+(?:st|nd|rd|th)\s+season\b.*$/i, '')
    .replace(/[:\-–—]?\s*\bpart\s+\d+\b.*$/i, '')
    .replace(/[:\-–—]?\s*\bcour\s+\d+\b.*$/i, '')
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t;
}

export function extractExplicitSeason(titles = []) {
  for (const raw of titles) {
    if (!raw || typeof raw !== 'string') continue;
    const m1 = raw.match(/\bseason\s+(\d{1,2})\b/i);
    if (m1) return Number(m1[1]);
    const m2 = raw.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+season\b/i);
    if (m2) return Number(m2[1]);
    const m3 = raw.match(/\sS(\d{1,2})\b/);
    if (m3) return Number(m3[1]);
  }
  return null;
}

function findSeriesPrequelNode(media) {
  const edges = media?.relations?.edges || [];
  const prequels = edges
    .filter(
      (e) =>
        e?.relationType === 'PREQUEL' &&
        e?.node &&
        (e.node.type ? e.node.type === 'ANIME' : true) &&
        SERIES_FORMATS.has(e.node.format)
    )
    .map((e) => e.node);

  if (!prequels.length) return null;
  // Prefer TV over TV_SHORT/ONA when multiple exist
  const tv = prequels.find((n) => n.format === 'TV');
  return tv || prequels[0];
}

/**
 * Walk the TV/series-only PREQUEL chain (ignoring MOVIE/OVA/SPECIAL prequels,
 * e.g., Jujutsu Kaisen 0 is a MOVIE prequel to S1 and must NOT increment S1 -> S2).
 * Returns franchise base titles, target titles, and resolved season number.
 */
export async function resolveFranchiseInfo(media) {
  const format = media?.format || '';
  const isMovie = format === 'MOVIE';
  const ownTitles = [media?.title?.english, media?.title?.romaji].filter(Boolean);

  if (isMovie) {
    const cleaned = ownTitles.map(cleanBaseTitle).filter(Boolean);
    const searchQueries = dedupeStrings([...ownTitles, ...cleaned]);
    return {
      isMovie: true,
      seasonNumber: 1,
      searchQueries,
      matchTitles: dedupeStrings([...ownTitles, ...cleaned, ...(media?.synonyms || [])]),
      baseMedia: media,
    };
  }

  // Series: walk series-only PREQUEL chain
  const visited = new Set([Number(media.id)]);
  const chain = [media];
  let cursor = media;
  for (let hop = 0; hop < MAX_PREQUEL_HOPS; hop++) {
    const prevNode = findSeriesPrequelNode(cursor);
    if (!prevNode || visited.has(Number(prevNode.id))) break;
    visited.add(Number(prevNode.id));
    const prevFull = await getMedia(prevNode.id).catch(() => null);
    const nextCursor = prevFull || prevNode;
    chain.push(nextCursor);
    cursor = nextCursor;
  }

  const baseMedia = chain[chain.length - 1];
  const baseTitles = [baseMedia?.title?.english, baseMedia?.title?.romaji].filter(Boolean);
  const cleanedOwn = ownTitles.map(cleanBaseTitle).filter(Boolean);
  const cleanedBase = baseTitles.map(cleanBaseTitle).filter(Boolean);

  // Only count TV/TV_SHORT/ONA entries with the same base franchise format
  const explicitSeason = extractExplicitSeason(ownTitles);
  const prequelCount = chain.length - 1;
  const seasonNumber = explicitSeason && explicitSeason >= 1 ? explicitSeason : prequelCount + 1;

  // Prefer franchise base titles first so sequels (e.g. JJK Season 2 -> "Jujutsu Kaisen")
  // cleanly find the unified series page on animesalt.cx.
  const searchQueries = dedupeStrings([
    ...cleanedBase,
    ...cleanedOwn,
    ...baseTitles,
    ...ownTitles,
  ]);

  const matchTitles = dedupeStrings([
    ...baseTitles,
    ...cleanedBase,
    ...ownTitles,
    ...cleanedOwn,
    ...(baseMedia?.synonyms || []),
    ...(media?.synonyms || []),
  ]);

  return {
    isMovie: false,
    seasonNumber,
    searchQueries,
    matchTitles,
    baseMedia,
  };
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}
