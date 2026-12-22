// The warm Threads tab: one tab in sq's headless browser, reused across polls.

import type { FetchResult, LikeResult, RawPost } from "../../lib/types.ts";
import { isErrorPage, SqClient, SqError } from "../../utils/browser/sq.ts";
import { errorMessage, formatCompactCount } from "../../utils/format.ts";
import { AsyncLock } from "../../utils/lock.ts";
import { buildLikeScript, THREADS_EXTRACT_JS, THREADS_SCROLL_JS } from "./page-scripts.ts";
import { threadsSnapshotToResult } from "./snapshot.ts";
import { isThreadsHomeUrl, parseThreadsMediaId, THREADS_HOME_URL } from "./urls.ts";

const TARGET = "headless";

export class WarmThreadsTab {
  private readonly sq: SqClient;
  private readonly lock = new AsyncLock();
  private tabId: string | null = null;

  constructor(sq: SqClient) {
    this.sq = sq;
  }

  /** Reuses an open headless Threads home tab (closing duplicates) or opens one. */
  private async ensureTabUnlocked(): Promise<{ tabId: string; reused: boolean }> {
    if (this.tabId !== null) return { tabId: this.tabId, reused: true };
    try {
      const tabs = await this.sq.tabs(TARGET);
      const thTabs = tabs.filter((t) => t.tabId !== undefined && isThreadsHomeUrl(String(t.url ?? "")));
      if (thTabs.length > 0) {
        const keep = String(thTabs[0]!.tabId);
        for (const extra of thTabs.slice(1)) {
          try {
            await this.sq.closeTab(String(extra.tabId), TARGET);
          } catch {
            // best-effort cleanup
          }
        }
        this.tabId = keep;
        return { tabId: keep, reused: true };
      }
    } catch {
      // fall through to opening a new tab
    }
    const opened = await this.sq.openTab(THREADS_HOME_URL, TARGET);
    if (opened.tabId === undefined || opened.tabId === null) {
      throw new SqError("headless open for Threads returned no tabId");
    }
    this.tabId = String(opened.tabId);
    return { tabId: this.tabId, reused: false };
  }

  private async waitForPostsUnlocked(
    tabId: string,
    timeoutMs = 12_000,
    waitReloadClear = false
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const expr = waitReloadClear
      ? '!window.__yafeedReloading && document.querySelectorAll(\'a[href*="/post/"]\').length > 0'
      : 'document.querySelectorAll(\'a[href*="/post/"]\').length > 0';
    while (Date.now() < deadline) {
      try {
        const ready = await this.sq.evaluate(tabId, expr, TARGET);
        if (ready === true) return;
      } catch {
        // Navigation may briefly invalidate the execution context while reloading.
        if (!waitReloadClear) return;
      }
      await Bun.sleep(400);
    }
  }

  /** Rich DOM extraction; falls back to parsing a text snapshot when it yields nothing. */
  private async extractUnlocked(tabId: string): Promise<FetchResult> {
    try {
      const data = await this.sq.evaluate<Record<string, unknown>>(tabId, THREADS_EXTRACT_JS, TARGET);
      if (data && Array.isArray(data.posts) && data.posts.length > 0) {
        const rawAcct = data.account ? String(data.account).replace(/^@/, "") : null;
        return {
          ok: true,
          target: TARGET,
          reusedTab: true,
          tabId,
          url: String(data.url ?? THREADS_HOME_URL),
          title: String(data.title ?? "Home • Threads"),
          account: rawAcct ? `@${rawAcct}` : null,
          posts: data.posts as RawPost[],
          rich: true,
        };
      }
    } catch {
      // fall back to snapshot
    }

    const snap = await this.sq.snapshot(tabId, TARGET);
    const err = isErrorPage(snap);
    if (err) throw new SqError(`threads on headless hit ${err}`);
    const { rawText: _raw, ...res } = threadsSnapshotToResult({ snap, target: TARGET, tabId, reused: true });
    return res;
  }

  async fetch(opts?: { reloadPage?: boolean }): Promise<FetchResult> {
    const reloadPage = Boolean(opts?.reloadPage);
    return this.lock.runExclusive(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { tabId, reused } = await this.ensureTabUnlocked();
          if (reloadPage && reused) {
            await this.sq.evaluate(tabId, "window.__yafeedReloading = 1; location.reload(); true", TARGET);
            await Bun.sleep(600);
            await this.waitForPostsUnlocked(tabId, 12_000, true);
          } else if (!reused) {
            await this.waitForPostsUnlocked(tabId, 10_000);
          }
          const out = await this.extractUnlocked(tabId);
          out.reusedTab = reused;
          return out;
        } catch (err) {
          await this.closeUnlocked();
          if (attempt === 1) return { ok: false, target: TARGET, error: errorMessage(err) };
        }
      }
      return { ok: false, target: TARGET, error: "failed to fetch Threads" };
    });
  }

  async scrollMore(): Promise<FetchResult> {
    return this.lock.runExclusive(async () => {
      try {
        const { tabId, reused } = await this.ensureTabUnlocked();
        if (!reused) await this.waitForPostsUnlocked(tabId, 10_000);
        const beforeInfo = await this.sq.evaluate<Record<string, unknown>>(tabId, THREADS_SCROLL_JS, TARGET);
        await Bun.sleep(1800);
        const out = await this.extractUnlocked(tabId);
        out.reusedTab = reused;
        out.scrollInfo = beforeInfo;
        return out;
      } catch (err) {
        await this.closeUnlocked();
        return { ok: false, target: TARGET, error: errorMessage(err) };
      }
    });
  }

  async toggleLike(postUrl: string, desired: boolean | null = null): Promise<LikeResult> {
    const mediaID = parseThreadsMediaId(postUrl);
    if (!mediaID) return { ok: false, error: "Invalid Threads post URL" };

    return this.lock.runExclusive(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { tabId, reused } = await this.ensureTabUnlocked();
          if (!reused) await this.waitForPostsUnlocked(tabId, 10_000);

          const res = await this.sq.evaluate<{
            ok?: boolean;
            liked?: boolean;
            likeCount?: number | null;
            toggled?: boolean;
            retryable?: boolean;
            error?: string;
          }>(tabId, buildLikeScript(mediaID, desired), TARGET, 25_000);

          if (!res?.ok) {
            if (attempt === 0 && res?.retryable) {
              await this.closeUnlocked();
              continue;
            }
            return { ok: false, error: String(res?.error ?? "Threads mutation failed") };
          }

          const likes = typeof res.likeCount === "number" ? formatCompactCount(res.likeCount) : null;
          return {
            ok: true,
            liked: Boolean(res.liked),
            likes,
            toggled: Boolean(res.toggled),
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
      return { ok: false, error: "Threads mutation failed" };
    });
  }

  private async closeUnlocked(): Promise<void> {
    if (this.tabId !== null) {
      try {
        await this.sq.closeTab(this.tabId, TARGET);
      } catch {
        // ignore
      }
      this.tabId = null;
    }
  }

  async close(): Promise<void> {
    await this.lock.runExclusive(() => this.closeUnlocked());
  }
}
