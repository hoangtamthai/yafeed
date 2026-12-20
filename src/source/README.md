# Sources

Each site (X, Threads, …) lives in its own folder under `src/source/<name>/` and implements the contract in [types.ts](./types.ts).

## Layout

| File | Responsibility |
| --- | --- |
| `src/source/types.ts` | `SourceDefinition`, `FeedSource`, and `SourceContext` interfaces |
| `src/source/index.ts` | `SOURCES` registry and automatic CLI flag helpers (`--<name>-target`, `--<name>-interval`) |
| `src/source/x/` | X (`x.com`): Ardia warm tab (primary) + `sq` snapshot fallback |
| `src/source/threads/` | Threads (`threads.com`): `sq` headless warm tab (primary) + `sq` extension snapshot fallback |

Inside a source folder, the convention is:

- `index.ts` — exports `<name>Source: SourceDefinition` and wires together the strategies (`create` for the long-lived server handle, `fetchOnce` for the one-shot CLI).
- `urls.ts` — home URL, URL matchers, and permalink/id helpers.
- `page-scripts.ts` — JavaScript source strings evaluated *inside* the browser tab (self-contained, no server imports).
- `snapshot.ts` — fallback plain-text parser for `sq snapshot` output.
- `ardia-tab.ts` / `warm-tab.ts` — stateful warm tab wrapper (owns its own `AsyncLock` for tab lifecycle).

## What you get for free

Once a `SourceDefinition` is added to `SOURCES` in [index.ts](./index.ts):

- `TimelineStore` (`src/service/timeline/timeline-service.ts`) manages its per-source concurrency lock, recent-like guard, persistence, SSE broadcasts, and polling schedule.
- `FeedDB` (`src/db/db.ts`) stores posts, metadata, and counts for any `source` string — no schema change needed.
- `src/api/router/api.ts` accepts the new source in `/api/feed?source=<name>`, `/api/refresh`, `/api/more`, `/api/like`, and `/api/status`.
- `src/server.ts` registers `--<name>-target` and `--<name>-interval` flags, reads env defaults via `src/utils/env.ts`, and starts its poller.
- `src/cli.ts` accepts `--source <name>` and `--<name>-target`, and renders its output in both JSON and Markdown.

> Note: the web UI (`static/app.js`) still has hardcoded X/Threads tabs and icons; backend plumbing is fully source-agnostic.

## Adding a new source

1. Create `src/source/<name>/urls.ts` with the home URL and matcher.
2. Create `src/source/<name>/index.ts` exporting a `SourceDefinition`:

   ```ts
   import type { FetchResult } from "../../lib/types.ts";
   import { snapshotFirstAvailable, SqClient } from "../../utils/browser/sq.ts";
   import type { FeedSource, SourceContext, SourceDefinition } from "../types.ts";

   class ExampleSource implements FeedSource {
     readonly name = "example";
     private readonly sq: SqClient;

     constructor(ctx: SourceContext) {
       this.sq = new SqClient({ ...ctx.sq, timeoutMs: ctx.sqTimeoutMs ?? 30_000 });
     }

     async fetchLatest(_opts: { reload: boolean }): Promise<FetchResult> {
       // Return { ok: true, posts: [...] } using src/utils/browser/sq.ts, ArdiaSession, or fetch().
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

3. Import and append `exampleSource` to `SOURCES` in `src/source/index.ts`.
4. Run `bun run src/cli.ts --source example --format markdown` to test it in isolation.
