#!/usr/bin/env python3
"""Live local timeline server for X and Threads backed by Executor Browse (`sq`).

Upgrades:
- SQLite (WAL mode) persistence with FTS5 search and stable cursor pagination
  (sort_key:id) so incoming posts never shift scroll offset.
- Persistent warm headless tab for Threads (avoids ~15s cold open per refresh)
  with rich `sq eval` extraction (avatars, photos, real ISO timestamps, URLs)
  and true `POST /api/more` scrolling for genuinely older posts.
- Cached X extension `tabId` (skips `sq status`/`sq tabs` until stale).
- Parallel X + Threads fetching via ThreadPoolExecutor.
- Server-Sent Events (`GET /api/events`) for live pushes (`new_posts`,
  `updated_posts`, `status`) + gentle background polling.
- ETag / 304 Not Modified static caching + HEAD support.
"""

from __future__ import annotations

import argparse
import atexit
import datetime as dt
import hashlib
import json
import mimetypes
import queue
import re
import sqlite3
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import fetch_timelines as ft

ROOT_DIR = Path(__file__).resolve().parent
STATIC_DIR = ROOT_DIR / "static"
DATA_DIR = ROOT_DIR / "data"
DB_PATH = DATA_DIR / "feed.db"
LEGACY_STORE_PATH = DATA_DIR / "store.json"
SEED_PATH = ROOT_DIR / "latest.json"

MAX_STORED_POSTS = 2000
AGE_RE = re.compile(r"^(\d+)([smhdwy])$")
COUNT_RE = re.compile(r"^\d+(?:\.\d+)?[KMB]?$")
THREADS_EXTRACT_JS = r"""JSON.stringify((() => {
  const followingHeader = [...document.querySelectorAll('a[href="/following"], h2, span')]
    .find(el => (el.textContent || '').trim() === 'Following' && el.getBoundingClientRect().height > 0);
  const splitX = followingHeader ? followingHeader.getBoundingClientRect().left - 60 : Infinity;
  const profileLink = document.querySelector('a[aria-label="Profile"][href^="/@"]') ||
    [...document.querySelectorAll('a[href^="/@"]')].find(a => (a.textContent || '').trim() === 'Profile');
  const account = profileLink ? profileLink.getAttribute('href').replace(/^\//, '') : null;

  const seen = new Set();
  const posts = [];
  for (const a of document.querySelectorAll('a[href*="/post/"]')) {
    const rawHref = a.getAttribute('href') || '';
    const m = rawHref.match(/^\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)$/);
    if (!m) continue;
    const url = `https://www.threads.com${rawHref}`;
    if (seen.has(url)) continue;
    seen.add(url);

    const card = a.closest('[data-pressable-container]') ||
      a.parentElement?.parentElement?.parentElement?.parentElement;
    if (!card) continue;

    const rect = card.getBoundingClientRect();
    const feed = rect.left >= splitX && splitX !== Infinity ? 'following' : 'for_you';
    const timeEl = card.querySelector('time');
    const createdAt = timeEl ? timeEl.getAttribute('datetime') : null;
    const age = (a.textContent || '').trim();

    let avatar = null;
    const images = [];
    for (const img of card.querySelectorAll('img')) {
      const src = img.currentSrc || img.src || '';
      if (!src || !src.startsWith('http')) continue;
      const alt = (img.alt || '').trim();
      if (/profile picture/i.test(alt) && !avatar) {
        avatar = src;
      } else if ((img.naturalWidth || 0) >= 80 || (img.width || 0) >= 80 || alt) {
        if (!images.some(x => x.src === src)) {
          images.push({ src, alt });
        }
      }
    }

    const rawLines = (card.innerText || '')
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean);

    let reposted = null;
    let lines = [...rawLines];
    if (lines.length && /reposted\s+/i.test(lines[0])) {
      reposted = lines.shift();
    }

    const handle = m[1];
    // Drop leading author/age/tag header lines.
    if (lines.length && lines[0] === handle) lines.shift();
    let tag = null;
    if (lines.length && lines[0] === age) {
      lines.shift();
    } else if (lines.length >= 2 && lines[1] === age) {
      tag = lines.shift();
      lines.shift();
    } else if (lines.length && /^\d+[smhdwy]$/.test(lines[0])) {
      lines.shift();
    }

    // Pop trailing engagement counts.
    const counts = [];
    while (lines.length && /^\d+(?:\.\d+)?[KMB]?$/.test(lines[lines.length - 1]) && counts.length < 3) {
      counts.unshift(lines.pop());
    }
    let threadPart = null;
    if (lines.length >= 3 && lines[lines.length - 2] === '/' && /^\d+$/.test(lines[lines.length - 3]) && /^\d+$/.test(lines[lines.length - 1])) {
      threadPart = `${lines[lines.length - 3]}/${lines[lines.length - 1]}`;
      lines = lines.slice(0, -3);
    }
    lines = lines.filter(l => l !== 'Translate' && l !== 'Reply' && l !== 'Follow');

    let stats = {};
    if (counts.length === 3) {
      stats = { likes: counts[0], replies: counts[1], reposts: counts[2] };
    } else if (counts.length) {
      stats = { counts };
    }

    posts.push({
      handle: `@${handle}`,
      author: handle,
      age,
      createdAt,
      feed,
      url,
      avatar,
      images: images.slice(0, 4),
      reposted,
      tag,
      threadPart,
      stats,
      text: lines.join('\n').trim(),
    });
  }
  return { account, url: location.href, title: document.title, count: posts.length, posts };
})())"""

