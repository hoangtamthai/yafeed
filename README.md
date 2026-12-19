# Social Feed

Local unified timeline reader for **X** and **Threads**, backed by Executor Browse (`sq`) with zero external Python dependencies.

## Features
- **SQLite (WAL mode)** store at `data/feed.db` with **FTS5 search** and cursor pagination (`before=<sort_key>|<id>`).
- **Warm headless Threads tab** with structured `sq eval` extraction (avatars, photos, ISO timestamps, permalinks, `for_you`/`following` columns) and `POST /api/more` scrolling for genuinely older posts.
- **Cached X extension tab** (skips `sq status`/`sq tabs` until stale) with parallel refreshing (`ThreadPoolExecutor`).
- **Live updates over SSE** (`GET /api/events`) with a floating `↑ N new posts` pill and in-place engagement count updates.
- **Mobile-friendly layout**: sticky header on desktop, non-sticky (scrolling) header on mobile (`<= 860px`).
- **Keyboard shortcuts**: `j`/`k` navigate, `r` refresh, `/` search, `Esc` clear.

## Run

```sh
# Loopback only (default)
python3 server.py --port 8787

# All interfaces (LAN / Tailscale)
python3 server.py --host 0.0.0.0 --port 8787

# Optional flags
python3 server.py --host 0.0.0.0 --port 8787 --x-interval 20 --threads-interval 60 --no-open-extension
```

## CLI fetcher

```sh
python3 fetch_timelines.py
python3 fetch_timelines.py --format markdown --out timelines.md
```

Note: The web server has no authentication. Avoid exposing `0.0.0.0` on untrusted networks; bind to loopback or your Tailscale IP when appropriate.
