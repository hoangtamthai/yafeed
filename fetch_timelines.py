#!/usr/bin/env python3
"""Programmatically fetch X and Threads timelines via Executor Browse (`sq`).

Strategy:
- Threads (`https://www.threads.com/`): tries `sq --target headless --strict` first
  using synced cookies/storage; optionally falls back to `extension` if headless
  is unavailable or unauthenticated.
- X (`https://x.com/home`): reuses an existing `x.com/home` tab on `extension`
  read-only (without closing or navigating it) when available, because X often
  returns HTTP 403 to server-side headless Chromium. Falls back to `headless`
  (or opens and closes a temporary `extension` tab) based on `--x-target`.

Only tabs opened by this script are closed (in a `finally` block). User tabs
are never navigated or closed.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

X_HOME_URL = "https://x.com/home"
THREADS_HOME_URL = "https://www.threads.com/"

X_COUNT_RE = re.compile(r"^\d+(?:\.\d+)?[KMB]?$")
X_AGE_RE = re.compile(r"^(?:\d+[smhdwy]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+(?:,\s*\d{4})?)$")
X_HANDLE_RE = re.compile(r"^@[A-Za-z0-9_]{1,30}$")
X_QUEUED_RE = re.compile(r"^Show\s+(\d+)\s+posts?$", re.IGNORECASE)
X_MEDIA_RE = re.compile(r"^(?:\d{2}:\d{2}(?:\s*/\s*\d{2}:\d{2})?|GIF|Ad|Promoted)$")

THREADS_POST_HREF_RE = re.compile(r"^/@([A-Za-z0-9._]+)/post/([A-Za-z0-9_-]+)$")
THREADS_REPOST_RE = re.compile(r"^([A-Za-z0-9._]+)\s+reposted\s+.+$")
THREADS_AGE_RE = re.compile(r"^(?:\d+[smhdwy]|\d{2}/\d{2}/\d{2,4}|\d{4}-\d{2}-\d{2})$")


class SqError(RuntimeError):
    """Raised when an `sq` command fails."""


class SqClient:
    def __init__(
        self,
        sq_bin: str = "sq",
        identity: str | None = None,
        port: int | None = None,
        timeout: int = 45,
    ) -> None:
        self.sq_bin = sq_bin
        self.identity = identity
        self.port = port
        self.timeout = timeout

    def _base_args(self, target: str | None = None, strict: bool = False) -> list[str]:
        args = [self.sq_bin]
        if self.port is not None:
            args += ["--port", str(self.port)]
        if self.identity:
            args += ["--identity", self.identity]
        if target:
            args += ["--target", target]
        if strict:
            args.append("--strict")
        return args

    def run_json(
        self,
        subcmd: list[str],
        *,
        target: str | None = None,
        strict: bool = False,
    ) -> dict[str, Any]:
        cmd = [*self._base_args(target=target, strict=strict), *subcmd]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=self.timeout,
                check=False,
            )
        except FileNotFoundError as exc:
            raise SqError(f"`{self.sq_bin}` not found on PATH") from exc
        except subprocess.TimeoutExpired as exc:
            raise SqError(f"`{' '.join(cmd)}` timed out after {self.timeout}s") from exc

        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()
        if proc.returncode != 0:
            detail = stderr or stdout or f"exit code {proc.returncode}"
            raise SqError(f"`{' '.join(cmd)}` failed: {detail}")

        if not stdout:
            raise SqError(f"`{' '.join(cmd)}` returned empty output")
        try:
            return json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise SqError(f"`{' '.join(cmd)}` returned non-JSON: {stdout[:200]}") from exc

    def status(self) -> dict[str, Any]:
        return self.run_json(["status"])

    def tabs(self, target: str) -> list[dict[str, Any]]:
        data = self.run_json(["tabs"], target=target, strict=True)
        return list(data.get("tabs") or [])

    def open_tab(self, url: str, target: str) -> dict[str, Any]:
        return self.run_json(["open", url], target=target, strict=True)

    def snapshot(self, tab_id: str | int, target: str) -> dict[str, Any]:
        return self.run_json(["snapshot", "--tab", str(tab_id)], target=target, strict=True)

    def close_tab(self, tab_id: str | int, target: str) -> dict[str, Any]:
        return self.run_json(["close-tab", str(tab_id)], target=target, strict=True)


def _is_x_home_url(url: str) -> bool:
    clean = url.split("#", 1)[0].split("?", 1)[0].rstrip("/")
    return clean in ("https://x.com/home", "https://twitter.com/home")


def _is_threads_home_url(url: str) -> bool:
    clean = url.split("#", 1)[0].split("?", 1)[0].rstrip("/")
    return clean in (
        "https://www.threads.com",
        "https://threads.com",
        "https://www.threads.net",
        "https://threads.net",
    )


def _is_error_page(snap: dict[str, Any]) -> str | None:
    url = str(snap.get("url") or "")
    text = str(snap.get("text") or "")
    if url.startswith("chrome-error://"):
        if "HTTP ERROR 403" in text or "Access to" in text:
            return "HTTP 403 (access denied)"
        return f"browser error page ({url})"
    if "Access to x.com was denied" in text:
        return "HTTP 403 (Access to x.com was denied)"
    return None


def _parse_x_snapshot(text: str) -> dict[str, Any]:
    lines = [ln.strip() for ln in text.splitlines()]
    non_empty = [ln for ln in lines if ln]

    account: str | None = None
    for ln in non_empty[:40]:
        if X_HANDLE_RE.match(ln):
            account = ln
            break

    # Slice the timeline section between "Your Home Timeline" and sidebar footer.
    start_idx = 0
    for i, ln in enumerate(non_empty):
        if ln == "Your Home Timeline":
            start_idx = i + 1
            break

    end_markers = {"Subscribe to Premium", "Today’s News", "Today's News", "What’s happening", "What's happening", "Who to follow"}
    end_idx = len(non_empty)
    for i in range(start_idx, len(non_empty)):
        if non_empty[i] in end_markers:
            end_idx = i
            break

    queued: int | None = None
    body = non_empty[start_idx:end_idx]
    if body:
        m = X_QUEUED_RE.match(body[0])
        if m:
            queued = int(m.group(1))
            body = body[1:]

    # Identify post start indices: line[i+1] is @handle and line[i+2] is age.
    # Handles quoted tweets by attaching them to the enclosing post when no
    # stats block preceded them.
    raw_entries: list[dict[str, Any]] = []
    i = 0
    while i < len(body):
        if (
            i + 2 < len(body)
            and X_HANDLE_RE.match(body[i + 1])
            and X_AGE_RE.match(body[i + 2])
        ):
            author = body[i]
            handle = body[i + 1]
            age = body[i + 2]
            j = i + 3
            content_lines: list[str] = []
            while j < len(body):
                if (
                    j + 2 < len(body)
                    and X_HANDLE_RE.match(body[j + 1])
                    and X_AGE_RE.match(body[j + 2])
                ):
                    break
                content_lines.append(body[j])
                j += 1

            # Extract trailing engagement counts (usually 3: replies, reposts, likes).
            trailing_counts: list[str] = []
            while content_lines and X_COUNT_RE.match(content_lines[-1]) and len(trailing_counts) < 3:
                trailing_counts.append(content_lines.pop())
            trailing_counts.reverse()

            media_markers: list[str] = []
            while content_lines and X_MEDIA_RE.match(content_lines[-1]):
                media_markers.append(content_lines.pop())
            media_markers.reverse()

            stats: dict[str, str] | None = None
            if trailing_counts:
                stats = {}
                if len(trailing_counts) == 3:
                    stats = {
                        "replies": trailing_counts[0],
                        "reposts": trailing_counts[1],
                        "likes": trailing_counts[2],
                    }
                else:
                    stats = {"raw": trailing_counts}

            entry: dict[str, Any] = {
                "author": author,
                "handle": handle,
                "age": age,
                "text": "\n".join(content_lines).strip(),
                "stats": stats,
            }
            if media_markers:
                entry["media"] = media_markers
            raw_entries.append(entry)
            i = j
        else:
            i += 1

    # Collapse quoted tweets: an entry without stats followed by an entry with stats
    # belongs to the next entry as its parent post.
    posts: list[dict[str, Any]] = []
    idx = 0
    while idx < len(raw_entries):
        cur = raw_entries[idx]
        if (
            cur.get("stats") is None
            and idx + 1 < len(raw_entries)
            and raw_entries[idx + 1].get("stats") is not None
        ):
            quoted = dict(raw_entries[idx + 1])
            cur_copy = dict(cur)
            cur_copy["stats"] = quoted.pop("stats", None)
            if "media" in quoted and "media" not in cur_copy:
                cur_copy["media"] = quoted.pop("media")
            cur_copy["quoted"] = quoted
            posts.append(cur_copy)
            idx += 2
        else:
            posts.append(cur)
            idx += 1

    # Extract "Today's News" headlines if present.
    news: list[str] = []
    for marker in ("Today’s News", "Today's News"):
        if marker in non_empty:
            ni = non_empty.index(marker) + 1
            while ni < len(non_empty) and non_empty[ni] not in {"What’s happening", "What's happening", "Who to follow"}:
                if "·" not in non_empty[ni] and non_empty[ni] != "Show more":
                    news.append(non_empty[ni])
                ni += 1
            break

    return {
        "account": account,
        "newPostsQueued": queued,
        "posts": posts,
        "news": news,
    }


def _extract_threads_links(elements: list[dict[str, Any]] | None) -> list[dict[str, str]]:
    links: list[dict[str, str]] = []
    seen: set[str] = set()
    for el in elements or []:
        href = str(el.get("href") or "")
        m = THREADS_POST_HREF_RE.match(href)
        if m and href not in seen:
            seen.add(href)
            links.append(
                {
                    "handle": m.group(1),
                    "postId": m.group(2),
                    "url": f"https://www.threads.com{href}",
                    "age": str(el.get("name") or ""),
                }
            )
    return links


def _parse_threads_snapshot(
    text: str,
    elements: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    lines = [ln.replace("\xa0", " ").strip() for ln in text.splitlines()]
    non_empty = [ln for ln in lines if ln]

    account: str | None = None
    for el in elements or []:
        if el.get("name") == "Profile" and str(el.get("href") or "").startswith("/@"):
            account = str(el["href"]).lstrip("/")
            break

    links = _extract_threads_links(elements)
    link_by_handle: dict[str, list[dict[str, str]]] = {}
    for lk in links:
        link_by_handle.setdefault(lk["handle"], []).append(lk)

    known_handles = set(link_by_handle.keys())

    feeds: dict[str, list[dict[str, Any]]] = {"for_you": [], "following": []}
    current_feed = "for_you"

    # Trim header chrome before "For you" / composer.
    start_idx = 0
    for i, ln in enumerate(non_empty):
        if ln == "Post" and i > 0 and "What" in non_empty[i - 1]:
            start_idx = i + 1
            break
        if ln == "For you":
            start_idx = i + 1

    body = non_empty[start_idx:]

    def parse_section(section_lines: list[str]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        i = 0
        pending_repost: str | None = None
        while i < len(section_lines):
            ln = section_lines[i]
            rm = THREADS_REPOST_RE.match(ln)
            if rm:
                pending_repost = ln
                i += 1
                continue

            is_author = False
            age_offset = 0
            tag: str | None = None
            if i + 1 < len(section_lines) and THREADS_AGE_RE.match(section_lines[i + 1]):
                if not known_handles or ln in known_handles or re.match(r"^[A-Za-z0-9._]{2,30}$", ln):
                    is_author = True
                    age_offset = 1
            elif (
                i + 2 < len(section_lines)
                and THREADS_AGE_RE.match(section_lines[i + 2])
                and (ln in known_handles or (not known_handles and re.match(r"^[A-Za-z0-9._]{2,30}$", ln)))
            ):
                is_author = True
                tag = section_lines[i + 1]
                age_offset = 2

            if is_author:
                handle = ln
                age = section_lines[i + age_offset]
                j = i + age_offset + 1
                content: list[str] = []
                while j < len(section_lines):
                    nxt = section_lines[j]
                    if THREADS_REPOST_RE.match(nxt):
                        break
                    if j + 1 < len(section_lines) and THREADS_AGE_RE.match(section_lines[j + 1]):
                        if (nxt in known_handles) or (not known_handles and re.match(r"^[A-Za-z0-9._]{2,30}$", nxt)):
                            break
                    if (
                        j + 2 < len(section_lines)
                        and THREADS_AGE_RE.match(section_lines[j + 2])
                        and nxt in known_handles
                    ):
                        break
                    content.append(nxt)
                    j += 1

                counts: list[str] = []
                while content and X_COUNT_RE.match(content[-1]) and len(counts) < 3:
                    counts.append(content.pop())
                counts.reverse()

                thread_part: str | None = None
                # Collapse "1", "/", "2" thread-part indicators sitting just before counts.
                if (
                    len(content) >= 3
                    and content[-2] == "/"
                    and content[-3].isdigit()
                    and content[-1].isdigit()
                ):
                    thread_part = f"{content[-3]}/{content[-1]}"
                    content = content[:-3]
                elif content and re.match(r"^\d+\s*/\s*\d+$", content[-1]):
                    thread_part = re.sub(r"\s+", "", content.pop())

                content = [c for c in content if c not in {"Translate", "Reply"}]

                url: str | None = None
                if link_by_handle.get(handle):
                    url = link_by_handle[handle].pop(0)["url"]

                post: dict[str, Any] = {
                    "handle": f"@{handle}",
                    "age": age,
                    "url": url,
                    "text": "\n".join(content).strip(),
                }
                if pending_repost:
                    post["reposted"] = pending_repost
                    pending_repost = None
                if tag:
                    post["tag"] = tag
                if thread_part:
                    post["threadPart"] = thread_part
                if counts:
                    if len(counts) == 3:
                        post["stats"] = {
                            "likes": counts[0],
                            "replies": counts[1],
                            "reposts": counts[2],
                        }
                    else:
                        post["stats"] = {"counts": counts}
                out.append(post)
                i = j
            else:
                i += 1
        return out

    if "Following" in body:
        split_idx = body.index("Following")
        feeds["for_you"] = parse_section(body[:split_idx])
        feeds["following"] = parse_section(body[split_idx + 1 :])
    else:
        feeds[current_feed] = parse_section(body)

    combined = [*feeds["for_you"], *feeds["following"]]
    return {
        "account": account,
        "feeds": feeds,
        "posts": combined,
        "postLinks": links,
    }


def _find_extension_tab(
    client: SqClient,
    matcher: Any,
) -> dict[str, Any] | None:
    tabs = client.tabs("extension")
    for tab in tabs:
        if matcher(str(tab.get("url") or "")):
            return tab
    return None


def _fetch_from_target(
    client: SqClient,
    *,
    source_name: str,
    url: str,
    target: str,
    url_matcher: Any,
    reuse_existing: bool,
    allow_open_extension: bool,
) -> dict[str, Any]:
    reused = False
    opened_tab_id: str | int | None = None
    tab_id: str | int | None = None

    try:
        if target == "extension" and reuse_existing:
            existing = _find_extension_tab(client, url_matcher)
            if existing is not None:
                tab_id = existing["tabId"]
                reused = True

        if tab_id is None:
            if target == "extension" and not allow_open_extension:
                raise SqError(f"no existing {source_name} tab on extension and --no-open-extension is set")
            opened = client.open_tab(url, target=target)
            tab_id = opened.get("tabId")
            if tab_id is None:
                raise SqError(f"`sq open {url}` on {target} returned no tabId")
            opened_tab_id = tab_id

        snap = client.snapshot(tab_id, target=target)
        err = _is_error_page(snap)
        if err:
            raise SqError(f"{source_name} on {target} hit {err}")

        raw_text = str(snap.get("text") or "")
        elements = snap.get("elements") if isinstance(snap.get("elements"), list) else None

        result: dict[str, Any] = {
            "ok": True,
            "target": target,
            "reusedTab": reused,
            "tabId": tab_id,
            "url": snap.get("url") or url,
            "title": snap.get("title") or "",
        }
        if source_name == "x":
            result.update(_parse_x_snapshot(raw_text))
        else:
            result.update(_parse_threads_snapshot(raw_text, elements))
        result["rawText"] = raw_text
        return result
    finally:
        if opened_tab_id is not None:
            try:
                client.close_tab(opened_tab_id, target=target)
            except SqError as exc:
                print(
                    f"warning: failed to close temporary {source_name} tab {opened_tab_id} on {target}: {exc}",
                    file=sys.stderr,
                )


def fetch_source(
    client: SqClient,
    *,
    source_name: str,
    url: str,
    mode: str,
    url_matcher: Any,
    reuse_existing: bool,
    allow_open_extension: bool,
    has_extension: bool,
    has_headless: bool,
) -> dict[str, Any]:
    attempts: list[str] = []
    if mode == "headless":
        order = ["headless"]
    elif mode == "extension":
        order = ["extension"]
    elif source_name == "threads":
        order = [t for t in ("headless", "extension") if (t == "headless" and has_headless) or (t == "extension" and has_extension)]
    else:
        # X frequently blocks server-side headless Chromium with HTTP 403, so prefer
        # an existing extension tab first, then headless, then opening a new extension tab.
        order = []
        if has_extension and reuse_existing:
            try:
                if _find_extension_tab(client, url_matcher) is not None:
                    order.append("extension")
            except SqError as exc:
                attempts.append(f"extension tab lookup: {exc}")
        if has_headless:
            order.append("headless")
        if has_extension and "extension" not in order:
            order.append("extension")

    if not order:
        return {
            "ok": False,
            "error": f"no available sq target for {source_name} (mode={mode}, headless={has_headless}, extension={has_extension})",
            "attempts": attempts,
        }

    for target in order:
        try:
            res = _fetch_from_target(
                client,
                source_name=source_name,
                url=url,
                target=target,
                url_matcher=url_matcher,
                reuse_existing=reuse_existing,
                allow_open_extension=allow_open_extension,
            )
            if attempts:
                res["attempts"] = attempts
            return res
        except SqError as exc:
            attempts.append(f"{target}: {exc}")

    return {
        "ok": False,
        "error": "; ".join(attempts),
        "attempts": attempts,
    }


def render_markdown(payload: dict[str, Any]) -> str:
    lines = [f"# Timelines ({payload['fetchedAt']})", ""]
    sources = payload.get("sources") or {}

    if "x" in sources:
        x = sources["x"]
        lines.append("## X")
        if not x.get("ok"):
            lines.append(f"- Error: {x.get('error')}")
        else:
            meta = f"target=`{x['target']}`, reused={x['reusedTab']}"
            if x.get("account"):
                meta += f", account=`{x['account']}`"
            if x.get("newPostsQueued") is not None:
                meta += f", queued={x['newPostsQueued']}"
            lines.append(f"- Status: ok ({meta})")
            for idx, p in enumerate(x.get("posts") or [], 1):
                stats = p.get("stats") or {}
                stat_str = ""
                if "replies" in stats:
                    stat_str = f" · {stats['replies']}/{stats['reposts']}/{stats['likes']}"
                text = (p.get("text") or "").replace("\n", " / ")
                lines.append(f"{idx}. **{p['author']}** (`{p['handle']}`, {p['age']}){stat_str}: {text}")
                if p.get("quoted"):
                    q = p["quoted"]
                    qtext = (q.get("text") or "").replace("\n", " / ")
                    lines.append(f"   - *Quoting {q['author']} (`{q['handle']}`, {q['age']})*: {qtext}")
        lines.append("")

    if "threads" in sources:
        th = sources["threads"]
        lines.append("## Threads")
        if not th.get("ok"):
            lines.append(f"- Error: {th.get('error')}")
        else:
            meta = f"target=`{th['target']}`, reused={th['reusedTab']}"
            if th.get("account"):
                meta += f", account=`@{th['account'].lstrip('@')}`"
            lines.append(f"- Status: ok ({meta})")
            for feed_name, items in (th.get("feeds") or {}).items():
                if not items:
                    continue
                lines.append(f"### {feed_name.replace('_', ' ').title()}")
                for idx, p in enumerate(items, 1):
                    link = f" — [post]({p['url']})" if p.get("url") else ""
                    rep = f" *({p['reposted']})*" if p.get("reposted") else ""
                    text = (p.get("text") or "").replace("\n", " / ")
                    lines.append(f"{idx}. **{p['handle']}** ({p['age']}){rep}{link}: {text}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Fetch X and Threads timelines via `sq`.")
    parser.add_argument("--source", choices=("both", "x", "threads"), default="both")
    parser.add_argument("--x-target", choices=("auto", "headless", "extension"), default="auto")
    parser.add_argument("--threads-target", choices=("auto", "headless", "extension"), default="auto")
    parser.add_argument("--no-reuse-existing", action="store_true", help="Do not reuse existing extension tabs.")
    parser.add_argument(
        "--no-open-extension",
        action="store_true",
        help="Fail instead of opening new tabs in the connected Chrome/Ardia extension.",
    )
    parser.add_argument("--format", choices=("json", "markdown"), default="json")
    parser.add_argument("--include-raw", action="store_true", help="Include raw snapshot text in JSON output.")
    parser.add_argument("--out", type=Path, default=None, help="Write output to this file instead of stdout.")
    parser.add_argument("--sq-bin", default="sq")
    parser.add_argument("--identity", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--timeout", type=int, default=45)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    client = SqClient(sq_bin=args.sq_bin, identity=args.identity, port=args.port, timeout=args.timeout)

    try:
        status = client.status()
    except SqError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1

    has_headless = any(bool(b.get("running")) for b in (status.get("browsers") or []))
    has_extension = any(c.get("clientKind") == "extension" for c in (status.get("clients") or []))

    sources: dict[str, Any] = {}
    selected = ("x", "threads") if args.source == "both" else (args.source,)
    reuse_existing = not args.no_reuse_existing
    allow_open_extension = not args.no_open_extension

    if "x" in selected:
        sources["x"] = fetch_source(
            client,
            source_name="x",
            url=X_HOME_URL,
            mode=args.x_target,
            url_matcher=_is_x_home_url,
            reuse_existing=reuse_existing,
            allow_open_extension=allow_open_extension,
            has_extension=has_extension,
            has_headless=has_headless,
        )

    if "threads" in selected:
        sources["threads"] = fetch_source(
            client,
            source_name="threads",
            url=THREADS_HOME_URL,
            mode=args.threads_target,
            url_matcher=_is_threads_home_url,
            reuse_existing=reuse_existing,
            allow_open_extension=allow_open_extension,
            has_extension=has_extension,
            has_headless=has_headless,
        )

    if not args.include_raw:
        for src in sources.values():
            src.pop("rawText", None)

    payload: dict[str, Any] = {
        "fetchedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "ok": all(bool(s.get("ok")) for s in sources.values()),
        "sources": sources,
    }

    output = (
        render_markdown(payload)
        if args.format == "markdown"
        else json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    )

    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(output, encoding="utf-8")
    else:
        sys.stdout.write(output)

    return 0 if payload["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
