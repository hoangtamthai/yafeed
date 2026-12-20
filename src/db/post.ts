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
  return `${sortKey.toFixed(6)}|${postId}`;
}

export function decodeCursor(raw: string | null | undefined): [number, string] | null {
  if (!raw || !raw.includes("|")) return null;
  const pipe = raw.indexOf("|");
  const sk = Number(raw.slice(0, pipe));
  const pid = raw.slice(pipe + 1);
  if (!Number.isFinite(sk) || !pid) return null;
  return [sk, pid];
}
