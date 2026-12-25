import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { getMedia, enrichMediaWithJikan, resolveFranchiseInfo } from './core/anilist.js';
import {
  findBestAnimeSaltMatch,
  fetchSeriesDetails,
  buildEpisodeUrl,
  fetchRavokFromPage,
} from './core/animesalt.js';
import { withRequestBudget, withDeadline } from './core/network.js';
import {
  getAsync,
  setAsync,
  isFresh,
  watchTTL,
  _CACHE_ENABLED,
  configureCache,
} from './core/smartcache.js';

const app = new Hono();

app.use('*', async (c, next) => {
  configureCache(c.env);
  const edge = typeof WebSocketPair !== 'undefined';
  await withRequestBudget(
    next,
    edge ? 40 : 150,
    edge ? c.executionCtx.waitUntil.bind(c.executionCtx) : undefined,
    c.req.raw.signal
  );
});

app.use(
  '*',
  cors({
    origin: '*',
    allowHeaders: ['*'],
    allowMethods: ['GET', 'OPTIONS'],
  })
);

function withCorsHeaders(c) {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
  c.header('Access-Control-Allow-Headers', '*');
}

function json(c, data, status = 200, extraHeaders = {}) {
  withCorsHeaders(c);
  c.header('Cache-Control', status >= 400 ? 'no-store' : 'public, max-age=300');
  for (const [k, v] of Object.entries(extraHeaders)) c.header(k, v);
  return c.json(data, status);
}

app.onError((err, c) => {
  console.error('[animesalt-ravok] unhandled error:', err?.message || err);
  return json(c, { error: 'Upstream error' }, 502);
});

app.notFound((c) => json(c, { error: 'Not found' }, 404));

const watchInflight = new Map();

async function resolveRavokEmbed(anilistId, ep) {
  const cacheKey = `ravok:${anilistId}:${ep}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return { embedUrl: cached.data, cached: true };

  if (watchInflight.has(cacheKey)) {
    const shared = await watchInflight.get(cacheKey);
    return { embedUrl: shared, cached: true };
  }

  const promise = (async () => {
    let media = await getMedia(anilistId);
    if (!media) return null;

    let franchise = await resolveFranchiseInfo(media);
    if (franchise.isMovie && ep > 1) return null;

    let match = await findBestAnimeSaltMatch(franchise);
    if (!match) {
      const enriched = await enrichMediaWithJikan(media);
      if (enriched) {
        media = enriched;
        franchise = await resolveFranchiseInfo(media);
        if (franchise.isMovie && ep > 1) return null;
        match = await findBestAnimeSaltMatch(franchise);
      }
    }
    if (!match) return null;

    let targetPageUrl = match.href;
    if (!franchise.isMovie) {
      const seriesDetails = await fetchSeriesDetails(match.href, media.status);
      if (!seriesDetails) return null;
      targetPageUrl = buildEpisodeUrl(match, seriesDetails, franchise.seasonNumber, ep);
      if (!targetPageUrl) return null;
    }

    const embedUrl = await fetchRavokFromPage(targetPageUrl);
    if (!embedUrl) return null;

    await setAsync(cacheKey, embedUrl, watchTTL(media.status));
    return embedUrl;
  })().finally(() => watchInflight.delete(cacheKey));

  watchInflight.set(cacheKey, promise);
  const embedUrl = await promise;
  return { embedUrl, cached: false };
}

function buildStatusPayload() {
  return {
    name: 'animesalt-ravok',
    status: 'ok',
    cache: _CACHE_ENABLED,
    routes: ['/health', '/api/watch/:anilistId/:lang/:ep?mode=embed|hls'],
  };
}

app.get('/', (c) => json(c, buildStatusPayload(), 200));
app.get('/health', (c) => json(c, buildStatusPayload(), 200));

app.get('/api/watch/:anilistId/:lang/:ep', async (c) => {
  const rawId = c.req.param('anilistId');
  const rawLang = (c.req.param('lang') || '').toLowerCase();
  const rawEp = c.req.param('ep');
  const anilistId = Number(rawId);
  const ep = Number(rawEp);

  if (
    !/^\d+$/.test(rawId) ||
    !/^\d+$/.test(rawEp) ||
    !Number.isSafeInteger(anilistId) ||
    anilistId <= 0 ||
    !Number.isSafeInteger(ep) ||
    ep <= 0 ||
    (rawLang !== 'sub' && rawLang !== 'dub')
  ) {
    return json(c, { error: 'Invalid watch parameters' }, 400);
  }

  try {
    const result = await withDeadline(
      () => resolveRavokEmbed(anilistId, ep),
      15000,
      c.req.raw.signal
    );

    if (!result?.embedUrl) {
      return json(c, { error: 'Not found on animesalt.cx' }, 404);
    }

    // ravok.buzz bundles all audio languages inside one FirePlayer iframe.
    // Always report type honestly as "embed" (even on ?mode=hls) so Anixo
    // never mislabels an iframe URL as HLS.
    return json(
      c,
      {
        sabo: {
          streams: [
            {
              type: 'embed',
              url: result.embedUrl,
            },
          ],
          subtitles: [],
        },
      },
      200,
      {
        'X-Audio-Mode': 'multi-audio',
        'X-Playback-Mode': 'embed',
        'X-Cache': result.cached ? 'HIT' : 'MISS',
      }
    );
  } catch (err) {
    console.error(`[animesalt-ravok] stage=watch id=${anilistId} ep=${ep} error=${err?.message || err}`);
    return json(c, { error: 'Upstream error' }, 502);
  }
});

export default app;
