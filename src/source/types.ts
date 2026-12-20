// The contract every timeline source implements.
//
// A source = one website (X, Threads, ...). It is described by a
// `SourceDefinition` (static info + factory) and, at runtime, a `FeedSource`
// (a stateful handle, usually wrapping a warm browser tab).
//
// The store never talks to browsers directly; it only calls these methods,
// serializes them per source with a lock, and persists what comes back.
// See src/source/README.md for a walkthrough of adding a new source.

import type { FetchResult, LikeResult } from "../lib/types.ts";
import type { SqOptions } from "../utils/browser/sq.ts";

/** Configuration handed to a source when it is created (from CLI flags). */
export interface SourceContext {
  /** Chosen fetch strategy, one of `SourceDefinition.targets` ("auto" = best available). */
  target: string;
  /** How to reach the `sq` CLI. */
  sq: SqOptions;
  /** Overrides the source's default `sq` timeout (CLI `--timeout`). */
  sqTimeoutMs?: number;
  /** Resolved Ardia binary, or null when Ardia is not installed. */
  ardiaBin: string | null;
  /** May open tabs in the user's own browser (via the sq extension). */
  allowOpenExtension: boolean;
  /** May reuse tabs the user already has open (one-shot fetches only). */
  reuseExisting: boolean;
}

/** Long-lived handle used by the server. Methods are never called concurrently for one source. */
export interface FeedSource {
  readonly name: string;

  /** Read the top of the timeline. `reload` asks for fresh content (reload page / drain "Show N posts"). */
  fetchLatest(opts: { reload: boolean }): Promise<FetchResult>;

  /** Scroll further down and return what is visible (older posts). Omit if unsupported. */
  fetchOlder?(opts: { feed: string }): Promise<FetchResult>;

  /** Like (`true`), unlike (`false`) or toggle (`null`) a post by permalink. Omit if unsupported. */
  setLike?(postUrl: string, desired: boolean | null): Promise<LikeResult>;

  /**
   * Why an optional operation cannot run right now (e.g. "Ardia not installed"),
   * or null if it can. Checked before taking the source's lock; omit if always available.
   */
  unavailable?(op: "older" | "like"): string | null;

  /** Release browser tabs / sessions. */
  close(): Promise<void>;
}

/** Static description of a source + how to create it. Registered in src/source/index.ts. */
export interface SourceDefinition {
  /** Stable id stored with every post ("x", "threads"). Also the CLI flag prefix (`--x-target`). */
  readonly name: string;
  /** Human-readable name ("X", "Threads"). */
  readonly label: string;
  /** Allowed values for `--<name>-target`; the first one is the default. */
  readonly targets: readonly [string, ...string[]];
  /** Default live poll interval in seconds (`--<name>-interval`, 0 disables). */
  readonly pollIntervalSec: number;
  /** Delay before the first poll after startup, to stagger sources. */
  readonly pollInitialDelaySec: number;

  /** Create the long-lived handle used by the server. Must not open tabs yet. */
  create(ctx: SourceContext): FeedSource;

  /**
   * Stateless fetch for the CLI: use throwaway tabs / a separate session so a
   * running server's warm tabs are never touched.
   */
  fetchOnce(ctx: SourceContext): Promise<FetchResult>;
}
