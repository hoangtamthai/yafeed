// TimelineStore: the orchestration layer between sources, the database and
// live clients. It is source-agnostic — everything site-specific lives in
// src/source/<name>/.
//
// Per source it guarantees that only one operation (refresh, scroll, like)
// runs at a time, persists results, and broadcasts changes over SSE.

import { FeedDB } from "../../db/db.ts";
import { interleaveRoundRobin, toStoredPost } from "../../db/post.ts";
import type {
  FeedQuery,
  FeedQueryResult,
  FetchResult,
  PostRecord,
  ScrollMoreResult,
  ServerStatus,
  SourceMeta,
  SourceName,
  StoredPostInput,
  ToggleLikeResult,
} from "../../lib/types.ts";
import type { FeedSource } from "../../source/types.ts";
import { errorMessage, nowIso } from "../../utils/format.ts";
import { AsyncLock } from "../../utils/lock.ts";
import { EventBroker } from "./event-broker.ts";

export interface StoreOptions {
  dbPath: string;
  sources: FeedSource[];
  broker?: EventBroker;
}

export interface PollPlan {
  source: SourceName;
  intervalSec: number;
  initialDelaySec: number;
}

/** A source plus the lock that serializes all operations on it. */
interface SourceSlot {
  source: FeedSource;
  lock: AsyncLock;
}

/** Local like state wins over scraped state for this long (the page may lag behind). */
const RECENT_LIKE_TTL_MS = 30_000;

export class TimelineStore {
  readonly db: FeedDB;
  readonly broker: EventBroker;

  private readonly slots = new Map<SourceName, SourceSlot>();
  private readonly refreshingSources = new Set<SourceName>();
  private readonly manualRefreshingSources = new Set<SourceName>();
  private lastRefreshError: string | null = null;
  private lastRefreshAdded = 0;
  private lastRefreshDurationMs: Record<SourceName, number> = {};

  private pollerTimers: Array<ReturnType<typeof setTimeout>> = [];
  private readonly recentLikes = new Map<string, { liked: boolean; atMs: number }>();
  private closed = false;

  constructor(opts: StoreOptions) {
    this.db = new FeedDB(opts.dbPath);
    this.broker = opts.broker ?? new EventBroker();
    for (const source of opts.sources) {
      this.slots.set(source.name, { source, lock: new AsyncLock() });
    }
  }

  get sourceNames(): SourceName[] {
    return [...this.slots.keys()];
  }

