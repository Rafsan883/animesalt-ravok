# animesalt-ravok

Lightweight, stateless Cloudflare Worker that resolves AniList anime IDs to `https://animesalt.cx` `SERVER 1 (playX)` `ravok.buzz` embed URLs for TenZora's **Nakama Server `SABO`** (`VITE_SERVER_SABO_API`).

- **Zero required secrets**, **zero KV/D1/R2 bindings** (in-memory cache with optional `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` env vars).
- **No media proxy**: returns strict, verified `https://ravok.buzz/video/<32-hex>` iframe URLs with `"type": "embed"`.
- **Multi-audio honest labeling**: returns the same embed URL for both `sub` and `dub` with header `X-Audio-Mode: multi-audio`. Even when `?mode=hls` is passed, `type` stays honestly `"embed"`.

## Endpoints

- `GET /` and `GET /health` — status check (`200 OK`)
- `GET /api/watch/:anilistId/:lang/:ep?mode=embed|hls` — returns:

```json
{
  "sabo": {
    "streams": [
      {
        "type": "embed",
        "url": "https://ravok.buzz/video/<32-hex>"
      }
    ],
    "subtitles": []
  }
}
```

## Deploy & Connect to `SABO`

```powershell
cd C:\Users\hp\Downloads\animesalt-ravok
npm install
npx wrangler deploy
```

Then in Cloudflare Pages → `tenzora` → Settings → Environment variables → Production:
- **Type:** `Text`
- **Name:** `VITE_SERVER_SABO_API`
- **Value:** `https://<your-deployed-worker>.workers.dev` (no trailing slash)
- Redeploy Cloudflare Pages so Vite bakes the updated `VITE_SERVER_SABO_API`.
