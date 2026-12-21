// Fallback parser for X: turns an `sq snapshot` (visible text + link list)
// into posts when structured in-page extraction is not possible
// (e.g. reading a tab in the user's own browser through the extension).

import type { FetchResult, RawPost } from "../../lib/types.ts";
import type { SnapshotElement, TabSnapshot } from "../../utils/browser/sq.ts";
import { nonEmptyLines } from "../../utils/format.ts";
import { snowflakeToIso, X_HOME_URL } from "./urls.ts";

const X_COUNT_RE = /^\d+(?:\.\d+)?[KMB]?$/;
const X_AGE_RE = /^(?:\d+[smhdwy]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+(?:,\s*\d{4})?)$/;
const X_HANDLE_RE = /^@[A-Za-z0-9_]{1,30}$/;
const X_QUEUED_RE = /^Show\s+(\d+)\s+posts?$/i;
const X_MEDIA_RE = /^(?:\d{2}:\d{2}(?:\s*\/\s*\d{2}:\d{2})?|GIF|Ad|Promoted)$/;
const X_STATUS_HREF_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)$/;

function extractXLinks(elements?: SnapshotElement[]): Array<{ user: string; id: string; url: string }> {
  const links: Array<{ user: string; id: string; url: string }> = [];
  const seen = new Set<string>();
  for (const el of elements ?? []) {
    const rawHref = String(el.href ?? "").split("?", 1)[0]!.split("#", 1)[0]!;
    const m = rawHref.match(X_STATUS_HREF_RE);
    if (m && !seen.has(rawHref)) {
      seen.add(rawHref);
      links.push({ user: m[1]!, id: m[2]!, url: `https://x.com${rawHref}` });
    }
  }
  return links;
}

export interface XSnapshotParse {
  account: string | null;
  newPostsQueued: number | null;
  posts: RawPost[];
  news: string[];
}

