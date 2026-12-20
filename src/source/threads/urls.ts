// Threads URL helpers and constants.

import { cleanUrl } from "../../utils/format.ts";

export const THREADS_HOME_URL = "https://www.threads.com/";
export const THREADS_POST_URL_RE = /^https:\/\/www\.threads\.com\/@[A-Za-z0-9._]+\/post\/([A-Za-z0-9_-]+)$/;

const SHORTCODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function isThreadsHomeUrl(url: string): boolean {
  const clean = cleanUrl(url);
  return (
    clean === "https://www.threads.com" ||
    clean === "https://threads.com" ||
    clean === "https://www.threads.net" ||
    clean === "https://threads.net"
  );
}

/** Post shortcode (base64url-ish) -> numeric media id used by GraphQL mutations. */
export function decodeThreadsShortcode(shortcode: string): string | null {
  if (!shortcode) return null;
  let n = 0n;
  for (let i = 0; i < shortcode.length; i++) {
    const idx = SHORTCODE_ALPHABET.indexOf(shortcode[i]!);
    if (idx < 0) return null;
    n = n * 64n + BigInt(idx);
  }
  return n.toString();
}

/** Permalink -> numeric media id, or null. */
export function parseThreadsMediaId(postUrl: string): string | null {
  const m = cleanUrl(postUrl).match(THREADS_POST_URL_RE);
  return m ? decodeThreadsShortcode(m[1]!) : null;
}