THREADS_SCROLL_JS = r"""JSON.stringify((() => {
  const beforeY = window.scrollY;
  const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  // Also scroll any tall inner scrollable column container on Threads desktop.
  let scrolledInner = 0;
  for (const el of document.querySelectorAll('div')) {
    const s = getComputedStyle(el);
    if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 200) {
      const b = el.scrollTop;
      el.scrollTop = b + 1600;
      if (el.scrollTop > b) scrolledInner++;
    }
  }
  window.scrollBy(0, 1600);
  return { beforeY, afterY: window.scrollY, maxScroll, scrolledInner, articles: document.querySelectorAll('a[href*="/post/"]').length };
})())"""


def _now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def _parse_iso_epoch(raw: str | None) -> float | None:
    if not raw:
        return None
    try:
        return dt.datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _parse_age_seconds(age: str | None) -> int | None:
    if not age:
        return None
    m = AGE_RE.match(age.strip())
    if not m:
        return None
    n = int(m.group(1))
    return n * {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800, "y": 31536000}[m.group(2)]


def _post_id(source: str, post: dict[str, Any]) -> str:
    url = str(post.get("url") or "").strip()
    if url:
        return f"{source}:{url}"
    handle = str(post.get("handle") or "").strip().lower()
    text = str(post.get("text") or "").strip()
    quoted = str((post.get("quoted") or {}).get("text") or "").strip()
    digest = hashlib.sha256(f"{source}|{handle}|{text[:240]}|{quoted[:120]}".encode("utf-8")).hexdigest()[:16]
    return f"{source}:{handle}:{digest}"


def _encode_cursor(sort_key: float, post_id: str) -> str:
    return f"{sort_key:.6f}|{post_id}"


def _decode_cursor(raw: str | None) -> tuple[float, str] | None:
    if not raw or "|" not in raw:
        return None
    sk, pid = raw.split("|", 1)
    try:
        return float(sk), pid
    except ValueError:
        return None


