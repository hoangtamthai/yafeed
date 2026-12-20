// X URL helpers and constants.

import { cleanUrl } from "../../utils/format.ts";

export const X_HOME_URL = "https://x.com/home";
export const X_POST_URL_RE = /^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,30})\/status\/(\d+)$/;

/** Twitter snowflake epoch (ms); post ids encode their creation time. */
export const SNOWFLAKE_EPOCH = 1288834974657n;

export function isXHomeUrl(url: string): boolean {
  const clean = cleanUrl(url);
  return clean === "https://x.com/home" || clean === "https://twitter.com/home";
}

/** Extracts the numeric tweet id from a permalink, or null. */
export function parseXPostId(postUrl: string): string | null {
  const m = cleanUrl(postUrl).match(X_POST_URL_RE);
  return m ? m[2]! : null;
}

export function snowflakeToIso(idStr: string): string | null {
  try {
    const ms = Number((BigInt(idStr) >> 22n) + SNOWFLAKE_EPOCH);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}