export function parseXSnapshot(text: string, elements?: SnapshotElement[]): XSnapshotParse {
  const nonEmpty = nonEmptyLines(text);

  let account: string | null = null;
  for (const ln of nonEmpty.slice(0, 40)) {
    if (X_HANDLE_RE.test(ln)) {
      account = ln;
      break;
    }
  }

  let startIdx = 0;
  for (let i = 0; i < nonEmpty.length; i++) {
    if (nonEmpty[i] === "Your Home Timeline") {
      startIdx = i + 1;
      break;
    }
  }

  const endMarkers = new Set([
    "Subscribe to Premium",
    "Today’s News",
    "Today's News",
    "What’s happening",
    "What's happening",
    "Who to follow",
  ]);
  let endIdx = nonEmpty.length;
  for (let i = startIdx; i < nonEmpty.length; i++) {
    if (endMarkers.has(nonEmpty[i]!)) {
      endIdx = i;
      break;
    }
  }

  let newPostsQueued: number | null = null;
  let body = nonEmpty.slice(startIdx, endIdx);
  if (body.length > 0) {
    const qm = body[0]!.match(X_QUEUED_RE);
    if (qm) {
      newPostsQueued = Number(qm[1]);
      body = body.slice(1);
    }
  }

  const linksByUser = new Map<string, Array<{ user: string; id: string; url: string }>>();
  for (const lk of extractXLinks(elements)) {
    const key = lk.user.toLowerCase();
    const list = linksByUser.get(key) ?? [];
    list.push(lk);
    linksByUser.set(key, list);
  }

  const rawEntries: RawPost[] = [];
  let i = 0;
  while (i < body.length) {
    if (i + 2 < body.length && X_HANDLE_RE.test(body[i + 1]!) && X_AGE_RE.test(body[i + 2]!)) {
      const author = body[i]!;
      const handle = body[i + 1]!;
      const age = body[i + 2]!;
      let j = i + 3;
      const contentLines: string[] = [];
      while (j < body.length) {
        if (j + 2 < body.length && X_HANDLE_RE.test(body[j + 1]!) && X_AGE_RE.test(body[j + 2]!)) {
          break;
        }
        contentLines.push(body[j]!);
        j += 1;
      }

      const trailingCounts: string[] = [];
      while (
        contentLines.length > 0 &&
        X_COUNT_RE.test(contentLines[contentLines.length - 1]!) &&
        trailingCounts.length < 3
      ) {
        trailingCounts.push(contentLines.pop()!);
      }
      trailingCounts.reverse();

      const mediaMarkers: string[] = [];
      while (contentLines.length > 0 && X_MEDIA_RE.test(contentLines[contentLines.length - 1]!)) {
        mediaMarkers.push(contentLines.pop()!);
      }
      mediaMarkers.reverse();

      let stats: RawPost["stats"] = null;
      if (trailingCounts.length === 3) {
        stats = {
          replies: trailingCounts[0],
          reposts: trailingCounts[1],
          likes: trailingCounts[2],
        };
      } else if (trailingCounts.length === 2) {
        stats = {
          replies: "0",
          reposts: trailingCounts[0],
          likes: trailingCounts[1],
        };
      } else if (trailingCounts.length === 1) {
        stats = {
          replies: "0",
          reposts: "0",
          likes: trailingCounts[0],
        };
      } else if (trailingCounts.length > 0) {
        stats = { raw: trailingCounts };
      }

      let url: string | null = null;
      let createdAt: string | null = null;
      const userList = linksByUser.get(handle.replace(/^@/, "").toLowerCase());
      if (userList && userList.length > 0) {
        const lk = userList.shift()!;
        url = lk.url;
        createdAt = snowflakeToIso(lk.id);
      }

      const entry: RawPost = {
        author,
        handle,
        age,
        url,
        createdAt,
        text: contentLines.join("\n").trim(),
        stats,
      };
      if (mediaMarkers.length > 0) entry.media = mediaMarkers;
      rawEntries.push(entry);
      i = j;
    } else {
      i += 1;
    }
  }

  const posts: RawPost[] = [];
  let idx = 0;
  while (idx < rawEntries.length) {
    const cur = rawEntries[idx]!;
    if (cur.stats == null && idx + 1 < rawEntries.length && rawEntries[idx + 1]!.stats != null) {
      const next = rawEntries[idx + 1]!;
      const quoted: RawPost = { ...next };
      const merged: RawPost = { ...cur, stats: quoted.stats };
      delete quoted.stats;
      if (quoted.media && !merged.media) {
        merged.media = quoted.media;
        delete quoted.media;
      }
      merged.quoted = quoted;
      posts.push(merged);
      idx += 2;
    } else {
      posts.push(cur);
      idx += 1;
    }
  }

  const news: string[] = [];
  for (const marker of ["Today’s News", "Today's News"]) {
    const start = nonEmpty.indexOf(marker);
    if (start >= 0) {
      for (let ni = start + 1; ni < nonEmpty.length; ni++) {
        const ln = nonEmpty[ni]!;
        if (ln === "What’s happening" || ln === "What's happening" || ln === "Who to follow") break;
        if (!ln.includes("·") && ln !== "Show more") news.push(ln);
      }
      break;
    }
  }

  return { account, newPostsQueued, posts, news };
}

/** sq snapshot -> FetchResult (plain-text parsing, no likes/avatars). */
export function xSnapshotToResult({ snap, target, tabId, reused }: TabSnapshot): FetchResult {
  const rawText = String(snap.text ?? "");
  return {
    ok: true,
    target,
    reusedTab: reused,
    rich: false,
    tabId,
    url: String(snap.url ?? X_HOME_URL),
    title: String(snap.title ?? "Home / X"),
    rawText,
    ...parseXSnapshot(rawText, Array.isArray(snap.elements) ? snap.elements : undefined),
  };
}
