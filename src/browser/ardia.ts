// Thin wrapper around the Ardia browser CLI (`ardia browse --session <s> --json ...`).
//
// Site-agnostic: tab bookkeeping and script execution. What a script does on
// the page lives with each source (src/sources/<name>/page-scripts.ts).

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./exec.ts";

export const ARDIA_FALLBACK_BIN = join(
  homedir(),
  ".local/share/ardia-gpui/ProgramsV3/cli/current/bin/ardia"
);

export class ArdiaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArdiaError";
  }
}

/** Resolves the ardia binary: explicit path/name, then $PATH, then the GUI-bundled CLI. */
export function resolveArdiaBin(explicit?: string | null): string | null {
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    return Bun.which(explicit) ?? null;
  }
  const found = Bun.which("ardia");
  if (found) return found;
  if (existsSync(ARDIA_FALLBACK_BIN)) return ARDIA_FALLBACK_BIN;
  return null;
}

export interface ArdiaTabInfo {
  tabId?: string;
  label?: string | null;
  openedBy?: string | null;
  url?: string;
  title?: string;
}

interface ArdiaResponse {
  success?: boolean;
  error?: unknown;
  data?: {
    tabs?: ArdiaTabInfo[];
    tabId?: string;
    id?: string;
    value?: Record<string, unknown>;
  };
}

/** One named Ardia session. Tabs opened through it are tagged with the session name. */
export class ArdiaSession {
  constructor(
    readonly bin: string,
    readonly session: string
  ) {}

  async run(args: string[], timeoutMs = 25_000): Promise<ArdiaResponse> {
    const cmd = [this.bin, "browse", "--session", this.session, "--json", ...args];
    const res = await runCommand(cmd, timeoutMs);
    if (res.timedOut) throw new ArdiaError(`ardia command timed out after ${timeoutMs}ms`);
    if (res.exitCode !== 0) {
      throw new ArdiaError(`ardia failed (${res.exitCode}): ${res.stderr || res.stdout}`);
    }
    let payload: ArdiaResponse;
    try {
      payload = JSON.parse(res.stdout) as ArdiaResponse;
    } catch {
      throw new ArdiaError(`ardia returned non-JSON: ${res.stdout.slice(0, 200)}`);
    }
    if (!payload.success) {
      throw new ArdiaError(String(payload.error ?? "ardia command failed"));
    }
    return payload;
  }

  async listTabs(): Promise<ArdiaTabInfo[]> {
    const res = await this.run(["tab", "list"], 10_000);
    return res.data?.tabs ?? [];
  }

  /** Opens a background tab and returns its id (falls back to looking it up by label). */
  async openBackgroundTab(url: string, label: string): Promise<string> {
    const opened = await this.run(
      ["tab", "new", "--background", "--instant-motion", "--label", label, url],
      25_000
    );
    let tabId = opened.data?.tabId ?? opened.data?.id ?? null;
    if (!tabId) {
      const match = (await this.listTabs()).find(
        (t) => t.label === label || t.openedBy === this.session
      );
      tabId = match?.tabId ?? null;
    }
    if (!tabId) throw new ArdiaError("ardia `tab new` returned no tabId");
    return String(tabId);
  }

  /** Best-effort tab close; errors are swallowed. */
  async closeTabQuietly(tabId: string): Promise<void> {
    try {
      await this.run(["tab", "close", tabId], 10_000);
    } catch {
      // best-effort cleanup
    }
  }

  /** Best-effort: closes every tab owned by this session. */
  async closeQuietly(): Promise<void> {
    try {
      await this.run(["close"], 10_000);
    } catch {
      // best-effort cleanup
    }
  }

  /**
   * Runs an Ardia automation script and returns its `return` value.
   * `close: true` closes the session's tabs afterwards (one-shot use).
   */
  async script(source: string, timeoutMs: number, opts?: { close?: boolean }): Promise<Record<string, unknown>> {
    const args = opts?.close ? ["script", "--close", "-e", source] : ["script", "-e", source];
    const payload = await this.run(args, timeoutMs);
    return payload.data?.value ?? {};
  }
}