  /** Resolves "both" / "all" / unknown to every source, a known name to just that one. */
  private select(selector: string | undefined): SourceName[] {
    return selector && this.slots.has(selector) ? [selector] : this.sourceNames;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  status(): ServerStatus {
    const activeSources = new Set([...this.refreshingSources, ...this.manualRefreshingSources]);
    const refreshing = activeSources.size > 0;
    return {
      lastFetchedAt: this.db.getLastFetchedAt(),
      refreshing,
      refreshSource: refreshing ? [...activeSources].sort().join(",") : null,
      lastRefreshError: this.lastRefreshError,
      lastRefreshAdded: this.lastRefreshAdded,
      lastRefreshDurationMs: { ...this.lastRefreshDurationMs },
      counts: this.db.getCounts(this.sourceNames),
      unseenCounts: this.db.getUnseenCounts(this.sourceNames),
      meta: this.db.getMeta(),
    };
  }

  queryFeed(opts: FeedQuery): FeedQueryResult {
    const source = opts.source && this.slots.has(opts.source) ? opts.source : "all";
    const page = this.db.queryFeed({ ...opts, source });
    return { ...page, status: this.status() };
  }

  // -------------------------------------------------------------------------
  // Persisting source results
  // -------------------------------------------------------------------------

  private publishStatus(): void {
    this.broker.publish("status", this.status());
  }

  /** Marks a source busy for the duration of `fn` (shown in the UI status). */
  private async busy<T>(name: SourceName, fn: () => Promise<T>): Promise<T> {
    this.refreshingSources.add(name);
    this.publishStatus();
    try {
      return await fn();
    } finally {
      this.refreshingSources.delete(name);
      this.publishStatus();
    }
  }

  private applyRecentLikesGuard(records: StoredPostInput[]): void {
    const now = Date.now();
    for (const [id, entry] of this.recentLikes) {
      if (now - entry.atMs > RECENT_LIKE_TTL_MS) this.recentLikes.delete(id);
    }
    if (this.recentLikes.size === 0) return;
    for (const rec of records) {
      const recent = this.recentLikes.get(rec.id);
      if (recent) rec.liked = recent.liked;
    }
  }

  /**
   * Stores a FetchResult: updates source meta, upserts posts and broadcasts.
   * `latest` posts are stamped "now" (newest first); `older` posts are placed
   * below the oldest post already stored for this source.
   */
  private commit(
    name: SourceName,
    res: FetchResult,
    startedMs: number,
    kind: "latest" | "older",
    broadcastInserted = true
  ): { inserted: PostRecord[]; updated: PostRecord[] } {
    const fetchedAt = nowIso();
    const durMs = Math.round(performance.now() - startedMs);
    const meta: SourceMeta = {
      ok: Boolean(res.ok),
      target: res.target ?? null,
      reusedTab: Boolean(res.reusedTab),
      rich: Boolean(res.rich),
      account: res.account ?? null,
      error: res.error ?? null,
      fetchedAt,
      durationMs: durMs,
    };
    if (res.newPostsQueued !== undefined) meta.newPostsQueued = res.newPostsQueued;
    if (res.news !== undefined) meta.news = res.news;

    const records: StoredPostInput[] = [];
    if (res.ok) {
      const rawPosts = res.posts ?? [];
      if (kind === "older") {
        const anchor = this.db.minSortKey(name) - 1.0;
        rawPosts.forEach((p, idx) => records.push(toStoredPost(name, p, fetchedAt, anchor - idx * 0.01)));
      } else {
        const baseTs = Date.now() / 1000;
        rawPosts.forEach((p, idx) => records.push(toStoredPost(name, p, fetchedAt, baseTs - idx * 0.001)));
      }
    }

    this.applyRecentLikesGuard(records);
    const { inserted, updated } = this.db.upsertPosts(records, { [name]: meta }, fetchedAt);
    this.lastRefreshDurationMs[name] = durMs;
    if (res.ok) {
      this.lastRefreshAdded = inserted.length;
      this.lastRefreshError = null;
    } else {
      this.lastRefreshError = `${name}: ${res.error ?? "failed"}`;
    }

    if (broadcastInserted && inserted.length > 0) {
      this.broker.publish(kind === "latest" ? "new_posts" : "older_posts", {
        posts: inserted,
        source: kind === "latest" ? "prepend" : "older",
      });
    }
    if (updated.length > 0) this.broker.publish("updated_posts", { posts: updated });
    this.publishStatus();
    return { inserted, updated };
  }

  // -------------------------------------------------------------------------
  // Refresh (top of timeline)
  // -------------------------------------------------------------------------

  private async refreshOne(name: SourceName, reload: boolean): Promise<FetchResult> {
    const { source } = this.slots.get(name)!;
    return this.busy(name, async () => {
      const started = performance.now();
      let res: FetchResult;
      try {
        res = await source.fetchLatest({ reload });
      } catch (err) {
        res = { ok: false, error: errorMessage(err) };
      }
      this.commit(name, res, started, "latest");
      return res;
    });
  }

  /**
   * Refreshes one source or all of them.
   * Background polls (`reload: false`) skip busy sources immediately; explicit
   * reloads (`reload: true`) wait briefly for an in-flight poll to finish so a
   * user refresh is not silently dropped.
   */
  async refresh(opts?: {
    source?: string;
    wait?: boolean;
    reload?: boolean;
    reloadBySource?: Record<SourceName, boolean>;
  }): Promise<{ started: boolean; status: ServerStatus }> {
    const tasks: Array<{
      name: SourceName;
      reload: boolean;
      release: (() => void) | null;
    }> = [];

    for (const name of this.select(opts?.source)) {
      const reload = opts?.reloadBySource?.[name] ?? Boolean(opts?.reload);
      const release = this.slots.get(name)!.lock.tryAcquire();
      if (release) {
        if (reload) this.manualRefreshingSources.add(name);
        tasks.push({ name, reload, release });
      } else if (reload && !this.manualRefreshingSources.has(name)) {
        this.manualRefreshingSources.add(name);
        tasks.push({ name, reload, release: null });
      }
    }
    if (tasks.length === 0) return { started: false, status: this.status() };

    if (tasks.some((t) => t.reload)) this.publishStatus();

    const run = async () => {
      const results = await Promise.allSettled(
        tasks.map(async ({ name, reload, release }) => {
          let held = release;
          try {
            if (!held) {
              held = await this.slots.get(name)!.lock.acquire(20_000);
              if (!held) return;
            }
            await this.refreshOne(name, reload);
          } finally {
            held?.();
            if (reload) {
              this.manualRefreshingSources.delete(name);
              this.publishStatus();
            }
          }
        })
      );
      for (const r of results) {
        if (r.status === "rejected") this.lastRefreshError = errorMessage(r.reason);
      }
    };

    if (opts?.wait) await run();
    else void run();
    return { started: true, status: this.status() };
  }

  // -------------------------------------------------------------------------
  // Scroll for older posts
  // -------------------------------------------------------------------------

  private async scrollOne(
    name: SourceName,
    feed: string,
    broadcastInserted = true
  ): Promise<ScrollMoreResult> {
    const fail = (error: string): ScrollMoreResult => ({
      ok: false,
      source: name,
      added: 0,
      posts: [],
      error,
      durationMs: 0,
      status: this.status(),
    });

    const { source, lock } = this.slots.get(name)!;
    if (!source.fetchOlder) return fail(`${name} does not support loading older posts`);
    const reason = source.unavailable?.("older");
    if (reason) return fail(reason);
    const release = lock.tryAcquire();
    if (!release) return fail(`${name} refresh already in progress`);

    try {
      return await this.busy(name, async () => {
        const started = performance.now();
        let res: FetchResult;
        try {
          res = await source.fetchOlder!({ feed });
        } catch (err) {
          res = { ok: false, error: errorMessage(err) };
        }
        const { inserted } = this.commit(name, res, started, "older", broadcastInserted);
        return {
          ok: Boolean(res.ok),
          source: name,
          added: inserted.length,
          posts: inserted,
          error: res.error ?? null,
          durationMs: Math.round(performance.now() - started),
          scrollInfo: res.scrollInfo ?? null,
          status: this.status(),
        };
      });
    } finally {
      release();
    }
  }

  async scrollMore(opts?: { source?: string; feed?: string }): Promise<ScrollMoreResult> {
    const feed = opts?.feed ?? "all";
    const names = this.select(opts?.source);
    if (names.length === 1) return this.scrollOne(names[0]!, feed, true);

    const started = performance.now();
    const all = await Promise.all(names.map((n) => this.scrollOne(n, feed, false)));
    const posts = interleaveRoundRobin(all.map((r) => (r.ok ? r.posts : [])));
    if (posts.length > 0) {
      this.broker.publish("older_posts", { posts, source: "older" });
    }
    const errors = all.filter((r) => !r.ok && r.error).map((r) => `${r.source}: ${r.error}`);
    return {
      ok: all.some((r) => r.ok),
      added: posts.length,
      posts,
      error: errors.length > 0 ? errors.join("; ") : null,
      durationMs: Math.round(performance.now() - started),
      results: Object.fromEntries(
        all.map((r) => [r.source!, { ok: r.ok, added: r.added, error: r.error ?? null }])
      ),
      status: this.status(),
    };
  }

  // -------------------------------------------------------------------------
  // Seen tracking
  // -------------------------------------------------------------------------

  markSeen(ids: readonly string[]): { marked: number; status: ServerStatus } {
    const clean = ids
      .map((id) => String(id ?? "").trim())
      .filter(Boolean)
      .slice(0, 500);
    const marked = this.db.markSeen(clean, nowIso());
    const status = this.status();
    if (marked > 0) {
      this.broker.publish("posts_seen", { ids: clean });
      this.broker.publish("status", status);
    }
    return { marked, status };
  }

  markAllSeen(opts?: { source?: string; feed?: string }): { marked: number; status: ServerStatus } {
    const source = opts?.source && this.slots.has(opts.source) ? opts.source : "all";
    const feed = opts?.feed === "for_you" || opts?.feed === "following" ? opts.feed : "all";
    const marked = this.db.markAllSeen({ source, feed }, nowIso());
    const status = this.status();
    if (marked > 0) {
      this.broker.publish("posts_seen", { all: true, source, feed });
      this.broker.publish("status", status);
    }
    return { marked, status };
  }

  // -------------------------------------------------------------------------
  // Likes
  // -------------------------------------------------------------------------

  async toggleLike(postId: string, desired: boolean | null = null): Promise<ToggleLikeResult> {
    const started = performance.now();
    const post = this.db.getPost(postId);
    if (!post) return { ok: false, statusCode: 404, error: "Post not found" };
    const postUrl = String(post.url ?? "").trim();
    if (!postUrl) return { ok: false, statusCode: 400, error: "Post has no permalink URL to like" };

    const slot = this.slots.get(post.source);
    if (!slot?.source.setLike) {
      return { ok: false, statusCode: 400, error: `Liking is not supported for source: ${post.source}` };
    }
    const reason = slot.source.unavailable?.("like");
    if (reason) return { ok: false, statusCode: 502, error: reason };

    const release = await slot.lock.acquire(20_000);
    if (!release) {
      return { ok: false, statusCode: 409, error: `${post.source} tab is busy; try again in a moment` };
    }
    let res;
    try {
      res = await slot.source.setLike(postUrl, desired);
    } catch (err) {
      res = { ok: false, error: errorMessage(err) };
    } finally {
      release();
    }
    if (!res.ok) return { ok: false, statusCode: 502, error: res.error ?? "Failed to toggle like" };

    // Prefer the count the site returned; otherwise adjust the stored count by ±1.
    const nextLiked = Boolean(res.liked);
    const stats = { ...post.stats };
    if (res.likes !== undefined && res.likes !== null && String(res.likes).trim() !== "") {
      stats.likes = String(res.likes).trim();
    } else if (res.toggled && post.liked !== nextLiked) {
      const raw = stats.likes !== undefined && stats.likes !== null ? String(stats.likes).trim() : "";
      if (/^\d+$/.test(raw)) {
        stats.likes = String(Math.max(0, Number.parseInt(raw, 10) + (nextLiked ? 1 : -1)));
      } else if (!raw && nextLiked) {
        stats.likes = "1";
      }
    }

    const updatedPost = this.db.updateLike(postId, nextLiked, stats, nowIso()) ?? {
      ...post,
      liked: nextLiked,
      stats,
    };
    this.recentLikes.set(postId, { liked: updatedPost.liked, atMs: Date.now() });
    this.broker.publish("updated_posts", { posts: [updatedPost] });
    return {
      ok: true,
      post: updatedPost,
      liked: updatedPost.liked,
      toggled: Boolean(res.toggled),
      method: res.method,
      durationMs: Math.round(performance.now() - started),
    };
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Starts one self-rescheduling poll loop per source (interval <= 0 disables it). */
  startPoller(plan: PollPlan[]): void {
    for (const { source, intervalSec, initialDelaySec } of plan) {
      if (intervalSec <= 0 || this.closed || !this.slots.has(source)) continue;
      const tick = async () => {
        if (this.closed) return;
        await this.refresh({ source, wait: true, reload: false });
        if (this.closed) return;
        this.pollerTimers.push(setTimeout(tick, intervalSec * 1000));
      };
      this.pollerTimers.push(setTimeout(tick, Math.min(intervalSec, initialDelaySec) * 1000));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.pollerTimers) clearTimeout(t);
    this.pollerTimers = [];
    this.broker.closeAll();
    await Promise.allSettled([...this.slots.values()].map((s) => s.source.close()));
    this.db.close();
  }
}
