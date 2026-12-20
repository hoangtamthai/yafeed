// Source registry. To add a site, create src/sources/<name>/index.ts exporting a
// SourceDefinition and append it to SOURCES below — the store, HTTP API,
// pollers, CLI flags (`--<name>-target`, `--<name>-interval`) and markdown
// output all pick it up automatically. See ./README.md.

import { threadsSource } from "./threads/index.ts";
import type { SourceDefinition } from "./types.ts";
import { xSource } from "./x/index.ts";

export const SOURCES: readonly SourceDefinition[] = [xSource, threadsSource];

export const SOURCE_NAMES: readonly string[] = SOURCES.map((s) => s.name);

export function getSource(name: string): SourceDefinition | undefined {
  return SOURCES.find((s) => s.name === name);
}

/**
 * Normalizes a user-supplied source selector: a registered name selects that
 * source, anything else ("both", "all", "", unknown) selects every source.
 */
export function selectSources(selector: string | null | undefined): SourceDefinition[] {
  const one = selector ? getSource(selector) : undefined;
  return one ? [one] : [...SOURCES];
}

// ---------------------------------------------------------------------------
// Per-source CLI flags
// ---------------------------------------------------------------------------

export interface SourceFlagValues {
  targets: Record<string, string>;
  intervals: Record<string, number>;
}

export function defaultSourceFlags(): SourceFlagValues {
  return {
    targets: Object.fromEntries(SOURCES.map((s) => [s.name, s.targets[0]])),
    intervals: Object.fromEntries(SOURCES.map((s) => [s.name, s.pollIntervalSec])),
  };
}

/**
 * Handles `--<name>-target <mode>` and (if `withIntervals`) `--<name>-interval <sec>`.
 * Returns false when `flag` is not a source flag.
 */
export function parseSourceFlag(
  flag: string,
  next: () => string,
  into: SourceFlagValues,
  withIntervals: boolean
): boolean {
  for (const s of SOURCES) {
    if (flag === `--${s.name}-target`) {
      const v = next();
      if (!s.targets.includes(v)) throw new Error(`Invalid ${flag}: ${v} (expected ${s.targets.join(" | ")})`);
      into.targets[s.name] = v;
      return true;
    }
    if (withIntervals && flag === `--${s.name}-interval`) {
      into.intervals[s.name] = Number(next());
      return true;
    }
  }
  return false;
}

export function sourceFlagsHelp(withIntervals: boolean): string {
  const lines: string[] = [];
  for (const s of SOURCES) {
    lines.push(`  ${`--${s.name}-target <mode>`.padEnd(26)}${s.targets.join(" | ")}`);
    if (withIntervals) {
      lines.push(
        `  ${`--${s.name}-interval <sec>`.padEnd(26)}${s.label} live poll interval (default: ${s.pollIntervalSec}, 0 disables)`
      );
    }
  }
  return lines.join("\n");
}
