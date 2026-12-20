#!/usr/bin/env bun
// yafeed server entry point: parse flags, create sources, start HTTP + pollers.

import { join, resolve } from "node:path";
import { resolveArdiaBin } from "./browser/ardia.ts";
import { EventBroker } from "./core/broker.ts";
import { TimelineStore } from "./core/store.ts";
import { createHandler } from "./http/routes.ts";
import { StaticFiles } from "./http/static.ts";
import {
  defaultSourceFlags,
  parseSourceFlag,
  SOURCES,
  sourceFlagsHelp,
  type SourceFlagValues,
} from "./sources/index.ts";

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

function envStr(key: string): string | undefined {
  const v = process.env[key]?.trim();
  return v ? v : undefined;
}

function envNum(key: string): number | undefined {
  const v = envStr(key);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${key}: ${v}`);
  return n;
}

function envBool(key: string): boolean {
  const v = envStr(key)?.toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function parseArgs(argv: string[]): ServerArgs {
  const defaults = defaultSourceFlags();
  for (const s of SOURCES) {
    const prefix = s.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    const target = envStr(`${prefix}_TARGET`);
    if (target !== undefined) {
      if (!s.targets.includes(target)) {
        throw new Error(`Invalid env ${prefix}_TARGET: ${target} (expected ${s.targets.join(" | ")})`);
      }
      defaults.targets[s.name] = target;
    }
    const interval = envNum(`${prefix}_INTERVAL`);
    if (interval !== undefined) defaults.intervals[s.name] = interval;
  }

  const args: ServerArgs = {
    host: envStr("HOST") ?? "127.0.0.1",
    port: envNum("PORT") ?? 8787,
    dbPath: envStr("DB_PATH") ? resolve(envStr("DB_PATH")!) : join(ROOT_DIR, "data", "feed.db"),
    sqBin: envStr("SQ_BIN") ?? "sq",
    sqPort: envNum("SQ_PORT") ?? null,
    ardiaBin: envStr("ARDIA_BIN") ?? null,
    identity: envStr("SQ_IDENTITY") ?? null,
    noOpenExtension: envBool("NO_OPEN_EXTENSION"),
    noAutoRefresh: envBool("NO_AUTO_REFRESH"),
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
