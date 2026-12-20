// The warm X tab: one background tab in a dedicated Ardia session
// ("yafeed-x"), reused across polls so X never needs a cold page load.

import type { FetchResult, LikeResult, RawPost } from "../../lib/types.ts";
import { ArdiaSession } from "../../utils/browser/ardia.ts";
import { errorMessage, formatCompactCount } from "../../utils/format.ts";
import { AsyncLock } from "../../utils/lock.ts";
import { buildFetchScript, buildLikeScript, buildScrollScript } from "./page-scripts.ts";
import { isXHomeUrl, parseXPostId, X_HOME_URL } from "./urls.ts";

/** Maps the object returned by X_EXTRACT_JS to a FetchResult. */
export function extractValueToResult(
  val: Record<string, unknown>,
  extra: Partial<FetchResult>
): FetchResult {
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

export class WarmArdiaXTab {
  private readonly ardia: ArdiaSession;
  private readonly label: string;
  private readonly lock = new AsyncLock();
  private tabId: string | null = null;

  constructor(bin: string, opts?: { session?: string; label?: string }) {
    this.ardia = new ArdiaSession(bin, opts?.session ?? "yafeed-x");
    this.label = opts?.label ?? "yafeed-x";
  }

  /** Finds (or opens) the single X home tab owned by our session, closing any strays. */
  private async ensureTabUnlocked(): Promise<{ tabId: string; reused: boolean }> {
    if (this.tabId) return { tabId: this.tabId, reused: true };

    const tabs = await this.ardia.listTabs();
    const owned = tabs.filter(
      (t) => Boolean(t.tabId) && (t.label === this.label || t.openedBy === this.ardia.session)
    );
    const xOwned = owned.filter((t) => isXHomeUrl(String(t.url ?? "")));
    const keep = xOwned.length > 0 ? String(xOwned[0]!.tabId) : null;

    for (const extra of owned) {
      const tid = String(extra.tabId);
      if (tid !== keep) await this.ardia.closeTabQuietly(tid);
    }
    if (keep) {
      this.tabId = keep;
      return { tabId: keep, reused: true };
    }

    this.tabId = await this.ardia.openBackgroundTab(X_HOME_URL, this.label);
    return { tabId: this.tabId, reused: false };
  }

  private async closeUnlocked(): Promise<void> {
    this.tabId = null;
    await this.ardia.closeQuietly();
  }

  /** Runs `op` on the tab; on error resets the tab and retries once. */
  private withTabRetry(
    failMessage: string,
    op: (tab: { tabId: string; reused: boolean }) => Promise<FetchResult>
  ): Promise<FetchResult> {
    return this.lock.runExclusive(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await op(await this.ensureTabUnlocked());
        } catch (err) {
          await this.closeUnlocked();
          if (attempt === 1) return { ok: false, target: "ardia", error: errorMessage(err) };
        }
      }
      return { ok: false, target: "ardia", error: failMessage };
    });
  }

  fetch(opts?: { reloadPage?: boolean; fetchBothFeeds?: boolean }): Promise<FetchResult> {
    const reloadPage = Boolean(opts?.reloadPage);
    const fetchBothFeeds = Boolean(opts?.fetchBothFeeds);
    return this.withTabRetry("failed to fetch X via Ardia", async ({ tabId, reused }) => {
      const script = buildFetchScript(tabId, {
        reloadPage: reloadPage && reused,
        fetchBothFeeds,
        waitForArticles: !reused,
      });
      const val = await this.ardia.script(script, 40_000);
      return extractValueToResult(val, { reusedTab: reused, tabId });
    });
  }

  scrollMore(opts?: { feed?: string }): Promise<FetchResult> {
    const wanted = opts?.feed === "for_you" || opts?.feed === "following" ? opts.feed : "all";
    return this.withTabRetry("failed to scroll X via Ardia", async ({ tabId, reused }) => {
      const val = await this.ardia.script(buildScrollScript(tabId, reused, wanted), 35_000);
      return {
        ...extractValueToResult(val, { reusedTab: reused, tabId }),
        scrollInfo: (val.scrollInfo as Record<string, unknown> | null | undefined) ?? null,
      };
    });
  }

  async toggleLike(postUrl: string, desired: boolean | null = null): Promise<LikeResult> {
    const tweetId = parseXPostId(postUrl);
    if (!tweetId) return { ok: false, error: "Invalid X post URL" };

    return this.lock.runExclusive(async () => {
      let forceRefreshOps = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { tabId } = await this.ensureTabUnlocked();
          const script = buildLikeScript(tabId, tweetId, desired, forceRefreshOps);
          const val = await this.ardia.script(script, 25_000);
          if (!val.ok) {
            if (attempt === 0 && val.retryable) {
              if (val.resetTab) await this.closeUnlocked();
              if (val.resetOps) forceRefreshOps = true;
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
          if (attempt === 0) {
            await this.closeUnlocked();
            continue;
          }
          return { ok: false, error: errorMessage(err) };
        }
      }
      return { ok: false, error: "X GraphQL mutation failed" };
    });
  }

  async close(): Promise<void> {
    await this.lock.runExclusive(() => this.closeUnlocked());
  }
}