class EventBroker:
    """Thread-safe Server-Sent Events pub/sub broker."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._clients: list[queue.Queue[tuple[str, str]]] = []

    def subscribe(self) -> queue.Queue[tuple[str, str]]:
        q: queue.Queue[tuple[str, str]] = queue.Queue(maxsize=64)
        with self._lock:
            self._clients.append(q)
        return q

    def unsubscribe(self, q: queue.Queue[tuple[str, str]]) -> None:
        with self._lock:
            if q in self._clients:
                self._clients.remove(q)

    def publish(self, event: str, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False)
        with self._lock:
            dead: list[queue.Queue[tuple[str, str]]] = []
            for q in self._clients:
                try:
                    q.put_nowait((event, data))
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self._clients.remove(q)


class WarmThreadsTab:
    """Maintains one persistent headless Threads tab for fast refreshes and scrolling."""

    def __init__(self, client: ft.SqClient) -> None:
        self._client = client
        self._lock = threading.Lock()
        self._tab_id: str | None = None

    def _ensure_tab_unlocked(self) -> str:
        if self._tab_id is not None:
            return self._tab_id
        opened = self._client.open_tab(ft.THREADS_HOME_URL, target="headless")
        tab_id = opened.get("tabId")
        if not tab_id:
            raise ft.SqError("headless open for Threads returned no tabId")
        self._tab_id = str(tab_id)
        return self._tab_id

    def _eval_json_unlocked(self, tab_id: str, js: str) -> Any:
        res = self._client.run_json(["eval", "--tab", tab_id, js], target="headless", strict=True)
        val = res.get("value")
        if isinstance(val, str):
            return json.loads(val)
        return val

    def _wait_for_posts_unlocked(self, tab_id: str, timeout_s: float = 12.0) -> None:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            try:
                cnt = self._client.run_json(
                    ["eval", "--tab", tab_id, "document.querySelectorAll('a[href*=\"/post/\"]').length"],
                    target="headless",
                    strict=True,
                ).get("value")
                if isinstance(cnt, (int, float)) and cnt > 0:
                    return
            except ft.SqError:
                return
            time.sleep(0.5)

    def _extract_unlocked(self, tab_id: str) -> dict[str, Any]:
        # Prefer rich structured JS extraction (avatars, photos, ISO createdAt, URLs).
        try:
            data = self._eval_json_unlocked(tab_id, THREADS_EXTRACT_JS)
            if isinstance(data, dict) and data.get("posts"):
                return {
                    "ok": True,
                    "target": "headless",
                    "reusedTab": True,
                    "tabId": tab_id,
                    "url": data.get("url") or ft.THREADS_HOME_URL,
                    "title": data.get("title") or "Home • Threads",
                    "account": f"@{str(data['account']).lstrip('@')}" if data.get("account") else None,
                    "posts": data["posts"],
                    "rich": True,
                }
        except (ft.SqError, json.JSONDecodeError, ValueError):
            pass

        # Fallback to snapshot parsing.
        snap = self._client.snapshot(tab_id, target="headless")
        err = ft._is_error_page(snap)
        if err:
            raise ft.SqError(f"threads on headless hit {err}")
        parsed = ft._parse_threads_snapshot(
            str(snap.get("text") or ""),
            snap.get("elements") if isinstance(snap.get("elements"), list) else None,
        )
        items: list[dict[str, Any]] = []
        for feed_name in ("for_you", "following"):
            for p in parsed["feeds"].get(feed_name) or []:
                item = dict(p)
                item["feed"] = feed_name
                item["author"] = str(p.get("handle") or "").lstrip("@")
                items.append(item)
        return {
            "ok": True,
            "target": "headless",
            "reusedTab": True,
            "tabId": tab_id,
            "url": snap.get("url") or ft.THREADS_HOME_URL,
            "title": snap.get("title") or "Home • Threads",
            "account": parsed.get("account"),
            "posts": items,
            "rich": False,
        }

    def fetch(self, *, reload_page: bool = False) -> dict[str, Any]:
        with self._lock:
            for attempt in range(2):
                reused_before = self._tab_id is not None
                try:
                    tab_id = self._ensure_tab_unlocked()
                    if reload_page and reused_before:
                        self._client.run_json(["eval", "--tab", tab_id, "location.reload(); true"], target="headless", strict=True)
                        time.sleep(1.2)
                        self._wait_for_posts_unlocked(tab_id, timeout_s=12.0)
                    elif not reused_before:
                        self._wait_for_posts_unlocked(tab_id, timeout_s=10.0)
                    out = self._extract_unlocked(tab_id)
                    out["reusedTab"] = reused_before
                    return out
                except ft.SqError as exc:
                    self._close_unlocked()
                    if attempt == 1:
                        return {"ok": False, "target": "headless", "error": str(exc)}
            return {"ok": False, "target": "headless", "error": "failed to fetch Threads"}

    def scroll_more(self) -> dict[str, Any]:
        with self._lock:
            try:
                reused_before = self._tab_id is not None
                tab_id = self._ensure_tab_unlocked()
                if not reused_before:
                    self._wait_for_posts_unlocked(tab_id, timeout_s=10.0)
                before_info = self._eval_json_unlocked(tab_id, THREADS_SCROLL_JS)
                time.sleep(1.8)
                out = self._extract_unlocked(tab_id)
                out["reusedTab"] = reused_before
                out["scrollInfo"] = before_info
                return out
            except (ft.SqError, json.JSONDecodeError, ValueError) as exc:
                self._close_unlocked()
                return {"ok": False, "target": "headless", "error": str(exc)}

    def _close_unlocked(self) -> None:
        if self._tab_id is not None:
            try:
                self._client.close_tab(self._tab_id, target="headless")
            except ft.SqError:
                pass
            self._tab_id = None

    def close(self) -> None:
        with self._lock:
            self._close_unlocked()


class TimelineStore:
    def __init__(
        self,
        *,
        sq_bin: str = "sq",
        identity: str | None = None,
        port: int | None = None,
        x_target: str = "auto",
        threads_target: str = "auto",
        allow_open_extension: bool = True,
        broker: EventBroker | None = None,
    ) -> None:
        self.client = ft.SqClient(sq_bin=sq_bin, identity=identity, port=port, timeout=45)
        self.x_target = x_target
        self.threads_target = threads_target
        self.allow_open_extension = allow_open_extension
        self.broker = broker or EventBroker()
        self.warm_threads = WarmThreadsTab(self.client)

        self._db_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._x_refresh_lock = threading.Lock()
        self._th_refresh_lock = threading.Lock()
        self._cached_x_tab_id: str | int | None = None
        self._fts_enabled = False

        self._meta: dict[str, Any] = {}
        self._last_fetched_at: str | None = None
        self._refreshing_sources: set[str] = set()
        self._last_refresh_error: str | None = None
        self._last_refresh_added: int = 0
        self._last_refresh_duration_ms: dict[str, int] = {}

        DATA_DIR.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._init_db()
        self._migrate_if_empty()

    def _init_db(self) -> None:
        with self._db_lock:
            self._conn.execute("PRAGMA journal_mode=WAL;")
            self._conn.execute("PRAGMA synchronous=NORMAL;")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS posts (
                    id TEXT PRIMARY KEY,
                    source TEXT NOT NULL,
                    feed TEXT NOT NULL,
                    author TEXT NOT NULL,
                    handle TEXT NOT NULL,
                    age TEXT,
                    created_at TEXT,
                    url TEXT,
                    text TEXT NOT NULL,
                    avatar TEXT,
                    images_json TEXT NOT NULL DEFAULT '[]',
                    stats_json TEXT NOT NULL DEFAULT '{}',
                    media_json TEXT NOT NULL DEFAULT '[]',
                    quoted_json TEXT,
                    reposted TEXT,
                    tag TEXT,
                    thread_part TEXT,
                    fetched_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    sort_key REAL NOT NULL
                )
                """
            )
            self._conn.execute("CREATE INDEX IF NOT EXISTS idx_posts_sort ON posts(sort_key DESC, id DESC)")
            self._conn.execute("CREATE INDEX IF NOT EXISTS idx_posts_src_sort ON posts(source, sort_key DESC, id DESC)")
            self._conn.execute("CREATE INDEX IF NOT EXISTS idx_posts_feed_sort ON posts(feed, sort_key DESC, id DESC)")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL
                )
                """
            )
            try:
                self._conn.execute(
                    """
                    CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts
                    USING fts5(id UNINDEXED, author, handle, text, tag, quoted_text)
                    """
                )
                self._fts_enabled = True
            except sqlite3.OperationalError:
                self._fts_enabled = False
            self._conn.commit()

            rows = self._conn.execute("SELECT key, value_json FROM meta").fetchall()
            for r in rows:
                try:
                    val = json.loads(r["value_json"])
                except json.JSONDecodeError:
                    continue
                if r["key"] == "_last_fetched_at":
                    self._last_fetched_at = val
                else:
                    self._meta[r["key"]] = val

    def _migrate_if_empty(self) -> None:
        with self._db_lock:
            count = int(self._conn.execute("SELECT COUNT(*) FROM posts").fetchone()[0])
        if count > 0:
            return

        if LEGACY_STORE_PATH.exists():
            try:
                raw = json.loads(LEGACY_STORE_PATH.read_text(encoding="utf-8"))
                fetched_at = str(raw.get("lastFetchedAt") or _now_iso())
                base_ts = _parse_iso_epoch(fetched_at) or time.time()
                items = list(raw.get("posts") or [])
                normalized = []
                for idx, p in enumerate(items):
                    n = dict(p)
                    n.setdefault("createdAt", None)
                    n.setdefault("avatar", None)
                    n.setdefault("images", [])
                    n.setdefault("sort_key", base_ts - idx * 0.001)
                    normalized.append(n)
                self._upsert_posts(normalized, raw.get("meta") or {}, fetched_at, publish=False)
                return
            except Exception:
                pass

        if SEED_PATH.exists():
            try:
                seed = json.loads(SEED_PATH.read_text(encoding="utf-8"))
                fetched_at = str(seed.get("fetchedAt") or _now_iso())
                base_ts = _parse_iso_epoch(fetched_at) or time.time()
                items: list[dict[str, Any]] = []
                meta: dict[str, Any] = {}
                sources = seed.get("sources") or {}
                if "x" in sources and sources["x"].get("ok"):
                    x = sources["x"]
                    meta["x"] = {
                        "ok": True,
                        "target": x.get("target"),
                        "reusedTab": x.get("reusedTab"),
                        "account": x.get("account"),
                        "newPostsQueued": x.get("newPostsQueued"),
                        "news": list(x.get("news") or []),
                        "fetchedAt": fetched_at,
                    }
                    for idx, p in enumerate(x.get("posts") or []):
                        items.append(self._make_record("x", "for_you", p, fetched_at, base_ts - idx * 0.001))
                if "threads" in sources and sources["threads"].get("ok"):
                    th = sources["threads"]
                    meta["threads"] = {
                        "ok": True,
                        "target": th.get("target"),
                        "reusedTab": th.get("reusedTab"),
                        "account": th.get("account"),
                        "fetchedAt": fetched_at,
                    }
                    order = 0
                    for feed_name in ("for_you", "following"):
                        for p in (th.get("feeds") or {}).get(feed_name) or []:
                            items.append(self._make_record("threads", feed_name, p, fetched_at, base_ts - order * 0.001 - 0.0005))
                            order += 1
                self._upsert_posts(items, meta, fetched_at, publish=False)
            except Exception:
                pass

    def _make_record(
        self,
        source: str,
        feed: str,
        p: dict[str, Any],
        fetched_at: str,
        sort_key: float,
    ) -> dict[str, Any]:
        handle = str(p.get("handle") or "")
        author = str(p.get("author") or handle.lstrip("@") or handle)
        return {
            "id": p.get("id") or _post_id(source, p),
            "source": source,
            "feed": feed,
            "author": author,
            "handle": handle,
            "age": p.get("age"),
            "createdAt": p.get("createdAt"),
            "url": p.get("url"),
            "text": str(p.get("text") or ""),
            "avatar": p.get("avatar"),
            "images": list(p.get("images") or []),
            "stats": dict(p.get("stats") or {}),
            "media": list(p.get("media") or []),
            "quoted": p.get("quoted"),
            "reposted": p.get("reposted"),
            "tag": p.get("tag"),
            "threadPart": p.get("threadPart"),
            "fetchedAt": fetched_at,
            "updatedAt": fetched_at,
            "sort_key": sort_key,
        }

    def _row_to_post(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "cursor": _encode_cursor(float(row["sort_key"]), str(row["id"])),
            "source": row["source"],
            "feed": row["feed"],
            "author": row["author"],
            "handle": row["handle"],
            "age": row["age"],
            "createdAt": row["created_at"],
            "url": row["url"],
            "text": row["text"],
            "avatar": row["avatar"],
            "images": json.loads(row["images_json"] or "[]"),
            "stats": json.loads(row["stats_json"] or "{}"),
            "media": json.loads(row["media_json"] or "[]"),
            "quoted": json.loads(row["quoted_json"]) if row["quoted_json"] else None,
            "reposted": row["reposted"],
            "tag": row["tag"],
            "threadPart": row["thread_part"],
            "fetchedAt": row["fetched_at"],
            "updatedAt": row["updated_at"],
        }

    def _min_sort_key(self, source: str) -> float:
        with self._db_lock:
            row = self._conn.execute("SELECT MIN(sort_key) AS m FROM posts WHERE source = ?", (source,)).fetchone()
            val = row["m"] if row else None
        return float(val) if val is not None else time.time()

    def _upsert_posts(
        self,
        records: list[dict[str, Any]],
        meta_updates: dict[str, Any],
        fetched_at: str,
        *,
        publish: bool = True,
        event_kind: str = "prepend",
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        inserted: list[dict[str, Any]] = []
        updated: list[dict[str, Any]] = []

        with self._db_lock:
            for k, v in meta_updates.items():
                if not v.get("ok") and k in self._meta:
                    prev = dict(self._meta[k])
                    prev["ok"] = False
                    prev["error"] = v.get("error")
                    prev["lastAttemptAt"] = fetched_at
                    self._meta[k] = prev
                else:
                    self._meta[k] = v
                self._conn.execute(
                    "INSERT OR REPLACE INTO meta(key, value_json) VALUES (?, ?)",
                    (k, json.dumps(self._meta[k], ensure_ascii=False)),
                )

            if any(v.get("ok") for v in meta_updates.values()):
                self._last_fetched_at = fetched_at
                self._conn.execute(
                    "INSERT OR REPLACE INTO meta(key, value_json) VALUES (?, ?)",
                    ("_last_fetched_at", json.dumps(self._last_fetched_at)),
                )

            for rec in records:
                existing = self._conn.execute(
                    "SELECT id, stats_json, age, url, avatar, images_json, created_at, sort_key FROM posts WHERE id = ?",
                    (rec["id"],),
                ).fetchone()
                if existing is None:
                    self._conn.execute(
                        """
                        INSERT INTO posts(
                            id, source, feed, author, handle, age, created_at, url, text,
                            avatar, images_json, stats_json, media_json, quoted_json,
                            reposted, tag, thread_part, fetched_at, updated_at, sort_key
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            rec["id"],
                            rec["source"],
                            rec["feed"],
                            rec["author"],
                            rec["handle"],
                            rec.get("age"),
                            rec.get("createdAt"),
                            rec.get("url"),
                            rec.get("text") or "",
                            rec.get("avatar"),
                            json.dumps(rec.get("images") or [], ensure_ascii=False),
                            json.dumps(rec.get("stats") or {}, ensure_ascii=False),
                            json.dumps(rec.get("media") or [], ensure_ascii=False),
                            json.dumps(rec["quoted"], ensure_ascii=False) if rec.get("quoted") else None,
                            rec.get("reposted"),
                            rec.get("tag"),
                            rec.get("threadPart"),
                            rec.get("fetchedAt") or fetched_at,
                            fetched_at,
                            float(rec["sort_key"]),
                        ),
                    )
                    if self._fts_enabled:
                        quoted_text = str((rec.get("quoted") or {}).get("text") or "")
                        self._conn.execute(
                            "INSERT INTO posts_fts(id, author, handle, text, tag, quoted_text) VALUES (?, ?, ?, ?, ?, ?)",
                            (rec["id"], rec["author"], rec["handle"], rec.get("text") or "", rec.get("tag") or "", quoted_text),
                        )
                    row = self._conn.execute("SELECT * FROM posts WHERE id = ?", (rec["id"],)).fetchone()
                    inserted.append(self._row_to_post(row))
                else:
                    new_stats_json = json.dumps(rec.get("stats") or {}, ensure_ascii=False) if rec.get("stats") else existing["stats_json"]
                    new_age = rec.get("age") or existing["age"]
                    new_url = rec.get("url") or existing["url"]
                    new_avatar = rec.get("avatar") or existing["avatar"]
                    new_images_json = json.dumps(rec.get("images") or [], ensure_ascii=False) if rec.get("images") else existing["images_json"]
                    new_created = rec.get("createdAt") or existing["created_at"]
                    changed = (
                        new_stats_json != existing["stats_json"]
                        or new_age != existing["age"]
                        or new_url != existing["url"]
                        or new_avatar != existing["avatar"]
                        or new_images_json != existing["images_json"]
                        or new_created != existing["created_at"]
                    )
                    if changed:
                        self._conn.execute(
                            """
                            UPDATE posts
                            SET stats_json = ?, age = ?, url = ?, avatar = ?, images_json = ?, created_at = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (new_stats_json, new_age, new_url, new_avatar, new_images_json, new_created, fetched_at, rec["id"]),
                        )
                        row = self._conn.execute("SELECT * FROM posts WHERE id = ?", (rec["id"],)).fetchone()
                        updated.append(self._row_to_post(row))

            # Trim oldest rows past MAX_STORED_POSTS.
            total = int(self._conn.execute("SELECT COUNT(*) FROM posts").fetchone()[0])
            if total > MAX_STORED_POSTS:
                drop_ids = [
                    r["id"]
                    for r in self._conn.execute(
                        "SELECT id FROM posts ORDER BY sort_key DESC, id DESC LIMIT -1 OFFSET ?",
                        (MAX_STORED_POSTS,),
                    ).fetchall()
                ]
                for did in drop_ids:
                    self._conn.execute("DELETE FROM posts WHERE id = ?", (did,))
                    if self._fts_enabled:
                        self._conn.execute("DELETE FROM posts_fts WHERE id = ?", (did,))
            self._conn.commit()

        if publish:
            if inserted:
                self.broker.publish(
                    "new_posts" if event_kind == "prepend" else "older_posts",
                    {"posts": inserted, "source": event_kind},
                )
            if updated:
                self.broker.publish("updated_posts", {"posts": updated})
            self.broker.publish("status", self.status())

        return inserted, updated

    def status(self) -> dict[str, Any]:
        with self._db_lock:
            rows = self._conn.execute("SELECT source, COUNT(*) AS c FROM posts GROUP BY source").fetchall()
            counts = {"all": 0, "x": 0, "threads": 0}
            for r in rows:
                counts[r["source"]] = int(r["c"])
                counts["all"] += int(r["c"])
        with self._state_lock:
            refreshing = bool(self._refreshing_sources)
            refresh_source = ",".join(sorted(self._refreshing_sources)) if refreshing else None
            return {
                "lastFetchedAt": self._last_fetched_at,
                "refreshing": refreshing,
                "refreshSource": refresh_source,
                "lastRefreshError": self._last_refresh_error,
                "lastRefreshAdded": self._last_refresh_added,
                "lastRefreshDurationMs": dict(self._last_refresh_duration_ms),
                "counts": counts,
                "meta": dict(self._meta),
            }

    def query_feed(
        self,
        *,
        source: str = "all",
        feed: str = "all",
        q: str = "",
        before: str | None = None,
        limit: int = 20,
    ) -> dict[str, Any]:
        safe_limit = max(1, min(100, limit))
        query = q.strip()
        cursor = _decode_cursor(before)

        where: list[str] = []
        params: list[Any] = []
        join_fts = False

        if source in ("x", "threads"):
            where.append("p.source = ?")
            params.append(source)
        if feed in ("for_you", "following"):
            where.append("p.feed = ?")
            params.append(feed)

        if query:
            if self._fts_enabled:
                safe_tokens = [f'"{tok.replace(chr(34), "")}"*' for tok in re.findall(r"[\w@._-]+", query)]
                if safe_tokens:
                    join_fts = True
                    where.append("posts_fts MATCH ?")
                    params.append(" AND ".join(safe_tokens))
            else:
                like = f"%{query.lower()}%"
                where.append("(lower(p.text) LIKE ? OR lower(p.author) LIKE ? OR lower(p.handle) LIKE ? OR lower(COALESCE(p.tag,'')) LIKE ?)")
                params.extend([like, like, like, like])

        count_sql = (
            "SELECT COUNT(*) FROM posts p JOIN posts_fts ON posts_fts.id = p.id"
            if join_fts
            else "SELECT COUNT(*) FROM posts p"
        )
        count_where = (" WHERE " + " AND ".join(where)) if where else ""

        page_where = list(where)
        page_params = list(params)
        if cursor is not None:
            page_where.append("(p.sort_key < ? OR (p.sort_key = ? AND p.id < ?))")
            page_params.extend([cursor[0], cursor[0], cursor[1]])

        sql = (
            "SELECT p.* FROM posts p JOIN posts_fts ON posts_fts.id = p.id"
            if join_fts
            else "SELECT p.* FROM posts p"
        )
        if page_where:
            sql += " WHERE " + " AND ".join(page_where)
        sql += " ORDER BY p.sort_key DESC, p.id DESC LIMIT ?"
        page_params.append(safe_limit + 1)

        with self._db_lock:
            try:
                total = int(self._conn.execute(count_sql + count_where, params).fetchone()[0])
                rows = self._conn.execute(sql, page_params).fetchall()
            except sqlite3.OperationalError:
                # Graceful fallback if FTS query syntax was rejected.
                like = f"%{query.lower()}%"
                fb_where = []
                fb_params: list[Any] = []
                if source in ("x", "threads"):
                    fb_where.append("source = ?")
                    fb_params.append(source)
                if feed in ("for_you", "following"):
                    fb_where.append("feed = ?")
                    fb_params.append(feed)
                fb_where.append("(lower(text) LIKE ? OR lower(author) LIKE ? OR lower(handle) LIKE ?)")
                fb_params.extend([like, like, like])
                total = int(self._conn.execute("SELECT COUNT(*) FROM posts WHERE " + " AND ".join(fb_where), fb_params).fetchone()[0])
                if cursor is not None:
                    fb_where.append("(sort_key < ? OR (sort_key = ? AND id < ?))")
                    fb_params.extend([cursor[0], cursor[0], cursor[1]])
                rows = self._conn.execute(
                    "SELECT * FROM posts WHERE " + " AND ".join(fb_where) + " ORDER BY sort_key DESC, id DESC LIMIT ?",
                    [*fb_params, safe_limit + 1],
                ).fetchall()

        has_more = len(rows) > safe_limit
        items = [self._row_to_post(r) for r in rows[:safe_limit]]
        next_cursor = items[-1]["cursor"] if (items and has_more) else None
        return {
            "items": items,
            "total": total,
            "hasMore": has_more,
            "nextCursor": next_cursor,
            "status": self.status(),
        }

    def _fetch_x(self) -> dict[str, Any]:
        started = time.monotonic()
        with self._state_lock:
            self._refreshing_sources.add("x")
        self.broker.publish("status", self.status())
        try:
            # Fast path: reuse cached X extension tabId directly (~10-350ms).
            if self.x_target in ("auto", "extension") and self._cached_x_tab_id is not None:
                try:
                    snap = self.client.snapshot(self._cached_x_tab_id, target="extension")
                    if not ft._is_error_page(snap):
                        parsed = ft._parse_x_snapshot(str(snap.get("text") or ""))
                        res = {
                            "ok": True,
                            "target": "extension",
                            "reusedTab": True,
                            "tabId": self._cached_x_tab_id,
                            "url": snap.get("url") or ft.X_HOME_URL,
                            "title": snap.get("title") or "Home / X",
                            **parsed,
                        }
                        self._commit_x_result(res, started)
                        return res
                except ft.SqError:
                    self._cached_x_tab_id = None

            status = self.client.status()
            has_headless = any(bool(b.get("running")) for b in (status.get("browsers") or []))
            has_extension = any(c.get("clientKind") == "extension" for c in (status.get("clients") or []))
            res = ft.fetch_source(
                self.client,
                source_name="x",
                url=ft.X_HOME_URL,
                mode=self.x_target,
                url_matcher=ft._is_x_home_url,
                reuse_existing=True,
                allow_open_extension=self.allow_open_extension,
                has_extension=has_extension,
                has_headless=has_headless,
            )
            if res.get("ok") and res.get("target") == "extension" and res.get("reusedTab"):
                self._cached_x_tab_id = res.get("tabId")
            self._commit_x_result(res, started)
            return res
        finally:
            with self._state_lock:
                self._refreshing_sources.discard("x")
            self.broker.publish("status", self.status())

    def _commit_x_result(self, res: dict[str, Any], started: float) -> None:
        fetched_at = _now_iso()
        base_ts = time.time()
        dur_ms = int((time.monotonic() - started) * 1000)
        meta = {
            "x": {
                "ok": bool(res.get("ok")),
                "target": res.get("target"),
                "reusedTab": res.get("reusedTab"),
                "account": res.get("account"),
                "newPostsQueued": res.get("newPostsQueued"),
                "news": list(res.get("news") or []),
                "error": res.get("error"),
                "fetchedAt": fetched_at,
                "durationMs": dur_ms,
            }
        }
        records = []
        if res.get("ok"):
            for idx, p in enumerate(res.get("posts") or []):
                records.append(self._make_record("x", "for_you", p, fetched_at, base_ts - idx * 0.001))
        inserted, _ = self._upsert_posts(records, meta, fetched_at, publish=True, event_kind="prepend")
        with self._state_lock:
            self._last_refresh_duration_ms["x"] = dur_ms
            if res.get("ok"):
                self._last_refresh_added = len(inserted)
                self._last_refresh_error = None
            else:
                self._last_refresh_error = f"x: {res.get('error')}"

    def _fetch_threads(self, *, reload_page: bool = False) -> dict[str, Any]:
        started = time.monotonic()
        with self._state_lock:
            self._refreshing_sources.add("threads")
        self.broker.publish("status", self.status())
        try:
            if self.threads_target in ("auto", "headless"):
                res = self.warm_threads.fetch(reload_page=reload_page)
                if not res.get("ok") and self.threads_target == "auto":
                    status = self.client.status()
                    has_extension = any(c.get("clientKind") == "extension" for c in (status.get("clients") or []))
                    if has_extension:
                        res = ft.fetch_source(
                            self.client,
                            source_name="threads",
                            url=ft.THREADS_HOME_URL,
                            mode="extension",
                            url_matcher=ft._is_threads_home_url,
                            reuse_existing=True,
                            allow_open_extension=self.allow_open_extension,
                            has_extension=has_extension,
                            has_headless=False,
                        )
            else:
                status = self.client.status()
                has_extension = any(c.get("clientKind") == "extension" for c in (status.get("clients") or []))
                res = ft.fetch_source(
                    self.client,
                    source_name="threads",
                    url=ft.THREADS_HOME_URL,
                    mode="extension",
                    url_matcher=ft._is_threads_home_url,
                    reuse_existing=True,
                    allow_open_extension=self.allow_open_extension,
                    has_extension=has_extension,
                    has_headless=False,
                )
            self._commit_threads_result(res, started, append_older=False)
            return res
        finally:
            with self._state_lock:
                self._refreshing_sources.discard("threads")
            self.broker.publish("status", self.status())

    def scroll_more_threads(self) -> dict[str, Any]:
        if not self._th_refresh_lock.acquire(blocking=False):
            return {"ok": False, "error": "Threads refresh already in progress"}
        started = time.monotonic()
        with self._state_lock:
            self._refreshing_sources.add("threads")
        self.broker.publish("status", self.status())
        try:
            res = self.warm_threads.scroll_more()
            inserted, _ = self._commit_threads_result(res, started, append_older=True)
            return {
                "ok": bool(res.get("ok")),
                "added": len(inserted),
                "posts": inserted,
                "error": res.get("error"),
                "durationMs": int((time.monotonic() - started) * 1000),
                "scrollInfo": res.get("scrollInfo"),
                "status": self.status(),
            }
        finally:
            with self._state_lock:
                self._refreshing_sources.discard("threads")
            self._th_refresh_lock.release()
            self.broker.publish("status", self.status())

    def _commit_threads_result(
        self,
        res: dict[str, Any],
        started: float,
        *,
        append_older: bool,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        fetched_at = _now_iso()
        dur_ms = int((time.monotonic() - started) * 1000)
        meta = {
            "threads": {
                "ok": bool(res.get("ok")),
                "target": res.get("target"),
                "reusedTab": res.get("reusedTab"),
                "account": res.get("account"),
                "rich": bool(res.get("rich")),
                "error": res.get("error"),
                "fetchedAt": fetched_at,
                "durationMs": dur_ms,
            }
        }
        records = []
        if res.get("ok"):
            raw_posts = list(res.get("posts") or [])
            if append_older:
                anchor = self._min_sort_key("threads") - 1.0
                for idx, p in enumerate(raw_posts):
                    feed_name = str(p.get("feed") or "for_you")
                    records.append(self._make_record("threads", feed_name, p, fetched_at, anchor - idx * 0.01))
            else:
                base_ts = time.time()
                for idx, p in enumerate(raw_posts):
                    feed_name = str(p.get("feed") or "for_you")
                    records.append(self._make_record("threads", feed_name, p, fetched_at, base_ts - idx * 0.001 - 0.0002))
        inserted, updated = self._upsert_posts(
            records,
            meta,
            fetched_at,
            publish=True,
            event_kind="older" if append_older else "prepend",
        )
        with self._state_lock:
            self._last_refresh_duration_ms["threads"] = dur_ms
            if res.get("ok"):
                self._last_refresh_added = len(inserted)
                self._last_refresh_error = None
            else:
                self._last_refresh_error = f"threads: {res.get('error')}"
        return inserted, updated

    def refresh(
        self,
        source: str = "both",
        *,
        wait: bool = False,
        reload_threads: bool = False,
    ) -> tuple[bool, dict[str, Any]]:
        if source not in ("both", "x", "threads"):
            source = "both"

        want_x = source in ("both", "x")
        want_th = source in ("both", "threads")

        got_x = self._x_refresh_lock.acquire(blocking=False) if want_x else False
        got_th = self._th_refresh_lock.acquire(blocking=False) if want_th else False

        if not got_x and not got_th:
            return False, self.status()

        def run() -> None:
            try:
                tasks = []
                with ThreadPoolExecutor(max_workers=2) as pool:
                    if got_x:
                        tasks.append(pool.submit(self._fetch_x))
                    if got_th:
                        tasks.append(pool.submit(self._fetch_threads, reload_page=reload_threads))
                    for fut in tasks:
                        try:
                            fut.result()
                        except Exception as exc:
                            with self._state_lock:
                                self._last_refresh_error = str(exc)
            finally:
                if got_x:
                    self._x_refresh_lock.release()
                if got_th:
                    self._th_refresh_lock.release()

        if wait:
            run()
            return True, self.status()

        threading.Thread(target=run, daemon=True).start()
        return True, self.status()

    def close(self) -> None:
        self.warm_threads.close()
        with self._db_lock:
            self._conn.close()


def _start_background_poller(
    store: TimelineStore,
    stop_event: threading.Event,
    x_interval: int,
    threads_interval: int,
) -> None:
    def loop(source: str, interval: int) -> None:
        if interval <= 0:
            return
        # Slight initial delay so startup stays instant.
        if stop_event.wait(min(interval, 4 if source == "x" else 8)):
            return
        while not stop_event.is_set():
            store.refresh(source, wait=False, reload_threads=False)
            if stop_event.wait(interval):
                return

    if x_interval > 0:
        threading.Thread(target=loop, args=("x", x_interval), daemon=True).start()
    if threads_interval > 0:
        threading.Thread(target=loop, args=("threads", threads_interval), daemon=True).start()


def make_handler(store: TimelineStore, broker: EventBroker) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            print(f"[{dt.datetime.now().strftime('%H:%M:%S')}] {format % args}", flush=True)

        def _send_json(self, code: int, data: dict[str, Any], *, head_only: bool = False) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            if not head_only:
                self.wfile.write(body)

        def _send_static(self, rel_path: str, *, head_only: bool = False) -> None:
            clean = rel_path.lstrip("/") or "index.html"
            target = (STATIC_DIR / clean).resolve()
            if not str(target).startswith(str(STATIC_DIR.resolve())) or not target.is_file():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"}, head_only=head_only)
                return
            body = target.read_bytes()
            etag = '"' + hashlib.sha256(body).hexdigest()[:16] + '"'
            if self.headers.get("If-None-Match") == etag:
                self.send_response(HTTPStatus.NOT_MODIFIED)
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "public, max-age=0, must-revalidate")
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                return
            mime, _ = mimetypes.guess_type(str(target))
            ct = (
                f"{mime}; charset=utf-8"
                if mime and (mime.startswith("text/") or mime == "application/javascript")
                else (mime or "application/octet-stream")
            )
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ct)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "public, max-age=0, must-revalidate")
            self.send_header("Connection", "close")
            self.end_headers()
            if not head_only:
                self.wfile.write(body)

        def _handle_sse(self) -> None:
            q = broker.subscribe()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            try:
                init = json.dumps(store.status(), ensure_ascii=False)
                self.wfile.write(f"event: status\ndata: {init}\n\n".encode("utf-8"))
                self.wfile.flush()
                while True:
                    try:
                        event, data = q.get(timeout=15)
                        msg = f"event: {event}\ndata: {data}\n\n".encode("utf-8")
                    except queue.Empty:
                        msg = b": keepalive\n\n"
                    self.wfile.write(msg)
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                broker.unsubscribe(q)

        def _serve_get(self, *, head_only: bool) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if path == "/api/events" and not head_only:
                self._handle_sse()
                return
            if path == "/api/status":
                self._send_json(HTTPStatus.OK, store.status(), head_only=head_only)
                return
            if path == "/api/feed":
                source = (qs.get("source", ["all"])[0] or "all").lower()
                feed = (qs.get("feed", ["all"])[0] or "all").lower()
                q = qs.get("q", [""])[0] or ""
                before = qs.get("before", [None])[0]
                try:
                    limit = int(qs.get("limit", ["20"])[0])
                except ValueError:
                    limit = 20
                self._send_json(
                    HTTPStatus.OK,
                    store.query_feed(source=source, feed=feed, q=q, before=before, limit=limit),
                    head_only=head_only,
                )
                return
            if path in ("/", "/index.html"):
                self._send_static("index.html", head_only=head_only)
                return
            if path.startswith("/static/"):
                self._send_static(path[len("/static/") :], head_only=head_only)
                return
            self._send_static(path, head_only=head_only)

        def do_GET(self) -> None:  # noqa: N802
            self._serve_get(head_only=False)

        def do_HEAD(self) -> None:  # noqa: N802
            self._serve_get(head_only=True)

        def do_POST(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(min(length, 65536)) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8") or "{}")
            except json.JSONDecodeError:
                body = {}

            if parsed.path == "/api/refresh":
                source = str(body.get("source") or "both").lower()
                wait = qs.get("wait", ["0"])[0] in ("1", "true", "yes")
                reload_threads = bool(body.get("reload", True))
                started, st = store.refresh(source=source, wait=wait, reload_threads=reload_threads)
                code = HTTPStatus.OK if wait else (HTTPStatus.ACCEPTED if started else HTTPStatus.CONFLICT)
                self._send_json(code, {"started": started, "status": st})
                return

            if parsed.path == "/api/more":
                result = store.scroll_more_threads()
                self._send_json(HTTPStatus.OK if result.get("ok") else HTTPStatus.BAD_GATEWAY, result)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    return Handler


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Live X & Threads timeline reader backed by `sq`.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--sq-bin", default="sq")
    parser.add_argument("--sq-port", type=int, default=None)
    parser.add_argument("--identity", default=None)
    parser.add_argument("--x-target", choices=("auto", "headless", "extension"), default="auto")
    parser.add_argument("--threads-target", choices=("auto", "headless", "extension"), default="auto")
    parser.add_argument("--no-open-extension", action="store_true")
    parser.add_argument("--x-interval", type=int, default=20, help="Seconds between live X polls (0 disables).")
    parser.add_argument("--threads-interval", type=int, default=60, help="Seconds between warm Threads polls (0 disables).")
    parser.add_argument("--no-auto-refresh", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    broker = EventBroker()
    store = TimelineStore(
        sq_bin=args.sq_bin,
        identity=args.identity,
        port=args.sq_port,
        x_target=args.x_target,
        threads_target=args.threads_target,
        allow_open_extension=not args.no_open_extension,
        broker=broker,
    )
    atexit.register(store.close)

    stop_event = threading.Event()
    if not args.no_auto_refresh:
        _start_background_poller(store, stop_event, args.x_interval, args.threads_interval)

    server = ThreadingHTTPServer((args.host, args.port), make_handler(store, broker))
    print(f"Live timeline reader running at http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.", flush=True)
    finally:
        stop_event.set()
        server.server_close()
        store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
