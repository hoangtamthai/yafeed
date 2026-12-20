#!/usr/bin/env bun
// yafeed server entry point: parse flags, create sources, start HTTP + pollers.

import { join, resolve } from "node:path";
import { createHandler } from "./api/router/api.ts";
import { StaticFiles } from "./api/router/public.ts";
import { EventBroker } from "./service/timeline/event-broker.ts";
import { TimelineStore } from "./service/timeline/timeline-service.ts";
import {
  defaultSourceFlags,
  parseSourceFlag,
  SOURCES,
  sourceFlagsHelp,
  type SourceFlagValues,
} from "./source/index.ts";
import { resolveArdiaBin } from "./utils/browser/ardia.ts";
import { ENV, readSourceEnv } from "./utils/env.ts";

const ROOT_DIR = resolve(import.meta.dir, "..");

interface ServerArgs extends SourceFlagValues {
  host: string;
  port: number;
  dbPath: string;
  sqBin: string;
  sqPort: number | null;
  ardiaBin: string | null;
  identity: string | null;
  noOpenExtension: boolean;
  noAutoRefresh: boolean;
}

function parseArgs(argv: string[]): ServerArgs {
  const defaults = defaultSourceFlags();
  for (const s of SOURCES) {
    if (s.name === "x") {
      defaults.targets[s.name] = ENV.X_TARGET;
      defaults.intervals[s.name] = ENV.X_INTERVAL;
    } else if (s.name === "threads") {
      defaults.targets[s.name] = ENV.THREADS_TARGET;
      defaults.intervals[s.name] = ENV.THREADS_INTERVAL;
    } else {
      const env = readSourceEnv(s.name, s.targets, s.pollIntervalSec);
      defaults.targets[s.name] = env.target;
      defaults.intervals[s.name] = env.interval;
    }
  }

  const args: ServerArgs = {
    host: ENV.HOST,
    port: ENV.PORT,
    dbPath: ENV.DB_PATH ? resolve(ENV.DB_PATH) : join(ROOT_DIR, "data", "feed.db"),
    sqBin: ENV.SQ_BIN,
    sqPort: ENV.SQ_PORT,
    ardiaBin: ENV.ARDIA_BIN,
    identity: ENV.SQ_IDENTITY,
    noOpenExtension: ENV.NO_OPEN_EXTENSION,
    noAutoRefresh: ENV.NO_AUTO_REFRESH,
    ...defaults,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (parseSourceFlag(a, next, args, true)) continue;
    if (a === "--host") args.host = next();
    else if (a === "--port") args.port = Number(next());
    else if (a === "--db") args.dbPath = resolve(next());
    else if (a === "--sq-bin") args.sqBin = next();
    else if (a === "--sq-port") args.sqPort = Number(next());
    else if (a === "--ardia-bin") args.ardiaBin = next();
    else if (a === "--identity") args.identity = next();
    else if (a === "--no-open-extension") args.noOpenExtension = true;
    else if (a === "--no-auto-refresh") args.noAutoRefresh = true;
    else if (a === "-h" || a === "--help") {
      console.log(`yafeed server (Bun)
Usage: bun run src/server.ts [options]
  --host <host>             Bind address (default: 127.0.0.1)
  --port <port>             Port (default: 8787)
  --db <path>               SQLite file (default: data/feed.db)
  --sq-bin <path>           sq CLI binary (default: sq)
  --sq-port <port>          sq daemon port
  --ardia-bin <path>        ardia CLI binary
  --identity <name>         sq identity
${sourceFlagsHelp(true)}
  --no-open-extension       Do not open extension tabs
  --no-auto-refresh         Disable background pollers`);
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(Bun.argv.slice(2));
const ardiaBin = resolveArdiaBin(args.ardiaBin);

const broker = new EventBroker();
const store = new TimelineStore({
  dbPath: args.dbPath,
  broker,
  sources: SOURCES.map((def) =>
    def.create({
      target: args.targets[def.name]!,
      sq: { bin: args.sqBin, identity: args.identity, port: args.sqPort },
      ardiaBin,
      allowOpenExtension: !args.noOpenExtension,
      reuseExisting: true,
    })
  ),
});

if (!args.noAutoRefresh) {
  store.startPoller(
    SOURCES.map((def) => ({
      source: def.name,
      intervalSec: args.intervals[def.name]!,
      initialDelaySec: def.pollInitialDelaySec,
    }))
  );
}

const server = Bun.serve({
  hostname: args.host,
  port: args.port,
  idleTimeout: 0,
  fetch: createHandler({ store, broker, staticFiles: new StaticFiles(join(ROOT_DIR, "static")) }),
});

console.log(`yafeed (Bun) running at http://${server.hostname}:${server.port}`);

let shuttingDown = false;
async function shutdown(signalName: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signalName}, shutting down…`);
  try {
    server.stop(true);
  } catch {
    // ignore
  }
  await store.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
