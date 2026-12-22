import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedDB } from "./db.ts";
import {
  decodeMixedCursor,
  encodeCursor,
  encodeMixedCursor,
  interleaveRoundRobin,
  MAX_SOURCE_STREAK,
  toStoredPost,
} from "./post.ts";
import type { PostRecord, StoredPostInput } from "../lib/types.ts";

const tempDirs: string[] = [];

function createTempDb(): FeedDB {
  const dir = mkdtempSync(join(tmpdir(), "yafeed-mix-test-"));
  tempDirs.push(dir);
  return new FeedDB(join(dir, "feed.db"));
}

function makeBatch(
  source: string,
  count: number,
  baseSortKey: number,
  opts?: { prefix?: string; textPrefix?: string }
): StoredPostInput[] {
  const now = "2026-12-22T00:00:00.000Z";
  const prefix = opts?.prefix ?? source;
  const textPrefix = opts?.textPrefix ?? `Post from ${source}`;
  return Array.from({ length: count }, (_, idx) =>
    toStoredPost(
      source,
      {
        id: `${source}:${prefix}-${idx}`,
        author: `${source}-user-${idx}`,
        handle: `@${source}_${idx}`,
        text: `${textPrefix} #${idx}`,
        url: `https://example.com/${source}/${prefix}-${idx}`,
      },
      now,
      baseSortKey - idx * 0.001
    )
  );
}

