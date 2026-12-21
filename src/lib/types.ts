// Domain types shared by sources, the store, the database and the HTTP API.
//
// Data flows in one direction:
//
//   source (browser tab) --RawPost--> store --StoredPostInput--> db --PostRecord--> API / SSE

/** Registered source id, e.g. "x" or "threads" (see src/source/index.ts). */
export type SourceName = string;
export type FeedName = "for_you" | "following";

// ---------------------------------------------------------------------------
// Post shapes
// ---------------------------------------------------------------------------

export interface PostImage {
  src: string;
  alt: string;
  kind?: "photo" | "video" | string;
}

export interface LinkCard {
  url: string;
  title?: string | null;
  domain?: string | null;
  image?: string | null;
}

export interface QuotedPost {
  author?: string;
  handle?: string;
  age?: string | null;
  text?: string;
  avatar?: string | null;
  images?: PostImage[];
  url?: string | null;
  createdAt?: string | null;
  media?: string[];
}

export interface PostStats {
  replies?: string;
  reposts?: string;
  likes?: string;
  raw?: string[];
  counts?: string[];
}

/** A post as scraped from a page. Every field is optional; the store normalizes it. */
export interface RawPost {
  id?: string;
  author?: string;
  handle?: string;
  age?: string | null;
  createdAt?: string | null;
  url?: string | null;
  feed?: FeedName | string;
  text?: string;
  avatar?: string | null;
  images?: PostImage[];
  stats?: PostStats | null;
  media?: string[];
  card?: LinkCard | null;
  quoted?: QuotedPost | null;
  reposted?: string | null;
  tag?: string | null;
  threadPart?: string | null;
  liked?: boolean | null;
}

/** Normalized post ready to be upserted. `liked: null` means "unknown, keep the stored value". */
export interface StoredPostInput {
  id: string;
  source: SourceName;
  feed: FeedName | string;
  author: string;
  handle: string;
  age: string | null;
  createdAt: string | null;
  url: string | null;
  text: string;
  avatar: string | null;
  images: PostImage[];
  stats: PostStats;
  media: string[];
  card: LinkCard | null;
  quoted: QuotedPost | null;
  reposted: string | null;
  tag: string | null;
  threadPart: string | null;
  liked: boolean | null;
  fetchedAt: string;
  updatedAt: string;
  sortKey: number;
}

/** A post as stored and served to the frontend. */
export interface PostRecord extends Omit<StoredPostInput, "liked" | "sortKey"> {
  cursor: string;
  liked: boolean;
  seenAt: string | null;
}

export type SeenFilter = "unseen" | "seen" | "all";

// ---------------------------------------------------------------------------
// Results returned by sources
// ---------------------------------------------------------------------------

/** Outcome of reading a timeline (latest, older, or one-shot). */
export interface FetchResult {
  ok: boolean;
  /** How the page was read: "ardia", "headless", "extension", ... */
  target?: string;
  reusedTab?: boolean;
  /** true = structured in-page DOM extraction, false = plain-text snapshot parsing. */
  rich?: boolean;
  tabId?: string | number;
  url?: string;
  title?: string;
  account?: string | null;
  newPostsQueued?: number | null;
  news?: string[];
  posts?: RawPost[];
  /** Optional per-feed grouping (snapshot parsers); `posts` always contains everything. */
  feeds?: Partial<Record<FeedName, RawPost[]>>;
  postLinks?: Array<{ handle: string; postId: string; url: string; age: string }>;
  scrollInfo?: Record<string, unknown> | null;
  rawText?: string;
  attempts?: string[];
  error?: string;
}

/** Outcome of a like/unlike performed by a source. */
export interface LikeResult {
  ok: boolean;
  liked?: boolean;
  /** Fresh compact like count ("1.2K") if the site returned one. */
  likes?: string | null;
  toggled?: boolean;
  method?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// API payloads
// ---------------------------------------------------------------------------

export interface SourceMeta {
  ok: boolean;
  target?: string | null;
  reusedTab?: boolean | null;
  rich?: boolean;
  account?: string | null;
  newPostsQueued?: number | null;
  news?: string[];
  error?: string | null;
  fetchedAt?: string;
  durationMs?: number;
  lastAttemptAt?: string;
}

/** `{ all, x, threads, ... }` — one entry per registered source. */
export interface SourceCounts {
  all: number;
  [source: string]: number;
}

export interface ServerStatus {
  lastFetchedAt: string | null;
  refreshing: boolean;
  refreshSource: string | null;
  lastRefreshError: string | null;
  lastRefreshAdded: number;
  lastRefreshDurationMs: Record<SourceName, number>;
  counts: SourceCounts;
  unseenCounts: SourceCounts;
  meta: Record<SourceName, SourceMeta>;
}

export interface FeedQuery {
  source?: string;
  feed?: string;
  seen?: SeenFilter;
  q?: string;
  before?: string | null;
  limit?: number;
}

export interface FeedPage {
  items: PostRecord[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface FeedQueryResult extends FeedPage {
  status: ServerStatus;
}

export interface ToggleLikeResult {
  ok: boolean;
  statusCode?: number;
  post?: PostRecord;
  liked?: boolean;
  toggled?: boolean;
  method?: string;
  durationMs?: number;
  error?: string;
}

export interface ScrollMoreResult {
  ok: boolean;
  source?: string;
  added: number;
  posts: PostRecord[];
  error?: string | null;
  durationMs: number;
  scrollInfo?: Record<string, unknown> | null;
  results?: Record<string, { ok: boolean; added: number; error?: string | null }>;
  status: ServerStatus;
}
