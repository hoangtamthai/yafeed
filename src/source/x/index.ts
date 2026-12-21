// X (x.com) source.
//
// Strategies, in the order `fetchLatest` tries them for target "auto":
//   1. ardia      – warm background tab in a dedicated Ardia session (Relay store / GraphQL)
//   2. extension  – snapshot of an X tab in the user's browser via sq (text parsing)
//   3. headless   – sq's headless browser (text parsing), when explicitly selected

import type { FetchResult, LikeResult } from "../../lib/types.ts";
import { ArdiaSession, isArdiaUnreachableError } from "../../utils/browser/ardia.ts";
import {
  isErrorPage,
  snapshotFirstAvailable,
  SqClient,
  type SqTarget,
} from "../../utils/browser/sq.ts";
import { errorMessage } from "../../utils/format.ts";
import type { FeedSource, SourceContext, SourceDefinition } from "../types.ts";
import { extractValueToResult, WarmArdiaXTab } from "./ardia-tab.ts";
import { buildOneShotScript } from "./page-scripts.ts";
import { xSnapshotToResult as snapshotToResult } from "./snapshot.ts";
import { isXHomeUrl, X_HOME_URL } from "./urls.ts";

const SNAPSHOT_OPTS = { label: "x", url: X_HOME_URL, urlMatcher: isXHomeUrl } as const;

/**
 * Once Ardia has succeeded, require this many consecutive transient Ardia
 * failures before degrading to the non-rich `sq` extension fallback.
 * Unreachable Ardia or login-required errors still fall back immediately.
 */
const ARDIA_TRANSIENT_FALLBACK_THRESHOLD = 3;

function isHardArdiaFailure(error: string | undefined): boolean {
  if (!error) return false;
  return isArdiaUnreachableError(error) || /requires login/i.test(error);
}

class XSource implements FeedSource {
  readonly name = "x";
  private readonly target: string;
  private readonly sq: SqClient;
  private readonly warm: WarmArdiaXTab | null;
  private readonly allowOpenExtension: boolean;
  /** Extension tab that worked last time; snapshotted directly on the next poll. */
  private cachedExtensionTabId: string | number | null = null;
  /** Both feeds are read on the first successful fetch, afterwards merged from Relay store/cache. */
  private bootstrapped = false;
  /** Consecutive transient failures on Ardia since the last healthy fetch. */
  private consecutiveArdiaFailures = 0;

  constructor(ctx: SourceContext) {
    this.target = ctx.target;
    this.sq = new SqClient({ ...ctx.sq, timeoutMs: ctx.sqTimeoutMs ?? 15_000 });
    this.warm = ctx.ardiaBin ? new WarmArdiaXTab(ctx.ardiaBin) : null;
    this.allowOpenExtension = ctx.allowOpenExtension;
  }

  private warmTab(): WarmArdiaXTab | null {
    return this.target === "auto" || this.target === "ardia" ? this.warm : null;
  }

  async fetchLatest({ reload }: { reload: boolean }): Promise<FetchResult> {
    // 1. Warm Ardia tab.
    const warm = this.warmTab();
    if (warm) {
      const res = await warm.fetch({ reloadPage: reload, fetchBothFeeds: reload || !this.bootstrapped });
      if (res.ok) {
        this.bootstrapped = true;
        this.consecutiveArdiaFailures = 0;
        return res;
      }
      if (this.target === "ardia") return res;

      this.consecutiveArdiaFailures += 1;
      const shouldFallback =
        !this.bootstrapped ||
        isHardArdiaFailure(res.error) ||
        this.consecutiveArdiaFailures >= ARDIA_TRANSIENT_FALLBACK_THRESHOLD;
      if (!shouldFallback) return res;
    } else if (this.target === "ardia") {
      return { ok: false, error: "ardia binary not found" };
    }

    // 2. Fast path: the extension tab that worked last time.
    if ((this.target === "auto" || this.target === "extension") && this.cachedExtensionTabId !== null) {
      try {
        const snap = await this.sq.snapshot(this.cachedExtensionTabId, "extension");
        const shot = { snap, target: "extension" as const, tabId: this.cachedExtensionTabId, reused: true };
        if (!isErrorPage(snap)) return snapshotToResult(shot);
      } catch {
        this.cachedExtensionTabId = null;
      }
    }

    // 3. Find (or open) a tab via sq.
    const mode: SqTarget = this.target === "headless" ? "headless" : "extension";
    const res = await snapshotFirstAvailable(
      this.sq,
      [mode],
      { ...SNAPSHOT_OPTS, reuseExisting: true, allowOpenExtension: this.allowOpenExtension },
      snapshotToResult
    );
    if (res.ok && res.target === "extension" && res.reusedTab && res.tabId !== undefined) {
      this.cachedExtensionTabId = res.tabId;
    }
    return res;
  }

