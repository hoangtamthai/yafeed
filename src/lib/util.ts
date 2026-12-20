// Small, dependency-free helpers shared across the codebase.

export function nowIso(): string {
  return new Date().toISOString();
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Drops query string, hash and trailing slashes: `https://x.com/a/status/1?s=2#x` -> `https://x.com/a/status/1`. */
export function cleanUrl(url: string): string {
  return url.trim().split("#", 1)[0]!.split("?", 1)[0]!.replace(/\/+$/, "");
}

/** 1234 -> "1.2K", 250000 -> "250K", 1500000 -> "1.5M" (matches how X/Threads render counts). */
export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "")}K`;
  }
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Splits text into trimmed, non-empty lines. */
export function nonEmptyLines(text: string, normalize: (ln: string) => string = (ln) => ln): string[] {
  return text
    .split(/\r?\n/)
    .map((ln) => normalize(ln).trim())
    .filter(Boolean);
}
