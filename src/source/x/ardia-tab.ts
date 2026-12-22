// The warm X tab: one background tab in a dedicated Ardia session
// ("yafeed-x"), reused across polls so X never needs a cold page load.
//
// Resilience principles:
//   - Never destroy the warm tab on transient errors (network blips, timeouts,
//     GraphQL hiccups, waking from Chromium tab discard).
//   - Prefer in-place recovery (navigate back to /home, soft-reload once if
//     genuinely blank) over closing and recreating the tab.
//   - Only reopen a tab when Ardia confirms the tab is genuinely gone, and
//     only close tabs on explicit shutdown (`close()`) or duplicate cleanup.

import type { FetchResult, LikeResult, RawPost } from "../../lib/types.ts";
import {
  ArdiaSession,
  type ArdiaTabInfo,
  isArdiaTabGoneError,
  isArdiaUnreachableError,
} from "../../utils/browser/ardia.ts";
import { errorMessage, formatCompactCount } from "../../utils/format.ts";
import { AsyncLock } from "../../utils/lock.ts";
import { buildFetchScript, buildLikeScript, buildScrollScript } from "./page-scripts.ts";
import { isXHomeUrl, isXUrl, parseXPostId, X_HOME_URL } from "./urls.ts";

/** Maps the object returned by X extraction scripts to a FetchResult. */
export function extractValueToResult(
  val: Record<string, unknown>,
  extra: Partial<FetchResult>
): FetchResult {
  if (val.loginRequired) {
    return {
      ok: false,
      target: "ardia",
      rich: true,
      ...extra,
      url: String(val.url ?? X_HOME_URL),
      title: String(val.title ?? "Log in to X"),
      error: "X tab in Ardia requires login",
    };
  }
  return {
    ok: true,
    target: "ardia",
    rich: true,
    ...extra,
    url: String(val.url ?? X_HOME_URL),
    title: String(val.title ?? "Home / X"),
    account: (val.account as string | null | undefined) ?? null,
    newPostsQueued: (val.newPostsQueued as number | null | undefined) ?? null,
    news: Array.isArray(val.news) ? (val.news as string[]) : [],
    posts: Array.isArray(val.posts) ? (val.posts as RawPost[]) : [],
  };
}

interface EnsuredTab {
  tabId: string;
  reused: boolean;
  navigateHome: boolean;
}

export class WarmArdiaXTab {
  private readonly ardia: ArdiaSession;
  private readonly label: string;
  private readonly lock = new AsyncLock();
  private tabId: string | null = null;

  constructor(bin: string, opts?: { session?: string; label?: string }) {
    this.ardia = new ArdiaSession(bin, opts?.session ?? "yafeed-x", { persistent: true });
    this.label = opts?.label ?? "yafeed-x";
  }

  private pickBestOwnedTab(owned: ArdiaTabInfo[]): ArdiaTabInfo | null {
    return (
      owned.find((t) => isXHomeUrl(String(t.url ?? ""))) ??
      owned.find((t) => isXUrl(String(t.url ?? ""))) ??
      owned.find((t) => String(t.url ?? "") === "about:blank") ??
      owned[0] ??
      null
    );
  }

  /**
   * Finds (or opens) the single X tab owned by our session.
   * Reuses an owned tab even if it drifted off `/home` (the script navigates it
   * gently instead of closing and recreating), closing only genuine duplicates.
   */
  private async ensureTabUnlocked(): Promise<EnsuredTab> {
    if (this.tabId) return { tabId: this.tabId, reused: true, navigateHome: false };

    const tabs = await this.ardia.listTabs();
    const owned = tabs.filter(
      (t) => Boolean(t.tabId) && (t.label === this.label || t.openedBy === this.ardia.session)
    );
    const keep = this.pickBestOwnedTab(owned);

    if (keep?.tabId) {
      const keepId = String(keep.tabId);
      for (const extra of owned) {
        const tid = String(extra.tabId);
        if (tid !== keepId) await this.ardia.closeTabQuietly(tid);
      }
      this.tabId = keepId;
      return {
        tabId: keepId,
        reused: true,
        navigateHome: !isXHomeUrl(String(keep.url ?? "")),
      };
    }

    this.tabId = await this.ardia.openBackgroundTab(X_HOME_URL, this.label);
    return { tabId: this.tabId, reused: false, navigateHome: false };
  }

  /**
   * Checks whether `this.tabId` is still present in Ardia; clears the cached id
   * ONLY if the tab is genuinely gone (never closes a live tab).
   */
  private async verifyCachedTabUnlocked(): Promise<boolean> {
    if (!this.tabId) return false;
    try {
      const tabs = await this.ardia.listTabs();
      const stillAlive = tabs.some((t) => String(t.tabId ?? "") === this.tabId);
      if (!stillAlive) this.tabId = null;
      return stillAlive;
    } catch {
      return true;
    }
  }

  private async closeUnlocked(): Promise<void> {
    this.tabId = null;
    await this.ardia.closeQuietly();
  }

