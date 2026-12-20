// Threads (threads.com) source.
//
// Strategies for target "auto":
//   1. headless   – warm tab in sq's headless browser (rich DOM extraction, likes, scroll)
//   2. extension  – snapshot of a Threads tab in the user's browser via sq (text parsing)

import type { FetchResult, LikeResult } from "../../lib/types.ts";
import { snapshotFirstAvailable, SqClient, type SqTarget } from "../../utils/browser/sq.ts";
import { errorMessage } from "../../utils/format.ts";
import type { FeedSource, SourceContext, SourceDefinition } from "../types.ts";
import { threadsSnapshotToResult } from "./snapshot.ts";
import { isThreadsHomeUrl, THREADS_HOME_URL } from "./urls.ts";
import { WarmThreadsTab } from "./warm-tab.ts";

const SNAPSHOT_OPTS = { label: "threads", url: THREADS_HOME_URL, urlMatcher: isThreadsHomeUrl } as const;

class ThreadsSource implements FeedSource {
  readonly name = "threads";
  private readonly target: string;
  private readonly sq: SqClient;
  private readonly warm: WarmThreadsTab;
  private readonly allowOpenExtension: boolean;

  constructor(ctx: SourceContext) {
    this.target = ctx.target;
    this.sq = new SqClient({ ...ctx.sq, timeoutMs: ctx.sqTimeoutMs ?? 45_000 });
    this.warm = new WarmThreadsTab(this.sq);
    this.allowOpenExtension = ctx.allowOpenExtension;
  }

  /** Snapshot a Threads tab in the user's browser (reusing an open one if possible). */
  private fetchViaExtension(): Promise<FetchResult> {
    return snapshotFirstAvailable(
      this.sq,
      ["extension"],
      { ...SNAPSHOT_OPTS, reuseExisting: true, allowOpenExtension: this.allowOpenExtension },
      threadsSnapshotToResult
    );
  }

  async fetchLatest({ reload }: { reload: boolean }): Promise<FetchResult> {
    if (this.target === "extension") return this.fetchViaExtension();

    const res = await this.warm.fetch({ reloadPage: reload });
    if (res.ok || this.target !== "auto") return res;

    const { extension } = await this.sq.availableTargets();
    return extension ? this.fetchViaExtension() : res;
  }

  async fetchOlder(): Promise<FetchResult> {
    return this.warm.scrollMore();
  }

  async setLike(postUrl: string, desired: boolean | null): Promise<LikeResult> {
    return this.warm.toggleLike(postUrl, desired);
  }

  async close(): Promise<void> {
    await this.warm.close();
  }
}

/** CLI: snapshot via temporary tabs (or an already-open extension tab). */
async function fetchOnce(ctx: SourceContext): Promise<FetchResult> {
  const sq = new SqClient({ ...ctx.sq, timeoutMs: ctx.sqTimeoutMs ?? 45_000 });
  const mode = ctx.target;
  let order: SqTarget[];
  if (mode === "headless" || mode === "extension") {
    order = [mode];
  } else {
    let available: { headless: boolean; extension: boolean };
    try {
      available = await sq.availableTargets();
    } catch (err) {
      return { ok: false, error: `sq status: ${errorMessage(err)}` };
    }
    order = [];
    if (available.headless) order.push("headless");
    if (available.extension) order.push("extension");
    if (order.length === 0) {
      return {
        ok: false,
        error: `no available sq target for threads (mode=${mode}, headless=${available.headless}, extension=${available.extension})`,
        attempts: [],
      };
    }
  }
  return snapshotFirstAvailable(
    sq,
    order,
    { ...SNAPSHOT_OPTS, reuseExisting: ctx.reuseExisting, allowOpenExtension: ctx.allowOpenExtension },
    threadsSnapshotToResult
  );
}

export const threadsSource: SourceDefinition = {
  name: "threads",
  label: "Threads",
  targets: ["auto", "headless", "extension"],
  pollIntervalSec: 60,
  pollInitialDelaySec: 8,
  create: (ctx) => new ThreadsSource(ctx),
  fetchOnce,
};
