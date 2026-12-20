# Sources

Each site (X, Threads, …) lives in its own folder under `src/sources/<name>/` and implements the contract in [types.ts](./types.ts).

## Layout

| File | Responsibility |
| --- | --- |
| `src/sources/types.ts` | `SourceDefinition`, `FeedSource`, and `SourceContext` interfaces |
| `src/sources/index.ts` | `SOURCES` registry and automatic CLI flag helpers (`--<name>-target`, `--<name>-interval`) |
| `src/sources/x/` | X (`x.com`): Ardia warm tab (primary) + `sq` snapshot fallback |
| `src/sources/threads/` | Threads (`threads.com`): `sq` headless warm tab (primary) + `sq` extension snapshot fallback |

Inside a source folder, the convention is:

- `index.ts` — exports `<name>Source: SourceDefinition` and wires together the strategies (`create` for the long-lived server handle, `fetchOnce` for the one-shot CLI).
- `urls.ts` — home URL, URL matchers, and permalink/id helpers.
- `page-scripts.ts` — JavaScript source strings evaluated *inside* the browser tab (self-contained, no server imports).
- `snapshot.ts` — fallback plain-text parser for `sq snapshot` output.
- `ardia-tab.ts` / `warm-tab.ts` — stateful warm tab wrapper (owns its own `AsyncLock` for tab lifecycle).

## What you get for free

Once a `SourceDefinition` is added to `SOURCES` in [index.ts](./index.ts):

- `TimelineStore` (`src/core/store.ts`) manages its per-source concurrency lock, recent-like guard, persistence, SSE broadcasts, and polling schedule.
- `FeedDB` (`src/core/db.ts`) stores posts, metadata, and counts for any `source` string — no schema change needed.
- `src/http/routes.ts` accepts the new source in `/api/feed?source=<name>`, `/api/refresh`, `/api/more`, `/api/like`, and `/api/status`.
- `src/server.ts` registers `--<name>-target` and `--<name>-interval` flags and starts its poller.
- `src/cli.ts` accepts `--source <name>` and `--<name>-target`, and renders its output in both JSON and Markdown.

> Note: the web UI (`static/app.js`) still has hardcoded X/Threads tabs and icons; backend plumbing is fully source-agnostic.

## Adding a new source

1. Create `src/sources/<name>/urls.ts` with the home URL and matcher.
2. Create `src/sources/<name>/index.ts` exporting a `SourceDefinition`:

   ```ts
   import { snapshotFirstAvailable, SqClient } from "../../browser/sq.ts";
   import type { FetchResult } from "../../core/types.ts";
   import type { FeedSource, SourceContext, SourceDefinition } from "../types.ts";

   class ExampleSource implements FeedSource {
     readonly name = "example";
     private readonly sq: SqClient;

     constructor(ctx: SourceContext) {
       this.sq = new SqClient({ ...ctx.sq, timeoutMs: ctx.sqTimeoutMs ?? 30_000 });
     }

     async fetchLatest(_opts: { reload: boolean }): Promise<FetchResult> {
       // Return { ok: true, posts: [...] } using src/browser/sq.ts, ArdiaSession, or fetch().
       return { ok: true, target: "fetch", posts: [] };
     }

     // Optional: fetchOlder({ feed }), setLike(postUrl, desired), unavailable(op)

     async close(): Promise<void> {}
   }

   export const exampleSource: SourceDefinition = {
     name: "example",
     label: "Example",
     targets: ["auto"],
     pollIntervalSec: 60,
     pollInitialDelaySec: 12,
     create: (ctx) => new ExampleSource(ctx),
     fetchOnce: (ctx) => new ExampleSource(ctx).fetchLatest({ reload: false }),
   };
   ```

3. Import and append `exampleSource` to `SOURCES` in `src/sources/index.ts`.
4. Run `bun run src/cli.ts --source example --format markdown` to test it in isolation.
