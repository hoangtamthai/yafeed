import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchResult } from "../../lib/types.ts";
import type { FeedSource } from "../../source/types.ts";
import { buildFetchScript } from "../../source/x/page-scripts.ts";
import { EventBroker } from "./event-broker.ts";
import { TimelineStore } from "./timeline-service.ts";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "yafeed-store-test-"));
  tempDirs.push(dir);
  return join(dir, "feed.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TimelineStore refresh & scrollMore", () => {
  test("explicit reload refresh waits for an in-flight background poll instead of skipping the source", async () => {
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });

    const calls: boolean[] = [];
    const xSource: FeedSource = {
      name: "x",
      async fetchLatest({ reload }): Promise<FetchResult> {
        calls.push(reload);
        if (!reload) await pollGate;
        return {
          ok: true,
          posts: [
            {
              id: `x:post-${calls.length}`,
              author: "alice",
              handle: "@alice",
              text: `post ${calls.length}`,
              url: `https://x.com/alice/status/${calls.length}`,
            },
          ],
        };
      },
      async close() {},
    };

    const store = new TimelineStore({ dbPath: createTempDbPath(), sources: [xSource] });
    try {
      // Start a background poll (reload: false) that holds the lock
      const bg = await store.refresh({ source: "x", reload: false, wait: false });
      expect(bg.started).toBe(true);
      expect(calls).toEqual([false]);

      // Trigger an explicit user refresh (reload: true) while the poll is still running
      const manualPromise = store.refresh({ source: "x", reload: true, wait: true });

      // Release the background poll; manual refresh should run right after
      releasePoll();
      const manual = await manualPromise;
      expect(manual.started).toBe(true);
      expect(calls).toEqual([false, true]);
      expect(store.status().counts.x).toBe(2);
      expect(store.status().refreshing).toBe(false);
    } finally {
      await store.close();
    }
  });

  test("scrollMore interleaves posts across sources in both HTTP result and SSE event", async () => {
    const makeSource = (name: string): FeedSource => ({
      name,
      async fetchLatest(): Promise<FetchResult> {
        return { ok: true, posts: [] };
      },
      async fetchOlder(): Promise<FetchResult> {
        return {
          ok: true,
          posts: [1, 2, 3].map((n) => ({
            id: `${name}:old-${n}`,
            author: `${name}-author`,
            handle: `@${name}`,
            text: `${name} older ${n}`,
            url: `https://example.com/${name}/${n}`,
          })),
        };
      },
      async close() {},
    });

    const published: Array<{ event: string; payload: unknown }> = [];
    const broker = new EventBroker();
    const origPublish = broker.publish.bind(broker);
    broker.publish = (event: string, payload: unknown) => {
      published.push({ event, payload });
      origPublish(event, payload);
    };

    const store = new TimelineStore({
      dbPath: createTempDbPath(),
      sources: [makeSource("x"), makeSource("threads")],
      broker,
    });
    try {
      const res = await store.scrollMore({ source: "both" });
      expect(res.ok).toBe(true);
      expect(res.posts.map((p) => p.source)).toEqual(["x", "threads", "x", "threads", "x", "threads"]);

      const olderEvents = published.filter((e) => e.event === "older_posts");
      expect(olderEvents.length).toBe(1);
      const eventPosts = (olderEvents[0]!.payload as { posts: Array<{ source: string }> }).posts;
      expect(eventPosts.map((p) => p.source)).toEqual(["x", "threads", "x", "threads", "x", "threads"]);
    } finally {
      await store.close();
    }
  });
});

describe("X buildFetchScript", () => {
  test("generates valid JS that reloads on reloadPage=true and falls back to reload on stalled queue", () => {
    const reloadScript = buildFetchScript("t1", {
      reloadPage: true,
      fetchBothFeeds: true,
      waitForArticles: false,
    });
    const pollScript = buildFetchScript("t1", {
      reloadPage: false,
      fetchBothFeeds: false,
      waitForArticles: false,
    });

    // Both scripts must parse cleanly as async function bodies
    new Function("attachTab", "sleep", `return (async () => {${reloadScript}})`);
    new Function("attachTab", "sleep", `return (async () => {${pollScript}})`);

    expect(reloadScript).toContain("/^Show\\s+\\d+\\s+posts?$/i");
    expect(reloadScript).toContain("await p.reload();");
    expect(pollScript).toContain("if (await hasShowQueued())");
  });
});
