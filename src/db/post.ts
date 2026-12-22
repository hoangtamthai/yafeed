// Post identity, normalization and pagination cursors.

import type { RawPost, SourceName, StoredPostInput } from "../lib/types.ts";

/** Stable id: `<source>:<permalink>`, or a content hash when the page gave no permalink. */
export function makePostId(source: SourceName, post: RawPost): string {
  const url = String(post.url ?? "").trim();
  if (url) return `${source}:${url}`;
  const handle = String(post.handle ?? "").trim().toLowerCase();
  const text = String(post.text ?? "").trim();
  const quoted = String(post.quoted?.text ?? "").trim();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${source}|${handle}|${text.slice(0, 240)}|${quoted.slice(0, 120)}`);
  const digest = hasher.digest("hex").slice(0, 16);
  return `${source}:${handle}:${digest}`;
}

/** Fills defaults so every post has the same shape before it reaches the database. */
export function toStoredPost(
  source: SourceName,
  p: RawPost,
  fetchedAt: string,
  sortKey: number
): StoredPostInput {
  const handle = String(p.handle ?? "");
  const author = String(p.author || handle.replace(/^@/, "") || handle);
  return {
    id: p.id || makePostId(source, p),
    source,
    feed: String(p.feed || "for_you"),
    author,
    handle,
    age: p.age ?? null,
    createdAt: p.createdAt ?? null,
    url: p.url ?? null,
    text: String(p.text ?? ""),
    avatar: p.avatar ?? null,
    images: Array.isArray(p.images) ? p.images : [],
    stats: p.stats ? { ...p.stats } : {},
    media: Array.isArray(p.media) ? p.media : [],
    card: p.card ?? null,
    quoted: p.quoted ?? null,
    reposted: p.reposted ?? null,
    tag: p.tag ?? null,
    threadPart: p.threadPart ?? null,
    liked: typeof p.liked === "boolean" ? p.liked : null,
    fetchedAt,
    updatedAt: fetchedAt,
    sortKey,
  };
}

/** Cursor format: `<sortKey>|<postId>` (posts are ordered by sort_key DESC, id DESC). */
export function encodeCursor(sortKey: number, postId: string): string {
  return `${String(sortKey)}|${postId}`;
}

export function decodeCursor(raw: string | null | undefined): [number, string] | null {
  if (!raw || !raw.includes("|")) return null;
  const pipe = raw.indexOf("|");
  const sk = Number(raw.slice(0, pipe));
  const pid = raw.slice(pipe + 1);
  if (!Number.isFinite(sk) || !pid) return null;
  return [sk, pid];
}

/** Max consecutive posts from the same source when mixing the "all" feed. */
export const MAX_SOURCE_STREAK = 2;

const MIXED_CURSOR_PREFIX = "mix:";

export interface MixedCursor {
  cursors: Record<SourceName, [number, string]>;
  lastSource: SourceName | null;
  streak: number;
}

/** Encodes per-source keyset cursors plus streak state for the interleaved "all" feed. */
export function encodeMixedCursor(state: MixedCursor): string {
  const c: Record<string, string> = {};
  for (const [source, [sk, id]] of Object.entries(state.cursors)) {
    c[source] = encodeCursor(sk, id);
  }
  const payload: { c: Record<string, string>; l?: string; s?: number } = { c };
  if (state.lastSource) {
    payload.l = state.lastSource;
    payload.s = state.streak;
  }
  return MIXED_CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeMixedCursor(raw: string | null | undefined): MixedCursor | null {
  if (!raw || !raw.startsWith(MIXED_CURSOR_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw.slice(MIXED_CURSOR_PREFIX.length), "base64url").toString("utf8")
    ) as { c?: unknown; l?: unknown; s?: unknown };
    if (!parsed || typeof parsed !== "object" || !parsed.c || typeof parsed.c !== "object") {
      return null;
    }
    const cursors: Record<SourceName, [number, string]> = {};
    for (const [source, val] of Object.entries(parsed.c as Record<string, unknown>)) {
      if (typeof val !== "string") return null;
      const decoded = decodeCursor(val);
      if (!decoded) return null;
      cursors[source] = decoded;
    }
    const lastSource = typeof parsed.l === "string" && parsed.l ? parsed.l : null;
    const rawStreak = typeof parsed.s === "number" && Number.isFinite(parsed.s) ? Math.floor(parsed.s) : 0;
    return {
      cursors,
      lastSource,
      streak: lastSource && rawStreak > 0 ? rawStreak : 0,
    };
  } catch {
    return null;
  }
}

export interface BoundedInterleaveOptions<T> {
  limit: number;
  compare: (a: T, b: T) => number;
  maxStreak?: number;
  initialLastSource?: SourceName | null;
  initialStreak?: number;
}

export interface BoundedInterleaveResult<T> {
  items: T[];
  consumed: Map<SourceName, number>;
  hasMore: boolean;
  lastSource: SourceName | null;
  streak: number;
}

/**
 * Merges pre-sorted per-source buckets into a single feed ordered by `compare`
 * (positive means `a` ranks before `b`), capping consecutive items from the
 * same source at `maxStreak` whenever another source still has items.
 */
export function interleaveBounded<T>(
  buckets: ReadonlyMap<SourceName, readonly T[]>,
  opts: BoundedInterleaveOptions<T>
): BoundedInterleaveResult<T> {
  const maxStreak = Math.max(1, opts.maxStreak ?? MAX_SOURCE_STREAK);
  const consumed = new Map<SourceName, number>();
  const sources: SourceName[] = [];
  for (const [source, list] of buckets) {
    consumed.set(source, 0);
    if (list.length > 0) sources.push(source);
  }

  const items: T[] = [];
  let lastSource: SourceName | null = opts.initialLastSource ?? null;
  let streak = lastSource ? Math.max(0, opts.initialStreak ?? 0) : 0;

  while (items.length < opts.limit) {
    const available: SourceName[] = [];
    for (const source of sources) {
      if (consumed.get(source)! < buckets.get(source)!.length) {
        available.push(source);
      }
    }
    if (available.length === 0) break;

    const candidates =
      lastSource !== null && streak >= maxStreak && available.length > 1
        ? available.filter((s) => s !== lastSource)
        : available;

    let bestSource = candidates[0]!;
    let bestItem = buckets.get(bestSource)![consumed.get(bestSource)!]!;
    for (let i = 1; i < candidates.length; i++) {
      const source = candidates[i]!;
      const item = buckets.get(source)![consumed.get(source)!]!;
      if (opts.compare(item, bestItem) > 0) {
        bestSource = source;
        bestItem = item;
      }
    }

    items.push(bestItem);
    consumed.set(bestSource, consumed.get(bestSource)! + 1);
    if (bestSource === lastSource) {
      streak += 1;
    } else {
      lastSource = bestSource;
      streak = 1;
    }
  }

  const hasMore = sources.some((source) => consumed.get(source)! < buckets.get(source)!.length);
  return { items, consumed, hasMore, lastSource, streak };
}

/** Round-robins items from multiple lists (e.g. concurrent scroll-more batches). */
export function interleaveRoundRobin<T>(lists: ReadonlyArray<readonly T[]>): T[] {
  const nonEmpty = lists.filter((l) => l.length > 0);
  if (nonEmpty.length <= 1) return nonEmpty[0] ? [...nonEmpty[0]] : [];
  const out: T[] = [];
  const maxLen = Math.max(...nonEmpty.map((l) => l.length));
  for (let i = 0; i < maxLen; i++) {
    for (const list of nonEmpty) {
      if (i < list.length) out.push(list[i]!);
    }
  }
  return out;
}