  /**
   * Runs `op` on the warm tab with non-destructive recovery:
   * - Ardia unreachable -> fail immediately without touching tabs.
   * - Tab genuinely gone -> clear `this.tabId` (don't `close`) and reopen once.
   * - Blank/stuck page (`empty`) -> soft-reload the SAME tab once.
   * - Transient timeout/error -> verify tab liveness without closing it and retry once.
   */
  private withTabRetry(
    failMessage: string,
    op: (tab: EnsuredTab, recovery: { softReload: boolean }) => Promise<{
      result: FetchResult;
      retrySoftReload?: boolean;
    }>
  ): Promise<FetchResult> {
    return this.lock.runExclusive(async () => {
      let softReload = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const tab = await this.ensureTabUnlocked();
          const { result, retrySoftReload } = await op(tab, { softReload });
          if (attempt === 0 && retrySoftReload) {
            softReload = true;
            continue;
          }
          return result;
        } catch (err) {
          if (isArdiaUnreachableError(err)) {
            return { ok: false, target: "ardia", error: errorMessage(err) };
          }
          if (isArdiaTabGoneError(err)) {
            this.tabId = null;
            softReload = false;
          } else {
            await this.verifyCachedTabUnlocked();
          }
          if (attempt === 1) {
            return { ok: false, target: "ardia", error: errorMessage(err) };
          }
        }
      }
      return { ok: false, target: "ardia", error: failMessage };
    });
  }

  fetch(opts?: { reloadPage?: boolean; fetchBothFeeds?: boolean }): Promise<FetchResult> {
    const reloadPage = Boolean(opts?.reloadPage);
    const fetchBothFeeds = Boolean(opts?.fetchBothFeeds);
    return this.withTabRetry(
      "failed to fetch X via Ardia",
      async ({ tabId, reused, navigateHome }, { softReload }) => {
        const script = buildFetchScript(tabId, {
          reloadPage,
          fetchBothFeeds,
          waitForArticles: !reused,
          navigateHome,
          softReload,
        });
        const val = await this.ardia.script(script, 30_000);
        const result = extractValueToResult(val, { reusedTab: reused, tabId });
        const retrySoftReload = Boolean(result.ok && val.empty && !val.loginRequired && reused && !softReload);
        return { result, retrySoftReload };
      }
    );
  }

  scrollMore(opts?: { feed?: string }): Promise<FetchResult> {
    const wanted = opts?.feed === "for_you" || opts?.feed === "following" ? opts.feed : "all";
    return this.withTabRetry(
      "failed to scroll X via Ardia",
      async ({ tabId, reused, navigateHome }, { softReload }) => {
        const val = await this.ardia.script(
          buildScrollScript(tabId, reused, wanted, { navigateHome, softReload }),
          30_000
        );
        const base = extractValueToResult(val, { reusedTab: reused, tabId });
        const result: FetchResult = {
          ...base,
          scrollInfo: (val.scrollInfo as Record<string, unknown> | null | undefined) ?? null,
        };
        const retrySoftReload = Boolean(
          result.ok && (result.posts?.length ?? 0) === 0 && !val.loginRequired && reused && !softReload
        );
        return { result, retrySoftReload };
      }
    );
  }

  async toggleLike(postUrl: string, desired: boolean | null = null): Promise<LikeResult> {
    const tweetId = parseXPostId(postUrl);
    if (!tweetId) return { ok: false, error: "Invalid X post URL" };

    return this.lock.runExclusive(async () => {
      let forceRefreshOps = false;
      let softReload = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { tabId, navigateHome } = await this.ensureTabUnlocked();
          const script = buildLikeScript(tabId, tweetId, desired, forceRefreshOps, {
            navigateHome,
            softReload,
          });
          const val = await this.ardia.script(script, 25_000);
          if (!val.ok) {
            if (attempt === 0 && val.retryable) {
              if (val.resetOps) forceRefreshOps = true;
              if (val.needsHeal) softReload = true;
              continue;
            }
            return { ok: false, error: String(val.error ?? "X GraphQL mutation failed") };
          }
          const likes =
            typeof val.favoriteCount === "number" ? formatCompactCount(val.favoriteCount) : null;
          return {
            ok: true,
            liked: Boolean(val.liked),
            likes,
            toggled: Boolean(val.toggled),
            method: "relay-graphql",
          };
        } catch (err) {
          if (isArdiaUnreachableError(err)) {
            return { ok: false, error: errorMessage(err) };
          }
          if (isArdiaTabGoneError(err)) {
            this.tabId = null;
            softReload = false;
          } else {
            await this.verifyCachedTabUnlocked();
          }
          if (attempt === 0) continue;
          return { ok: false, error: errorMessage(err) };
        }
      }
      return { ok: false, error: "X GraphQL mutation failed" };
    });
  }

  /** Detaches the persistent Ardia stdio transport without closing the browser tab. */
  detach(): void {
    this.ardia.dispose();
  }

  async close(): Promise<void> {
    await this.lock.runExclusive(() => this.closeUnlocked());
  }
}
