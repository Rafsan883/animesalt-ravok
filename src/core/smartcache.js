import { providerFetch as fetch } from './network.js';

export let _CACHE_ENABLED = true;
let UPSTASH_REDIS_REST_URL = '';
let UPSTASH_REDIS_REST_TOKEN = '';
let REDIS_ENABLED = false;

export function configureCache(env = {}) {
  const settings = { ...env };
  _CACHE_ENABLED = settings.CACHE_ENABLED !== 'false';
  UPSTASH_REDIS_REST_URL = settings.UPSTASH_REDIS_REST_URL || '';
  UPSTASH_REDIS_REST_TOKEN = settings.UPSTASH_REDIS_REST_TOKEN || '';
  REDIS_ENABLED = /^https:\/\//.test(UPSTASH_REDIS_REST_URL) && Boolean(UPSTASH_REDIS_REST_TOKEN);
}

function encodeEntry(entry) {
  return JSON.stringify(entry, (_, v) => (v === Infinity ? '__Infinity__' : v));
}

function decodeEntry(raw) {
  return JSON.parse(raw, (_, v) => (v === '__Infinity__' ? Infinity : v));
}

async function redisCommand(command) {
  if (!REDIS_ENABLED) return null;
  const res = await fetch(UPSTASH_REDIS_REST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(4000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const json = await res.json().catch(() => null);
  return json?.result ?? null;
}

async function redisWrite(key, entry) {
  if (!REDIS_ENABLED) return;
  const value = encodeEntry(entry);
  if (Number.isFinite(entry.ttl) && entry.ttl > 0) {
    await redisCommand(['SET', key, value, 'PX', Math.ceil(entry.ttl)]);
    return;
  }
  await redisCommand(['SET', key, value]);
}

const MAX_MEM = 800;
const mem = new Map();

function evict() {
  if (mem.size <= MAX_MEM) return;
  const drop = mem.size - MAX_MEM;
  let n = 0;
  for (const k of mem.keys()) {
    if (n++ >= drop) break;
    mem.delete(k);
  }
}

export function get(key) {
  if (!_CACHE_ENABLED) return null;
  const e = mem.get(key);
  if (e && e.expiresAt > Date.now()) return e;
  if (e) {
    mem.delete(key);
    return null;
  }
  return null;
}

export async function getAsync(key) {
  if (!_CACHE_ENABLED) return null;
  let e = get(key);
  if (e) return e;
  const raw = await redisCommand(['GET', key]);
  if (!raw) return null;
  try {
    e = typeof raw === 'string' ? decodeEntry(raw) : raw;
    if (!isFresh(e)) return null;
    mem.set(key, e);
    evict();
    return e;
  } catch {
    return null;
  }
}

function setLocal(key, data, ttlMs, refreshAfterMs) {
  const now = Date.now();
  const entry = {
    data,
    cachedAt: now,
    ttl: ttlMs,
    refreshAfter: refreshAfterMs ?? ttlMs,
    expiresAt: now + ttlMs,
  };
  mem.delete(key);
  mem.set(key, entry);
  evict();
  return entry;
}

export async function setAsync(key, data, ttlMs, refreshAfterMs) {
  if (!_CACHE_ENABLED) {
    return {
      data,
      cachedAt: Date.now(),
      ttl: ttlMs,
      refreshAfter: refreshAfterMs ?? ttlMs,
      expiresAt: Date.now() + ttlMs,
    };
  }
  const entry = setLocal(key, data, ttlMs, refreshAfterMs);
  await redisWrite(key, entry);
  return entry;
}

export function isFresh(entry) {
  return entry !== null && entry !== undefined && Date.now() < entry.expiresAt;
}

const MIN = 60_000;
const HOUR = 60 * MIN;

export function anilistTTL(status) {
  return status === 'FINISHED' ? 24 * HOUR : 6 * HOUR;
}

export function searchTTL() {
  return 12 * HOUR;
}

export function seriesTTL(status) {
  return status === 'FINISHED' ? 12 * HOUR : 6 * HOUR;
}

export function watchTTL(status) {
  return status === 'FINISHED' ? 6 * HOUR : 60 * MIN;
}