function paginateAll(db: FeedDB, query: Parameters<FeedDB["queryFeed"]>[0]): PostRecord[] {
  const out: PostRecord[] = [];
  let cursor: string | null | undefined = query.before;
  for (let guard = 0; guard < 100; guard++) {
    const page = db.queryFeed({ ...query, before: cursor });
    out.push(...page.items);
    if (!page.hasMore) break;
    expect(page.nextCursor).toBeTruthy();
    cursor = page.nextCursor;
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("mixed cursor & helpers", () => {
  test("encodeMixedCursor / decodeMixedCursor round-trips state", () => {
    const encoded = encodeMixedCursor({
      cursors: {
        x: [1797897750.221, "x:1"],
        threads: [1797897796.527, "threads:2"],
      },
      lastSource: "x",
      streak: 2,
    });
    expect(encoded.startsWith("mix:")).toBe(true);
    expect(decodeMixedCursor(encoded)).toEqual({
      cursors: {
        x: [1797897750.221, "x:1"],
        threads: [1797897796.527, "threads:2"],
      },
      lastSource: "x",
      streak: 2,
    });
    expect(decodeMixedCursor("invalid")).toBeNull();
    expect(decodeMixedCursor("123.456000|x:1")).toBeNull();
  });

  test("interleaveRoundRobin alternates across lists of unequal length", () => {
    expect(interleaveRoundRobin([["x1", "x2", "x3"], ["t1", "t2"]])).toEqual([
      "x1",
      "t1",
      "x2",
      "t2",
      "x3",
    ]);
  });
});

describe("FeedDB.queryFeed interleaving", () => {
  test("caps consecutive streak per source across page boundaries with no duplicates or drops", () => {
    const db = createTempDb();
    try {
      // Simulate huge unmixed bursts using real-scale epoch timestamps (IEEE-754 precision edge case)
      const xPosts = makeBatch("x", 15, 1797898130.799);
      const tPosts = makeBatch("threads", 15, 1797897796.528);
      db.upsertPosts([...xPosts, ...tPosts], {}, "2026-12-22T00:00:00.000Z");

      // Paginate in small pages of 5 to stress page-boundary streak continuity
      const paged = paginateAll(db, { source: "all", limit: 5 });
      const singleShot = db.queryFeed({ source: "all", limit: 50 }).items;

      expect(paged.map((p) => p.id)).toEqual(singleShot.map((p) => p.id));
      expect(paged.length).toBe(30);
      expect(new Set(paged.map((p) => p.id)).size).toBe(30);

      // While both sources still have remaining posts, streak never exceeds MAX_SOURCE_STREAK
      const remaining: Record<string, number> = { x: 15, threads: 15 };
      let last: string | null = null;
      let streak = 0;
      for (const post of paged) {
        const bothAvailableBefore = remaining.x > 0 && remaining.threads > 0;
        if (post.source === last) streak += 1;
        else {
          last = post.source;
          streak = 1;
        }
        if (bothAvailableBefore) {
          expect(streak).toBeLessThanOrEqual(MAX_SOURCE_STREAK);
        }
        remaining[post.source]! -= 1;
      }

      // Per-source internal order (sort_key DESC) is strictly preserved
      const xIds = paged.filter((p) => p.source === "x").map((p) => p.id);
      const tIds = paged.filter((p) => p.source === "threads").map((p) => p.id);
      expect(xIds).toEqual(xPosts.map((p) => p.id));
      expect(tIds).toEqual(tPosts.map((p) => p.id));
    } finally {
      db.close();
    }
  });

  test("preserves exact pagination when earlier items are marked seen between pages", () => {
    const db = createTempDb();
    try {
      db.upsertPosts(
        [...makeBatch("x", 10, 2000), ...makeBatch("threads", 10, 1500)],
        {},
        "2026-12-22T00:00:00.000Z"
      );

      const page1 = db.queryFeed({ source: "all", seen: "unseen", limit: 6 });
      expect(page1.items.length).toBe(6);
      expect(page1.hasMore).toBe(true);

      // User scrolls past page 1 and marks those posts seen before fetching page 2
      db.markSeen(
        page1.items.map((p) => p.id),
        "2026-12-22T00:01:00.000Z"
      );

      const rest = paginateAll(db, {
        source: "all",
        seen: "unseen",
        limit: 6,
        before: page1.nextCursor,
      });
      const combined = [...page1.items, ...rest];
      expect(combined.length).toBe(20);
      expect(new Set(combined.map((p) => p.id)).size).toBe(20);
    } finally {
      db.close();
    }
  });

  test("single-source query stays untouched and uses plain cursor", () => {
    const db = createTempDb();
    try {
      db.upsertPosts(
        [...makeBatch("x", 8, 2000), ...makeBatch("threads", 8, 1500)],
        {},
        "2026-12-22T00:00:00.000Z"
      );
      const page1 = db.queryFeed({ source: "x", limit: 5 });
      expect(page1.total).toBe(8);
      expect(page1.items.every((p) => p.source === "x")).toBe(true);
      expect(page1.nextCursor?.startsWith("mix:")).toBe(false);

      const page2 = db.queryFeed({ source: "x", limit: 5, before: page1.nextCursor });
      expect(page2.items.length).toBe(3);
      expect(page2.hasMore).toBe(false);
    } finally {
      db.close();
    }
  });

  test("supports search queries and legacy single-source cursors on mixed feed", () => {
    const db = createTempDb();
    try {
      db.upsertPosts(
        [
          ...makeBatch("x", 6, 2000, { textPrefix: "TypeScript release" }),
          ...makeBatch("threads", 6, 1500, { textPrefix: "TypeScript tips" }),
        ],
        {},
        "2026-12-22T00:00:00.000Z"
      );
      const searchAll = paginateAll(db, { source: "all", q: "TypeScript", limit: 4 });
      expect(searchAll.length).toBe(12);
      expect(searchAll.slice(0, 4).map((p) => p.source)).toEqual(["x", "x", "threads", "x"]);

      // Legacy cursor compatibility
      const legacy = encodeCursor(1999.998, "x:x-2");
      const afterLegacy = db.queryFeed({ source: "all", limit: 20, before: legacy });
      expect(afterLegacy.items.length).toBe(9); // 3 older X + 6 Threads
    } finally {
      db.close();
    }
  });
});
