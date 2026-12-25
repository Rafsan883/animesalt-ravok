import { providerFetch as fetch } from './network.js';
import { getAsync, setAsync, isFresh, anilistTTL } from './smartcache.js';

const ANILIST_URL = 'https://graphql.anilist.co';
const ANIZIP_URL = 'https://api.ani.zip/mappings';
const JIKAN_URL = 'https://api.jikan.moe/v4/anime';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Only TV/TV_SHORT prequels represent prior TV seasons on animesalt.cx.
// Exclude ONA/OVA/MOVIE/SPECIAL (e.g., MONSTERS ONA must NOT bump One Piece 21 to S2,
// and Jujutsu Kaisen 0 MOVIE must NOT bump JJK S1 113415 to S2).
const TV_SEASON_FORMATS = new Set(['TV', 'TV_SHORT']);
const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'to', 'in', 'no', 'wa', 'ga', 'season', 'part', 'cour']);
const MAX_PREQUEL_HOPS = 12;

const MEDIA_QUERY = `query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    idMal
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

function normalizeSimple(raw = '') {
  return String(raw)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanBaseTitle(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let t = raw.trim();
  // Remove explicit sequel/season/part/year suffixes while keeping digits like "0" in "Jujutsu Kaisen 0"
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
    const m3 = raw.match(/\bs(\d{1,2})\b/i);
    if (m3) return Number(m3[1]);
  }
  return null;
}

function franchiseTokens(media) {
  const tokens = new Set();
  const titles = [media?.title?.english, media?.title?.romaji].filter(Boolean);
  for (const raw of titles) {
    const cleaned = normalizeSimple(cleanBaseTitle(raw));
    for (const tok of cleaned.split(' ')) {
      if (tok && (tok.length > 1 || /\d/.test(tok)) && !STOP_WORDS.has(tok)) {
        tokens.add(tok);
      }
    }
  }
  return tokens;
}

function hasSimilarFranchiseTitle(nodeA, nodeB) {
  const aTokens = franchiseTokens(nodeA);
  const bTokens = franchiseTokens(nodeB);
  if (!aTokens.size || !bTokens.size) return false;
  let shared = 0;
  for (const tok of aTokens) {
    if (bTokens.has(tok)) shared++;
  }
  const minSize = Math.min(aTokens.size, bTokens.size);
  return shared / minSize >= 0.5;
}

async function fetchFromAniList(id) {
  try {
    const res = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': UA,
      },
      body: JSON.stringify({ query: MEDIA_QUERY, variables: { id } }),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      console.error(
        `[animesalt-ravok] upstream=anilist host=graphql.anilist.co id=${id} status=${res.status}`
      );
      return null;
    }

    const json = await res.json();
    const media = json?.data?.Media ?? null;
    if (!media) {
      console.error(
        `[animesalt-ravok] upstream=anilist host=graphql.anilist.co id=${id} status=empty_media`
      );
      return null;
    }
    return { ...media, id, _source: 'anilist' };
  } catch (err) {
    console.error(
      `[animesalt-ravok] upstream=anilist host=graphql.anilist.co id=${id} error=${err?.message || err}`
    );
    return null;
  }
}

async function fetchFromAniZip(id) {
  try {
    const res = await fetch(`${ANIZIP_URL}?anilist_id=${id}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      console.error(
        `[animesalt-ravok] upstream=anizip host=api.ani.zip id=${id} status=${res.status}`
      );
      return null;
    }

    const data = await res.json();
    if (data?.mappings?.anilist_id != null && Number(data.mappings.anilist_id) !== id) {
      console.error(
        `[animesalt-ravok] upstream=anizip host=api.ani.zip id=${id} status=id_mismatch got=${data.mappings.anilist_id}`
      );
      return null;
    }

    const title = {
      english: data?.titles?.en || null,
      romaji: data?.titles?.['x-jat'] || null,
      native: data?.titles?.ja || null,
    };
    const ep1 = data?.episodes?.['1'] || null;
    const rawSeason = Number(ep1?.seasonNumber);
    const anizipSeason = Number.isInteger(rawSeason) && rawSeason >= 1 ? rawSeason : null;
    const format = data?.mappings?.type ? String(data.mappings.type).toUpperCase() : null;
    const idMal = Number(data?.mappings?.mal_id) || null;
    const hasTitle = Object.values(title).some((v) => typeof v === 'string' && v.trim());
    if (!hasTitle && !idMal) {
      console.error(
        `[animesalt-ravok] upstream=anizip host=api.ani.zip id=${id} status=incomplete_payload`
      );
      return null;
    }

    return {
      id,
      idMal,
      title,
      format,
      status: 'RELEASING',
      episodes: Number(data?.episodeCount) || null,
      seasonYear: null,
      synonyms: dedupeStrings([title.english, title.romaji, title.native]),
      relations: { edges: [] },
      anizipSeason,
      _source: 'anizip',
    };
  } catch (err) {
    console.error(
      `[animesalt-ravok] upstream=anizip host=api.ani.zip id=${id} error=${err?.message || err}`
    );
    return null;
  }
}