  /** Scrolling and liking need the warm Ardia tab. */
  unavailable(op: "older" | "like"): string | null {
    if (this.warmTab()) return null;
    return op === "older"
      ? "Ardia X tab is not available for scroll-more"
      : "Ardia X tab is not available for liking";
  }

  async fetchOlder({ feed }: { feed: string }): Promise<FetchResult> {
    const warm = this.warmTab();
    if (!warm) return { ok: false, error: this.unavailable("older")! };
    return warm.scrollMore({ feed });
  }

  async setLike(postUrl: string, desired: boolean | null): Promise<LikeResult> {
    const warm = this.warmTab();
    if (!warm) return { ok: false, error: this.unavailable("like")! };
    return warm.toggleLike(postUrl, desired);
  }

  async close(): Promise<void> {
    await this.warm?.close();
  }
}

/** CLI: one-shot Ardia script in its own session (closed afterwards), else sq snapshots. */
async function fetchOnce(ctx: SourceContext): Promise<FetchResult> {
  const attempts: string[] = [];
  const mode = ctx.target;

  if (mode === "auto" || mode === "ardia") {
    if (ctx.ardiaBin) {
      try {
        const session = new ArdiaSession(ctx.ardiaBin, "yafeed-x-cli");
        const val = await session.script(buildOneShotScript(true), 45_000, { close: true });
        const result = extractValueToResult(val, { reusedTab: false });
        if (result.ok) return result;
        attempts.push(`ardia: ${result.error ?? "failed"}`);
        if (mode === "ardia") return { ...result, attempts };
      } catch (err) {
        attempts.push(`ardia: ${errorMessage(err)}`);
        if (mode === "ardia") return { ok: false, error: attempts.join("; "), attempts };
      }
    } else if (mode === "ardia") {
      return { ok: false, error: "ardia binary not found", attempts };
    }
  }

  const sq = new SqClient({ ...ctx.sq, timeoutMs: ctx.sqTimeoutMs ?? 45_000 });
  let order: SqTarget[];
  if (mode === "headless" || mode === "extension") {
    order = [mode];
  } else {
    let available: { headless: boolean; extension: boolean };
    try {
      available = await sq.availableTargets();
    } catch (err) {
      attempts.push(`sq status: ${errorMessage(err)}`);
      return { ok: false, error: attempts.join("; "), attempts };
    }
    // Prefer an X tab the user already has open, then headless, then a new extension tab.
    order = [];
    if (available.extension && ctx.reuseExisting) {
      try {
        if ((await sq.findTab("extension", isXHomeUrl)) !== null) order.push("extension");
      } catch (err) {
        attempts.push(`extension tab lookup: ${errorMessage(err)}`);
      }
    }
    if (available.headless) order.push("headless");
    if (available.extension && !order.includes("extension")) order.push("extension");
    if (order.length === 0) {
      return {
        ok: false,
        error: `no available sq target for x (mode=${mode}, headless=${available.headless}, extension=${available.extension})`,
        attempts,
      };
    }
  }

  return snapshotFirstAvailable(
    sq,
    order,
    { ...SNAPSHOT_OPTS, reuseExisting: ctx.reuseExisting, allowOpenExtension: ctx.allowOpenExtension },
    snapshotToResult,
    attempts
  );
}

export const xSource: SourceDefinition = {
  name: "x",
  label: "X",
  targets: ["auto", "ardia", "headless", "extension"],
  pollIntervalSec: 20,
  pollInitialDelaySec: 4,
  create: (ctx) => new XSource(ctx),
  fetchOnce,
};
