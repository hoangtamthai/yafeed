// Thin wrapper around the `sq` CLI (headless browser + browser extension bridge).
//
// Site-agnostic: it opens/reuses tabs, snapshots and evaluates JS. Parsing
// the snapshot is the job of each source (src/sources/<name>/snapshot.ts).

import { errorMessage } from "../lib/util.ts";
import { runCommand } from "./exec.ts";

/** Where `sq` should run: its own headless browser or the user's browser via the extension. */
export type SqTarget = "headless" | "extension";

export class SqError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqError";
  }
}

export interface SqOptions {
  bin?: string;
  identity?: string | null;
  port?: number | null;
}

export interface SqStatusResponse {
  browsers?: Array<{ running?: boolean }>;
  clients?: Array<{ clientKind?: string }>;
  [key: string]: unknown;
}

export interface SqTab {
  tabId?: string | number;
  url?: string;
  title?: string;
}

export interface SnapshotElement {
  href?: string;
  name?: string;
  [key: string]: unknown;
}

export interface SqSnapshot {
  url?: string;
  title?: string;
  text?: string;
  elements?: SnapshotElement[];
  [key: string]: unknown;
}

export class SqClient {
  readonly sqBin: string;
  readonly identity: string | null;
  readonly port: number | null;
  readonly timeoutMs: number;

  constructor(opts?: SqOptions & { timeoutMs?: number }) {
    this.sqBin = opts?.bin ?? "sq";
    this.identity = opts?.identity ?? null;
    this.port = opts?.port ?? null;
    this.timeoutMs = opts?.timeoutMs ?? 45_000;
  }

  private baseArgs(target?: string, strict = false): string[] {
    const args = [this.sqBin];
    if (this.port !== null) args.push("--port", String(this.port));
    if (this.identity) args.push("--identity", this.identity);
    if (target) args.push("--target", target);
    if (strict) args.push("--strict");
    return args;
  }

  async runJson<T = Record<string, unknown>>(
    subcmd: string[],
    opts?: { target?: string; strict?: boolean; timeoutMs?: number }
  ): Promise<T> {
    const cmd = [...this.baseArgs(opts?.target, Boolean(opts?.strict)), ...subcmd];
    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    const res = await runCommand(cmd, timeoutMs);
    if (res.timedOut) {
      throw new SqError(`\`${cmd.join(" ")}\` timed out after ${timeoutMs}ms`);
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr || res.stdout || `exit code ${res.exitCode}`;
      throw new SqError(`\`${cmd.join(" ")}\` failed: ${detail}`);
    }
    if (!res.stdout) {
      throw new SqError(`\`${cmd.join(" ")}\` returned empty output`);
    }
    try {
      return JSON.parse(res.stdout) as T;
    } catch {
      throw new SqError(`\`${cmd.join(" ")}\` returned non-JSON: ${res.stdout.slice(0, 200)}`);
    }
  }

  status(): Promise<SqStatusResponse> {
    return this.runJson<SqStatusResponse>(["status"]);
  }

  /** Which targets are currently usable. */
  async availableTargets(): Promise<{ headless: boolean; extension: boolean }> {
    const status = await this.status();
    return {
      headless: (status.browsers ?? []).some((b) => Boolean(b.running)),
      extension: (status.clients ?? []).some((c) => c.clientKind === "extension"),
    };
  }

  async tabs(target: SqTarget): Promise<SqTab[]> {
    const data = await this.runJson<{ tabs?: SqTab[] }>(["tabs"], { target, strict: true });
    return data.tabs ?? [];
  }

  async findTab(target: SqTarget, matcher: (url: string) => boolean): Promise<SqTab | null> {
    const tabs = await this.tabs(target);
    return tabs.find((t) => matcher(String(t.url ?? ""))) ?? null;
  }

  openTab(url: string, target: SqTarget): Promise<{ tabId?: string | number; [key: string]: unknown }> {
    return this.runJson(["open", url], { target, strict: true });
  }

  snapshot(tabId: string | number, target: SqTarget): Promise<SqSnapshot> {
    return this.runJson<SqSnapshot>(["snapshot", "--tab", String(tabId)], { target, strict: true });
  }

  closeTab(tabId: string | number, target: SqTarget): Promise<Record<string, unknown>> {
    return this.runJson(["close-tab", String(tabId)], { target, strict: true });
  }

