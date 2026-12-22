// SQLite persistence (WAL + FTS5). Knows nothing about individual sources:
// any `source` string is stored as-is.

import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { decodeCursor, encodeCursor } from "./post.ts";
import type {
  FeedPage,
  FeedQuery,
  PostRecord,
  PostStats,
  SourceCounts,
  SourceMeta,
  SourceName,
  StoredPostInput,
} from "../lib/types.ts";

/** Meta keys starting with "_" are internal; everything else is a per-source SourceMeta. */
const LAST_FETCHED_KEY = "_last_fetched_at";

export const MAX_STORED_POSTS = 2000;

interface PostRow {
  id: string;
  source: SourceName;
  feed: string;
  author: string;
  handle: string;
  age: string | null;
  created_at: string | null;
  url: string | null;
  text: string;
  avatar: string | null;
  images_json: string;
  stats_json: string;
  media_json: string;
  card_json: string | null;
  quoted_json: string | null;
  reposted: string | null;
  tag: string | null;
  thread_part: string | null;
  liked: number;
  seen_at: string | null;
  fetched_at: string;
  updated_at: string;
  sort_key: number;
}

interface ExistingPostRow {
  id: string;
  stats_json: string;
  age: string | null;
  url: string | null;
  avatar: string | null;
  images_json: string;
  media_json: string;
  card_json: string | null;
  quoted_json: string | null;
  reposted: string | null;
  liked: number;
  created_at: string | null;
  sort_key: number;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class FeedDB {
  private readonly db: Database;
  private ftsEnabled = false;
  private metaCache: Record<SourceName, SourceMeta> = {};
  private lastFetchedAt: string | null = null;

  private readonly stmtGetPost: Statement<PostRow, [string]>;
  private readonly stmtGetExisting: Statement<ExistingPostRow, [string]>;
  private readonly stmtFindLegacy: Statement<{ id: string; seen_at: string | null }, [string, string, string]>;
  private readonly stmtDeletePost: Statement<unknown, [string]>;
  private readonly stmtDeleteFts: Statement<unknown, [string]> | null;
  private readonly stmtInsertPost: Statement<unknown, SQLQueryBindings[]>;
  private readonly stmtInsertFts: Statement<unknown, [string, string, string, string, string, string]> | null;
  private readonly stmtUpdatePost: Statement<unknown, SQLQueryBindings[]>;
  private readonly stmtUpdateLike: Statement<unknown, [number, string, string, string]>;
  private readonly stmtMarkSeenOne: Statement<unknown, [string, string]>;
  private readonly stmtSetMeta: Statement<unknown, [string, string]>;
  private readonly stmtCounts: Statement<{ source: string; c: number }, []>;
  private readonly stmtUnseenCounts: Statement<{ source: string; c: number }, []>;
  private readonly stmtTotal: Statement<{ c: number }, []>;
  private readonly stmtMinSortKey: Statement<{ m: number | null }, [string]>;
  private readonly stmtDropIds: Statement<{ id: string }, [number]>;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });

    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA mmap_size = 67108864;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        feed TEXT NOT NULL,
        author TEXT NOT NULL,
        handle TEXT NOT NULL,
        age TEXT,
        created_at TEXT,
        url TEXT,
        text TEXT NOT NULL,
        avatar TEXT,
        images_json TEXT NOT NULL DEFAULT '[]',
        stats_json TEXT NOT NULL DEFAULT '{}',
        media_json TEXT NOT NULL DEFAULT '[]',
        card_json TEXT,
        quoted_json TEXT,
        reposted TEXT,
        tag TEXT,
        thread_part TEXT,
        liked INTEGER NOT NULL DEFAULT 0,
        seen_at TEXT,
        fetched_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sort_key REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_posts_sort ON posts(sort_key DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_posts_src_sort ON posts(source, sort_key DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_posts_feed_sort ON posts(feed, sort_key DESC, id DESC);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);

    const cols = new Set(
      (this.db.query<{ name: string }, []>("PRAGMA table_info(posts)").all() ?? []).map((r) => r.name)
    );
    if (!cols.has("card_json")) {
      this.db.exec("ALTER TABLE posts ADD COLUMN card_json TEXT;");
    }
    if (!cols.has("liked")) {
      this.db.exec("ALTER TABLE posts ADD COLUMN liked INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.has("seen_at")) {
      this.db.exec("ALTER TABLE posts ADD COLUMN seen_at TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_posts_seen_sort ON posts(seen_at, sort_key DESC, id DESC);");

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts
        USING fts5(id UNINDEXED, author, handle, text, tag, quoted_text);
      `);
      this.ftsEnabled = true;
    } catch {
      this.ftsEnabled = false;
    }

    const metaRows = this.db.query<{ key: string; value_json: string }, []>("SELECT key, value_json FROM meta").all();
    for (const r of metaRows) {
      try {
        const val = JSON.parse(r.value_json);
        if (r.key === LAST_FETCHED_KEY) {
          this.lastFetchedAt = typeof val === "string" ? val : null;
        } else if (!r.key.startsWith("_")) {
          this.metaCache[r.key] = val as SourceMeta;
        }
      } catch {
        // ignore invalid metadata row
      }
    }

    this.stmtGetPost = this.db.query("SELECT * FROM posts WHERE id = ?");
    this.stmtGetExisting = this.db.query(
      "SELECT id, stats_json, age, url, avatar, images_json, media_json, card_json, quoted_json, reposted, liked, created_at, sort_key FROM posts WHERE id = ?"
    );
    this.stmtFindLegacy = this.db.query(
      "SELECT id, seen_at FROM posts WHERE source = ? AND lower(handle) = ? AND (url IS NULL OR url = '') AND substr(text, 1, 60) = substr(?, 1, 60)"
    );
    this.stmtDeletePost = this.db.query("DELETE FROM posts WHERE id = ?");
    this.stmtDeleteFts = this.ftsEnabled ? this.db.query("DELETE FROM posts_fts WHERE id = ?") : null;
    this.stmtInsertPost = this.db.query(`
      INSERT INTO posts(
        id, source, feed, author, handle, age, created_at, url, text,
        avatar, images_json, stats_json, media_json, card_json, quoted_json,
        reposted, tag, thread_part, liked, seen_at, fetched_at, updated_at, sort_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtInsertFts = this.ftsEnabled
      ? this.db.query("INSERT INTO posts_fts(id, author, handle, text, tag, quoted_text) VALUES (?, ?, ?, ?, ?, ?)")
      : null;
    this.stmtUpdatePost = this.db.query(`
      UPDATE posts
      SET stats_json = ?, age = ?, url = ?, avatar = ?, images_json = ?,
          media_json = ?, card_json = ?, quoted_json = ?, reposted = ?,
          liked = ?, created_at = ?, updated_at = ?
      WHERE id = ?
    `);
    this.stmtUpdateLike = this.db.query(
      "UPDATE posts SET liked = ?, stats_json = ?, updated_at = ? WHERE id = ?"
    );
    this.stmtMarkSeenOne = this.db.query(
      "UPDATE posts SET seen_at = ? WHERE id = ? AND seen_at IS NULL"
    );
    this.stmtSetMeta = this.db.query("INSERT OR REPLACE INTO meta(key, value_json) VALUES (?, ?)");
    this.stmtCounts = this.db.query("SELECT source, COUNT(*) AS c FROM posts GROUP BY source");
    this.stmtUnseenCounts = this.db.query(
      "SELECT source, COUNT(*) AS c FROM posts WHERE seen_at IS NULL GROUP BY source"
    );
    this.stmtTotal = this.db.query("SELECT COUNT(*) AS c FROM posts");
    this.stmtMinSortKey = this.db.query("SELECT MIN(sort_key) AS m FROM posts WHERE source = ?");
    this.stmtDropIds = this.db.query(
      "SELECT id FROM posts ORDER BY sort_key DESC, id DESC LIMIT -1 OFFSET ?"
    );
  }

  private rowToPost(row: PostRow): PostRecord {
    return {
      id: row.id,
      cursor: encodeCursor(Number(row.sort_key), String(row.id)),
      source: row.source,
      feed: row.feed,
      author: row.author,
      handle: row.handle,
      age: row.age,
      createdAt: row.created_at,
      url: row.url,
      text: row.text,
      avatar: row.avatar,
      images: safeJsonParse(row.images_json, []),
      stats: safeJsonParse(row.stats_json, {}),
      media: safeJsonParse(row.media_json, []),
      card: safeJsonParse(row.card_json, null),
      quoted: safeJsonParse(row.quoted_json, null),
      reposted: row.reposted,
      tag: row.tag,
      threadPart: row.thread_part,
      liked: Boolean(row.liked),
      seenAt: row.seen_at ?? null,
      fetchedAt: row.fetched_at,
      updatedAt: row.updated_at,
    };
  }

  getPost(id: string): PostRecord | null {
    const row = this.stmtGetPost.get(id);
    return row ? this.rowToPost(row) : null;
  }

  /** Post counts per source; `knownSources` are always present (0 when empty). */
  getCounts(knownSources: readonly SourceName[] = []): SourceCounts {
    const counts: SourceCounts = { all: 0 };
    for (const name of knownSources) counts[name] = 0;
    for (const r of this.stmtCounts.all()) {
      counts[r.source] = Number(r.c);
      counts.all += Number(r.c);
    }
    return counts;
  }

  /** Unseen post counts per source; `knownSources` are always present (0 when empty). */
  getUnseenCounts(knownSources: readonly SourceName[] = []): SourceCounts {
    const counts: SourceCounts = { all: 0 };
    for (const name of knownSources) counts[name] = 0;
    for (const r of this.stmtUnseenCounts.all()) {
      counts[r.source] = Number(r.c);
      counts.all += Number(r.c);
    }
    return counts;
  }

  /** Marks specific post ids as seen (idempotent: leaves already-seen timestamps intact). */
  markSeen(ids: readonly string[], seenAt: string): number {
    if (ids.length === 0) return 0;
    let marked = 0;
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        if (!id) continue;
        const info = this.stmtMarkSeenOne.run(seenAt, id) as { changes?: number } | undefined;
        marked += Number(info?.changes ?? 0);
      }
    });
    tx();
    return marked;
  }

  /** Marks all matching unseen posts as seen. */
  markAllSeen(opts: { source?: string; feed?: string }, seenAt: string): number {
    const where: string[] = ["seen_at IS NULL"];
    const params: Array<string | number> = [seenAt];
    if (opts.source && opts.source !== "all") {
      where.push("source = ?");
      params.push(opts.source);
    }
    if (opts.feed === "for_you" || opts.feed === "following") {
      where.push("feed = ?");
      params.push(opts.feed);
    }
    const info = this.db
      .query<unknown, Array<string | number>>(`UPDATE posts SET seen_at = ? WHERE ${where.join(" AND ")}`)
      .run(...params) as { changes?: number } | undefined;
    return Number(info?.changes ?? 0);
  }

  getMeta(): Record<SourceName, SourceMeta> {
    return { ...this.metaCache };
  }

  getLastFetchedAt(): string | null {
    return this.lastFetchedAt;
  }

  minSortKey(source: SourceName): number {
    const row = this.stmtMinSortKey.get(source);
    return row && typeof row.m === "number" ? row.m : Date.now() / 1000;
  }

  updateLike(id: string, liked: boolean, stats: PostStats, updatedAt: string): PostRecord | null {
    this.stmtUpdateLike.run(liked ? 1 : 0, JSON.stringify(stats), updatedAt, id);
    return this.getPost(id);
  }

  upsertPosts(
    records: StoredPostInput[],
    metaUpdates: Record<SourceName, SourceMeta>,
    fetchedAt: string
  ): { inserted: PostRecord[]; updated: PostRecord[] } {
    const inserted: PostRecord[] = [];
    const updated: PostRecord[] = [];

    const tx = this.db.transaction(() => {
      for (const [k, v] of Object.entries(metaUpdates) as Array<[SourceName, SourceMeta]>) {
        if (!v) continue;
        if (!v.ok && this.metaCache[k]) {
          this.metaCache[k] = {
            ...this.metaCache[k]!,
            ok: false,
            error: v.error ?? null,
            lastAttemptAt: fetchedAt,
          };
        } else {
          this.metaCache[k] = v;
        }
        this.stmtSetMeta.run(k, JSON.stringify(this.metaCache[k]));
      }

      if (Object.values(metaUpdates).some((v) => Boolean(v?.ok))) {
        this.lastFetchedAt = fetchedAt;
        this.stmtSetMeta.run(LAST_FETCHED_KEY, JSON.stringify(this.lastFetchedAt));
      }

      for (const rec of records) {
        const existing = this.stmtGetExisting.get(rec.id);
        if (!existing) {
          const recUrl = String(rec.url ?? "").trim();
          const recHandle = String(rec.handle ?? "").trim().toLowerCase();
          const recText = String(rec.text ?? "").trim();
          let inheritedSeenAt: string | null = null;
          if (recUrl && recHandle && recText.length >= 12) {
            const legacyRows = this.stmtFindLegacy.all(rec.source, recHandle, recText);
            for (const lr of legacyRows) {
              if (!inheritedSeenAt && lr.seen_at) inheritedSeenAt = lr.seen_at;
              this.stmtDeletePost.run(lr.id);
              this.stmtDeleteFts?.run(lr.id);
            }
          }

          this.stmtInsertPost.run(
            rec.id,
            rec.source,
            rec.feed,
            rec.author,
            rec.handle,
            rec.age,
            rec.createdAt,
            rec.url,
            rec.text || "",
            rec.avatar,
            JSON.stringify(rec.images ?? []),
            JSON.stringify(rec.stats ?? {}),
            JSON.stringify(rec.media ?? []),
            rec.card ? JSON.stringify(rec.card) : null,
            rec.quoted ? JSON.stringify(rec.quoted) : null,
            rec.reposted,
            rec.tag,
            rec.threadPart,
            rec.liked ? 1 : 0,
            inheritedSeenAt,
            rec.fetchedAt || fetchedAt,
            fetchedAt,
            Number(rec.sortKey)
          );
          if (this.stmtInsertFts) {
            const quotedText = String(rec.quoted?.text ?? "");
            this.stmtInsertFts.run(
              rec.id,
              rec.author,
              rec.handle,
              rec.text || "",
              rec.tag || "",
              quotedText
            );
          }
          const row = this.stmtGetPost.get(rec.id);
          if (row && !inheritedSeenAt) inserted.push(this.rowToPost(row));
        } else {
          const newStatsJson =
            rec.stats && Object.keys(rec.stats).length > 0
              ? JSON.stringify(rec.stats)
              : existing.stats_json;
          const newAge = rec.age || existing.age;
          const newUrl = rec.url || existing.url;
          const newAvatar = rec.avatar || existing.avatar;
          const newImagesJson =
            rec.images && rec.images.length > 0 ? JSON.stringify(rec.images) : existing.images_json;
          const newMediaJson =
            rec.media && rec.media.length > 0 ? JSON.stringify(rec.media) : existing.media_json;
          const newCardJson = rec.card ? JSON.stringify(rec.card) : existing.card_json;
          const newQuotedJson = rec.quoted ? JSON.stringify(rec.quoted) : existing.quoted_json;
          const newReposted = rec.reposted || existing.reposted;
          const newLiked =
            typeof rec.liked === "boolean" ? (rec.liked ? 1 : 0) : Number(existing.liked || 0);
          const newCreated = rec.createdAt || existing.created_at;

          const changed =
            newStatsJson !== existing.stats_json ||
            newAge !== existing.age ||
            newUrl !== existing.url ||
            newAvatar !== existing.avatar ||
            newImagesJson !== existing.images_json ||
            newMediaJson !== existing.media_json ||
            newCardJson !== existing.card_json ||
            newQuotedJson !== existing.quoted_json ||
            newReposted !== existing.reposted ||
            newLiked !== Number(existing.liked || 0) ||
            newCreated !== existing.created_at;

          if (changed) {
            this.stmtUpdatePost.run(
              newStatsJson,
              newAge,
              newUrl,
              newAvatar,
              newImagesJson,
              newMediaJson,
              newCardJson,
              newQuotedJson,
              newReposted,
              newLiked,
              newCreated,
              fetchedAt,
              rec.id
            );
            const row = this.stmtGetPost.get(rec.id);
            if (row) updated.push(this.rowToPost(row));
          }
        }
      }

      const totalRow = this.stmtTotal.get();
      if (totalRow && Number(totalRow.c) > MAX_STORED_POSTS) {
        const dropIds = this.stmtDropIds.all(MAX_STORED_POSTS);
        for (const d of dropIds) {
          this.stmtDeletePost.run(d.id);
          this.stmtDeleteFts?.run(d.id);
        }
      }
    });

    tx();
    return { inserted, updated };
  }

  /**
   * One page of the timeline, newest first. `source` filters when it is anything
   * other than "all" (the store only passes registered source names).
   */
  queryFeed(opts: FeedQuery): FeedPage {
    const safeLimit = Math.max(1, Math.min(100, opts.limit ?? 20));
    const source = opts.source ?? "all";
    const filterSource = source !== "all" && source !== "";
    const feed = opts.feed ?? "all";
    const seen = opts.seen ?? "all";
    const query = (opts.q ?? "").trim();
    const cursor = decodeCursor(opts.before);

    const where: string[] = [];
    const params: Array<string | number> = [];
    let joinFts = false;

    if (filterSource) {
      where.push("p.source = ?");
      params.push(source);
    }
    if (feed === "for_you" || feed === "following") {
      where.push("p.feed = ?");
      params.push(feed);
    }
    if (seen === "unseen") {
      where.push("p.seen_at IS NULL");
    } else if (seen === "seen") {
      where.push("p.seen_at IS NOT NULL");
    }

    if (query) {
      if (this.ftsEnabled) {
        const tokens = query.match(/[\p{L}\p{N}@._-]+/gu) ?? [];
        const safeTokens = tokens.map((tok) => `"${tok.replaceAll('"', "")}"*`);
        if (safeTokens.length > 0) {
          joinFts = true;
          where.push("posts_fts MATCH ?");
          params.push(safeTokens.join(" AND "));
        }
      } else {
        const like = `%${query.toLowerCase()}%`;
        where.push(
          "(lower(p.text) LIKE ? OR lower(p.author) LIKE ? OR lower(p.handle) LIKE ? OR lower(COALESCE(p.tag,'')) LIKE ?)"
        );
        params.push(like, like, like, like);
      }
    }

    const fromSql = joinFts
      ? "FROM posts p JOIN posts_fts ON posts_fts.id = p.id"
      : "FROM posts p";
    const countWhere = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";

    const pageWhere = [...where];
    const pageParams = [...params];
    if (cursor) {
      pageWhere.push("(p.sort_key < ? OR (p.sort_key = ? AND p.id < ?))");
      pageParams.push(cursor[0], cursor[0], cursor[1]);
    }
    const pageWhereSql = pageWhere.length > 0 ? ` WHERE ${pageWhere.join(" AND ")}` : "";

    let total = 0;
    let rows: PostRow[] = [];

    try {
      const countRow = this.db.query<{ c: number }, Array<string | number>>(
        `SELECT COUNT(*) AS c ${fromSql}${countWhere}`
      ).get(...params);
      total = Number(countRow?.c ?? 0);
      rows = this.db.query<PostRow, Array<string | number>>(
        `SELECT p.* ${fromSql}${pageWhereSql} ORDER BY p.sort_key DESC, p.id DESC LIMIT ?`
      ).all(...pageParams, safeLimit + 1);
    } catch {
      const like = `%${query.toLowerCase()}%`;
      const fbWhere: string[] = [];
      const fbParams: Array<string | number> = [];
      if (filterSource) {
        fbWhere.push("source = ?");
        fbParams.push(source);
      }
      if (feed === "for_you" || feed === "following") {
        fbWhere.push("feed = ?");
        fbParams.push(feed);
      }
      if (seen === "unseen") {
        fbWhere.push("seen_at IS NULL");
      } else if (seen === "seen") {
        fbWhere.push("seen_at IS NOT NULL");
      }
      fbWhere.push("(lower(text) LIKE ? OR lower(author) LIKE ? OR lower(handle) LIKE ?)");
      fbParams.push(like, like, like);
      const countRow = this.db.query<{ c: number }, Array<string | number>>(
        `SELECT COUNT(*) AS c FROM posts WHERE ${fbWhere.join(" AND ")}`
      ).get(...fbParams);
      total = Number(countRow?.c ?? 0);
      const fbPageParams = [...fbParams];
      if (cursor) {
        fbWhere.push("(sort_key < ? OR (sort_key = ? AND id < ?))");
        fbPageParams.push(cursor[0], cursor[0], cursor[1]);
      }
      rows = this.db.query<PostRow, Array<string | number>>(
        `SELECT * FROM posts WHERE ${fbWhere.join(" AND ")} ORDER BY sort_key DESC, id DESC LIMIT ?`
      ).all(...fbPageParams, safeLimit + 1);
    }

    const hasMore = rows.length > safeLimit;
    const items = rows.slice(0, safeLimit).map((r) => this.rowToPost(r));
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.cursor : null;
    return { items, total, hasMore, nextCursor };
  }

  close(): void {
    this.db.close();
  }
}