export async function fetchFromJikan(malId) {
  const id = Number(malId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  try {
    const res = await fetch(`${JIKAN_URL}/${id}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      console.error(
        `[animesalt-ravok] upstream=jikan host=api.jikan.moe malId=${id} status=${res.status}`
      );
      return null;
    }
    const json = await res.json();
    const d = json?.data;
    if (!d) return null;

    const rawType = String(d.type || '').toUpperCase();
    const format = rawType === 'MOVIE' ? 'MOVIE' : rawType || null;
    return {
      title: {
        english: d.title_english || null,
        romaji: d.title || null,
        native: d.title_japanese || null,
      },
      format,
      episodes: Number(d.episodes) || null,
      seasonYear: Number(d.year) || null,
      synonyms: dedupeStrings([
        d.title_english,
        d.title,
        ...(Array.isArray(d.title_synonyms) ? d.title_synonyms : []),
      ]),
    };
  } catch (err) {
    console.error(
      `[animesalt-ravok] upstream=jikan host=api.jikan.moe malId=${id} error=${err?.message || err}`
    );
    return null;
  }
}

function mergeJikanIntoMedia(base, jikan) {
  if (!jikan) return base;
  return {
    ...base,
    format: base.format || jikan.format,
    episodes: base.episodes || jikan.episodes,
    seasonYear: base.seasonYear || jikan.seasonYear,
    title: {
      english: base.title?.english || jikan.title?.english || null,
      romaji: base.title?.romaji || jikan.title?.romaji || null,
      native: base.title?.native || jikan.title?.native || null,
    },
    synonyms: dedupeStrings([...(base.synonyms || []), ...(jikan.synonyms || [])]),
    _jikanEnriched: true,
  };
}

export async function getMedia(anilistId) {
  const id = Number(anilistId);
  const cacheKey = `anilist:${id}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  if (inflight.has(id)) return inflight.get(id);

  const promise = (async () => {
    const primary = await fetchFromAniList(id);
    if (primary) {
      await setAsync(cacheKey, primary, anilistTTL(primary.status));
      return primary;
    }

    const anizip = await fetchFromAniZip(id);
    if (anizip) {
      let resolved = anizip;
      const needsJikan =
        Boolean(anizip.idMal) &&
        (!anizip.title?.english || !anizip.format);
      if (needsJikan) {
        const jikan = await fetchFromJikan(anizip.idMal);
        resolved = mergeJikanIntoMedia(resolved, jikan);
      }
      await setAsync(cacheKey, resolved, anilistTTL(resolved.status));
      return resolved;
    }

    throw new Error(`Metadata unavailable for AniList ID ${id}`);
  })().finally(() => inflight.delete(id));

  inflight.set(id, promise);
  return promise;
}

export async function enrichMediaWithJikan(media) {
  if (!media?.idMal || media._jikanEnriched || media._source === 'anilist') return null;
  const jikan = await fetchFromJikan(media.idMal);
  if (!jikan) return null;
  return mergeJikanIntoMedia(media, jikan);
}

function findTvPrequelNode(current) {
  const edges = current?.relations?.edges || [];
  const prequels = edges
    .filter(
      (e) =>
        e?.relationType === 'PREQUEL' &&
        e?.node &&
        (e.node.type ? e.node.type === 'ANIME' : true) &&
        TV_SEASON_FORMATS.has(e.node.format) &&
        hasSimilarFranchiseTitle(e.node, current)
    )
    .map((e) => e.node);

  if (!prequels.length) return null;
  const tv = prequels.find((n) => n.format === 'TV');
  return tv || prequels[0];
}

/**
 * Determine movie vs series, franchise base search queries, and TV season number.
 * Priority for TV season number:
 *   1. Explicit season cue in title ("Season 2", "2nd Season", "S2")
 *   2. AniZip episodes["1"].seasonNumber (>= 1)
 *   3. Filtered TV-only + title-similar PREQUEL chain length + 1
 *   4. Default 1
 */
export async function resolveFranchiseInfo(media) {
  const format = String(media?.format || '').toUpperCase();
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

  // Only walk PREQUEL chain when AniList relations exist
  const chain = [media];
  const hasRelations = Array.isArray(media?.relations?.edges) && media.relations.edges.length > 0;
  if (hasRelations) {
    const visited = new Set([Number(media.id)]);
    let cursor = media;
    for (let hop = 0; hop < MAX_PREQUEL_HOPS; hop++) {
      const prevNode = findTvPrequelNode(cursor);
      if (!prevNode || visited.has(Number(prevNode.id))) break;
      visited.add(Number(prevNode.id));
      const prevFull = await getMedia(prevNode.id).catch(() => null);
      const nextCursor = prevFull || prevNode;
      chain.push(nextCursor);
      cursor = nextCursor;
    }
  }

  const baseMedia = chain[chain.length - 1];
  const baseTitles = [baseMedia?.title?.english, baseMedia?.title?.romaji].filter(Boolean);
  const cleanedOwn = ownTitles.map(cleanBaseTitle).filter(Boolean);
  const cleanedBase = baseTitles.map(cleanBaseTitle).filter(Boolean);

  const explicitSeason = extractExplicitSeason(ownTitles);
  const anizipSeason = Number.isInteger(media?.anizipSeason) && media.anizipSeason >= 1
    ? media.anizipSeason
    : null;
  const prequelCount = chain.length - 1;

  let seasonNumber = 1;
  if (explicitSeason && explicitSeason >= 1) {
    seasonNumber = explicitSeason;
  } else if (anizipSeason && anizipSeason >= 1) {
    seasonNumber = anizipSeason;
  } else if (prequelCount > 0) {
    seasonNumber = prequelCount + 1;
  }

  // Prefer cleaned English/franchise base titles first so sequels (e.g. JJK S2 -> "Jujutsu Kaisen")
  // match the unified series page on animesalt.cx even when AniList is blocked.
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
