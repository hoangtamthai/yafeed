// Fallback parser for Threads: turns an `sq snapshot` (visible text + link
// list) into posts, split into the "For you" and "Following" columns.

import type { FeedName, FetchResult, RawPost } from "../../lib/types.ts";
import type { SnapshotElement, TabSnapshot } from "../../utils/browser/sq.ts";
import { nonEmptyLines } from "../../utils/format.ts";
import { THREADS_HOME_URL } from "./urls.ts";

const COUNT_RE = /^\d+(?:\.\d+)?[KMB]?$/;
const THREADS_POST_HREF_RE = /^\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)$/;
const THREADS_REPOST_RE = /^([A-Za-z0-9._]+)\s+reposted\s+.+$/;
const THREADS_AGE_RE = /^(?:\d+[smhdwy]|\d{2}\/\d{2}\/\d{2,4}|\d{4}-\d{2}-\d{2})$/;

type ThreadsLink = { handle: string; postId: string; url: string; age: string };

function extractThreadsLinks(elements?: SnapshotElement[]): ThreadsLink[] {
  const links: ThreadsLink[] = [];
  const seen = new Set<string>();
  for (const el of elements ?? []) {
    const href = String(el.href ?? "");
    const m = href.match(THREADS_POST_HREF_RE);
    if (m && !seen.has(href)) {
      seen.add(href);
      links.push({
        handle: m[1]!,
        postId: m[2]!,
        url: `https://www.threads.com${href}`,
        age: String(el.name ?? ""),
      });
    }
  }
  return links;
}

export interface ThreadsSnapshotParse {
  account: string | null;
  feeds: Record<FeedName, RawPost[]>;
  /** All posts, each tagged with its `feed`. */
  posts: RawPost[];
  postLinks: ThreadsLink[];
}

