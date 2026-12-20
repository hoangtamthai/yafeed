#!/usr/bin/env bun
// One-shot fetcher: reads each selected source once (throwaway tabs) and prints JSON or Markdown.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { renderMarkdown } from "./lib/markdown.ts";
import type { FetchResult } from "./lib/types.ts";
import {
  defaultSourceFlags,
  parseSourceFlag,
  selectSources,
  SOURCE_NAMES,
  sourceFlagsHelp,
  type SourceFlagValues,
} from "./source/index.ts";
import { resolveArdiaBin } from "./utils/browser/ardia.ts";
import { ENV } from "./utils/env.ts";
import { errorMessage } from "./utils/format.ts";

interface CliOptions extends SourceFlagValues {
  source: string;
  reuseExisting: boolean;
  allowOpenExtension: boolean;
  format: "json" | "markdown";
  includeRaw: boolean;
  out: string | null;
  sqBin: string;
  ardiaBin: string | null;
  identity: string | null;
  port: number | null;
  timeoutSec: number;
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    source: "both",
    reuseExisting: true,
    allowOpenExtension: true,
    format: "json",
    includeRaw: false,
    out: null,
    sqBin: ENV.SQ_BIN,
    ardiaBin: ENV.ARDIA_BIN,
    identity: ENV.SQ_IDENTITY,
    port: ENV.SQ_PORT,
    timeoutSec: 45,
    ...defaultSourceFlags(),
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (parseSourceFlag(a, next, opts, false)) continue;
    if (a === "--source") {
      const v = next();
      if (v === "both" || v === "all" || SOURCE_NAMES.includes(v)) opts.source = v;
      else throw new Error(`Invalid --source: ${v} (expected both | ${SOURCE_NAMES.join(" | ")})`);
    } else if (a === "--no-reuse-existing") opts.reuseExisting = false;
    else if (a === "--no-open-extension") opts.allowOpenExtension = false;
    else if (a === "--format") {
      const v = next();
      if (v === "json" || v === "markdown") opts.format = v;
      else throw new Error(`Invalid --format: ${v}`);
    } else if (a === "--include-raw") opts.includeRaw = true;
    else if (a === "--out") opts.out = next();
    else if (a === "--sq-bin") opts.sqBin = next();
    else if (a === "--ardia-bin") opts.ardiaBin = next();
    else if (a === "--identity") opts.identity = next();
    else if (a === "--port") opts.port = Number(next());
    else if (a === "--timeout") opts.timeoutSec = Number(next());
    else if (a === "-h" || a === "--help") {
      console.log(`Fetch timelines once via Ardia / sq (Bun CLI)
Usage: bun run src/cli.ts [options]
  --source <both|${SOURCE_NAMES.join("|")}>
${sourceFlagsHelp(false)}
  --no-reuse-existing       Never reuse tabs already open in your browser
  --no-open-extension       Never open tabs in your browser
  --format <json|markdown>
  --include-raw             Keep raw snapshot text in JSON output
  --out <path>
  --sq-bin <path>
  --ardia-bin <path>
  --identity <name>
  --port <port>             sq daemon port
  --timeout <sec>           sq command timeout (default: 45)`);
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseCliArgs(Bun.argv.slice(2));
const ardiaBin = resolveArdiaBin(opts.ardiaBin);
const selected = selectSources(opts.source);

const results = await Promise.all(
  selected.map(async (def): Promise<[string, FetchResult]> => {
    try {
      const res = await def.fetchOnce({
        target: opts.targets[def.name]!,
        sq: { bin: opts.sqBin, identity: opts.identity, port: opts.port },
        sqTimeoutMs: opts.timeoutSec * 1000,
        ardiaBin,
        allowOpenExtension: opts.allowOpenExtension,
        reuseExisting: opts.reuseExisting,
      });
      if (!opts.includeRaw) delete res.rawText;
      return [def.name, res];
    } catch (err) {
      return [def.name, { ok: false, error: errorMessage(err) }];
    }
  })
);

const sources = Object.fromEntries(results);
const ok = results.every(([, r]) => r.ok);
const fetchedAt = new Date().toISOString();

const output =
  opts.format === "markdown"
    ? renderMarkdown(
        fetchedAt,
        selected.map((def) => ({ label: def.label, result: sources[def.name]! }))
      )
    : `${JSON.stringify({ fetchedAt, ok, sources }, null, 2)}\n`;

if (opts.out) {
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, output, "utf-8");
} else {
  process.stdout.write(output);
}

process.exit(ok ? 0 : 1);