  /** Runs `js` in the tab and returns `value`, JSON-decoding it when the page returned a string. */
  async evaluate<T = unknown>(
    tabId: string,
    js: string,
    target: SqTarget,
    timeoutMs?: number
  ): Promise<T> {
    const res = await this.runJson<{ value?: unknown }>(["eval", "--tab", tabId, js], {
      target,
      strict: true,
      timeoutMs,
    });
    if (typeof res.value === "string") {
      return JSON.parse(res.value) as T;
    }
    return res.value as T;
  }
}

/** Detects browser error / block pages in a snapshot; returns a description or null. */
export function isErrorPage(snap: SqSnapshot): string | null {
  const url = String(snap.url ?? "");
  const text = String(snap.text ?? "");
  if (url.startsWith("chrome-error://")) {
    if (text.includes("HTTP ERROR 403") || text.includes("Access to")) {
      return "HTTP 403 (access denied)";
    }
    return `browser error page (${url})`;
  }
  if (text.includes("Access to x.com was denied")) {
    return "HTTP 403 (Access to x.com was denied)";
  }
  return null;
}

export interface SnapshotTabOptions {
  /** Used in error messages only, e.g. "x". */
  label: string;
  /** URL to open when no tab can be reused. */
  url: string;
  target: SqTarget;
  urlMatcher: (url: string) => boolean;
  /** Reuse an already-open extension tab matching `urlMatcher`. */
  reuseExisting: boolean;
  /** Allow opening (temporary) tabs in the user's browser. */
  allowOpenExtension: boolean;
}

export interface TabSnapshot {
  snap: SqSnapshot;
  target: SqTarget;
  tabId: string | number;
  reused: boolean;
}

/**
 * Snapshots a page on one target. Reuses a matching extension tab when allowed,
 * otherwise opens a temporary tab and always closes it again.
 * Throws when the page is an error page.
 */
export async function snapshotTab(client: SqClient, opts: SnapshotTabOptions): Promise<TabSnapshot> {
  let reused = false;
  let openedTabId: string | number | null = null;
  let tabId: string | number | null = null;

  try {
    if (opts.target === "extension" && opts.reuseExisting) {
      const existing = await client.findTab("extension", opts.urlMatcher);
      if (existing && existing.tabId !== undefined) {
        tabId = existing.tabId;
        reused = true;
      }
    }

    if (tabId === null) {
      if (opts.target === "extension" && !opts.allowOpenExtension) {
        throw new SqError(`no existing ${opts.label} tab on extension and --no-open-extension is set`);
      }
      const opened = await client.openTab(opts.url, opts.target);
      if (opened.tabId === undefined || opened.tabId === null) {
        throw new SqError(`\`sq open ${opts.url}\` on ${opts.target} returned no tabId`);
      }
      tabId = opened.tabId;
      openedTabId = tabId;
    }

    const snap = await client.snapshot(tabId, opts.target);
    const err = isErrorPage(snap);
    if (err) throw new SqError(`${opts.label} on ${opts.target} hit ${err}`);
    return { snap, target: opts.target, tabId, reused };
  } finally {
    if (openedTabId !== null) {
      try {
        await client.closeTab(openedTabId, opts.target);
      } catch (err) {
        console.error(
          `warning: failed to close temporary ${opts.label} tab ${openedTabId} on ${opts.target}: ${errorMessage(err)}`
        );
      }
    }
  }
}

/**
 * Tries `targets` in order and returns the first successful snapshot, converted
 * with `toResult`. Failures are collected in `attempts` (mutated) and reported
 * as one error when every target fails.
 */
export async function snapshotFirstAvailable<R extends { ok: boolean; error?: string; attempts?: string[] }>(
  client: SqClient,
  targets: SqTarget[],
  opts: Omit<SnapshotTabOptions, "target">,
  toResult: (shot: TabSnapshot) => R,
  attempts: string[] = []
): Promise<R | { ok: false; error: string; attempts: string[] }> {
  for (const target of targets) {
    try {
      const res = toResult(await snapshotTab(client, { ...opts, target }));
      if (attempts.length > 0) res.attempts = attempts;
      return res;
    } catch (err) {
      attempts.push(`${target}: ${errorMessage(err)}`);
    }
  }
  return { ok: false, error: attempts.join("; "), attempts };
}