export function parseThreadsSnapshot(text: string, elements?: SnapshotElement[]): ThreadsSnapshotParse {
  const nonEmpty = nonEmptyLines(text, (ln) => ln.replaceAll("\u00a0", " "));

  let account: string | null = null;
  for (const el of elements ?? []) {
    if (el.name === "Profile" && String(el.href ?? "").startsWith("/@")) {
      account = String(el.href).replace(/^\//, "");
      break;
    }
  }

  const links = extractThreadsLinks(elements);
  const linkByHandle = new Map<string, ThreadsLink[]>();
  for (const lk of links) {
    const list = linkByHandle.get(lk.handle) ?? [];
    list.push(lk);
    linkByHandle.set(lk.handle, list);
  }
  const knownHandles = new Set(linkByHandle.keys());

  let startIdx = 0;
  for (let i = 0; i < nonEmpty.length; i++) {
    const ln = nonEmpty[i]!;
    if (ln === "Post" && i > 0 && nonEmpty[i - 1]!.includes("What")) {
      startIdx = i + 1;
      break;
    }
    if (ln === "For you") startIdx = i + 1;
  }

  const body = nonEmpty.slice(startIdx);
  const simpleHandleRe = /^[A-Za-z0-9._]{2,30}$/;

  const parseSection = (sectionLines: string[]): RawPost[] => {
    const out: RawPost[] = [];
    let i = 0;
    let pendingRepost: string | null = null;
    while (i < sectionLines.length) {
      const ln = sectionLines[i]!;
      if (THREADS_REPOST_RE.test(ln)) {
        pendingRepost = ln;
        i += 1;
        continue;
      }

      let isAuthor = false;
      let ageOffset = 0;
      let tag: string | null = null;
      if (i + 1 < sectionLines.length && THREADS_AGE_RE.test(sectionLines[i + 1]!)) {
        if (knownHandles.size === 0 || knownHandles.has(ln) || simpleHandleRe.test(ln)) {
          isAuthor = true;
          ageOffset = 1;
        }
      } else if (
        i + 2 < sectionLines.length &&
        THREADS_AGE_RE.test(sectionLines[i + 2]!) &&
        (knownHandles.has(ln) || (knownHandles.size === 0 && simpleHandleRe.test(ln)))
      ) {
        isAuthor = true;
        tag = sectionLines[i + 1]!;
        ageOffset = 2;
      }

      if (isAuthor) {
        const handle = ln;
        const age = sectionLines[i + ageOffset]!;
        let j = i + ageOffset + 1;
        let content: string[] = [];
        while (j < sectionLines.length) {
          const nxt = sectionLines[j]!;
          if (THREADS_REPOST_RE.test(nxt)) break;
          if (j + 1 < sectionLines.length && THREADS_AGE_RE.test(sectionLines[j + 1]!)) {
            if (knownHandles.has(nxt) || (knownHandles.size === 0 && simpleHandleRe.test(nxt))) break;
          }
          if (j + 2 < sectionLines.length && THREADS_AGE_RE.test(sectionLines[j + 2]!) && knownHandles.has(nxt)) {
            break;
          }
          content.push(nxt);
          j += 1;
        }

        const counts: string[] = [];
        while (content.length > 0 && COUNT_RE.test(content[content.length - 1]!) && counts.length < 3) {
          counts.push(content.pop()!);
        }
        counts.reverse();

        let threadPart: string | null = null;
        if (
          content.length >= 3 &&
          content[content.length - 2] === "/" &&
          /^\d+$/.test(content[content.length - 3]!) &&
          /^\d+$/.test(content[content.length - 1]!)
        ) {
          threadPart = `${content[content.length - 3]}/${content[content.length - 1]}`;
          content = content.slice(0, -3);
        } else if (content.length > 0 && /^\d+\s*\/\s*\d+$/.test(content[content.length - 1]!)) {
          threadPart = content.pop()!.replace(/\s+/g, "");
        }

        content = content.filter((c) => c !== "Translate" && c !== "Reply");

        const handleLinks = linkByHandle.get(handle);
        const url = handleLinks && handleLinks.length > 0 ? handleLinks.shift()!.url : null;

        const post: RawPost = {
          handle: '@' + handle,
          age,
          url,
          text: content.join("\n").trim(),
        };
        if (pendingRepost) {
          post.reposted = pendingRepost;
          pendingRepost = null;
        }
        if (tag) post.tag = tag;
        if (threadPart) post.threadPart = threadPart;
        if (counts.length === 3) {
          post.stats = { likes: counts[0], replies: counts[1], reposts: counts[2] };
        } else if (counts.length > 0) {
          post.stats = { counts };
        }
        out.push(post);
        i = j;
      } else {
        i += 1;
      }
    }
    return out;
  };

  const feeds: Record<FeedName, RawPost[]> = { for_you: [], following: [] };
  const splitIdx = body.indexOf("Following");
  if (splitIdx >= 0) {
    feeds.for_you = parseSection(body.slice(0, splitIdx));
    feeds.following = parseSection(body.slice(splitIdx + 1));
  } else {
    feeds.for_you = parseSection(body);
  }
  for (const feedName of ["for_you", "following"] as const) {
    for (const p of feeds[feedName]) p.feed = feedName;
  }

  return {
    account,
    feeds,
    posts: [...feeds.for_you, ...feeds.following],
    postLinks: links,
  };
}

/** sq snapshot -> FetchResult (plain-text parsing, no avatars/images). */
export function threadsSnapshotToResult({ snap, target, tabId, reused }: TabSnapshot): FetchResult {
  const rawText = String(snap.text ?? "");
  return {
    ok: true,
    target,
    reusedTab: reused,
    rich: false,
    tabId,
    url: String(snap.url ?? THREADS_HOME_URL),
    title: String(snap.title ?? "Home • Threads"),
    rawText,
    ...parseThreadsSnapshot(rawText, Array.isArray(snap.elements) ? snap.elements : undefined),
  };
}
