// Thin wrapper around the Ardia browser CLI (`ardia browse --session <s> --json ...`).
//
// Site-agnostic: tab bookkeeping and script execution. What a script does on
// the page lives with each source (src/source/<name>/page-scripts.ts).
//
// Long-lived sessions (`persistent: true`) communicate over a warm
// `ardia browse --session <s> stdio` NDJSON coprocess to avoid process-spawn
// overhead on every poll, with automatic fallback to one-shot spawns.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCommand } from "./exec.ts";

export const ARDIA_FALLBACK_BIN = join(
  homedir(),
  ".local/share/ardia-gpui/ProgramsV3/cli/current/bin/ardia"
);

export interface ArdiaErrorDetails {
  code?: string;
  exitCode?: number;
  timedOut?: boolean;
}

export class ArdiaError extends Error {
  readonly code?: string;
  readonly exitCode?: number;
  readonly timedOut: boolean;

  constructor(message: string, details?: ArdiaErrorDetails) {
    super(message);
    this.name = "ArdiaError";
    this.code = details?.code;
    this.exitCode = details?.exitCode;
    this.timedOut = Boolean(details?.timedOut);
  }
}

const UNREACHABLE_RE =
  /ardia unreachable|disconnected|not running|econnrefused|enoent|cannot connect|connection refused|socket.*closed/i;
const TAB_GONE_RE =
  /no_session_tab|unknown tab|tab not found|no such tab|target closed|target not found|session closed|cannot attach|no tab with id|tab.*closed/i;

/** True when Ardia itself is not running or cannot be contacted (exit 2 / connection error). */
export function isArdiaUnreachableError(err: unknown): boolean {
  if (err instanceof ArdiaError && err.exitCode === 2) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return UNREACHABLE_RE.test(msg);
}

/** True when a previously cached tabId no longer exists (tab closed externally / Ardia restarted). */
export function isArdiaTabGoneError(err: unknown): boolean {
  if (err instanceof ArdiaError && err.code === "no_session_tab") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return TAB_GONE_RE.test(msg);
}

/**
 * Resolves the ardia binary: explicit path/name, else $PATH (bypassing the
 * `/usr/bin/ardia` shell wrapper when the native CLI binary exists), else fallback.
 */
export function resolveArdiaBin(explicit?: string | null): string | null {
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    return Bun.which(explicit) ?? null;
  }
  const found = Bun.which("ardia");
  if (found === "/usr/bin/ardia" && existsSync(ARDIA_FALLBACK_BIN)) {
    return ARDIA_FALLBACK_BIN;
  }
  if (found) return found;
  if (existsSync(ARDIA_FALLBACK_BIN)) return ARDIA_FALLBACK_BIN;
  return null;
}

export interface ArdiaTabInfo {
  tabId?: string;
  appTabId?: string | null;
  targetId?: string | null;
  label?: string | null;
  openedBy?: string | null;
  openedBySession?: boolean;
  active?: boolean;
  url?: string;
  title?: string;
}

interface ArdiaResponse {
  success?: boolean;
  error?: unknown;
  code?: string;
  data?: {
    tabs?: ArdiaTabInfo[];
    tabId?: string;
    id?: string;
    value?: Record<string, unknown>;
  };
}

interface StdioReply {
  id?: number | string;
  ok?: boolean;
  exit?: number;
  out?: string;
  err?: string;
}

interface PendingStdioRequest {
  resolve: (reply: StdioReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Persistent NDJSON coprocess (`ardia browse --session <s> stdio`) with auto-respawn. */
class ArdiaStdioClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingStdioRequest>();
  private hasSucceededOnce = false;
  private consecutiveTimeouts = 0;
  private disabled = false;

  constructor(
    private readonly bin: string,
    private readonly session: string
  ) {}

  get isAvailable(): boolean {
    return !this.disabled;
  }

  private ensureStarted(): ReturnType<typeof Bun.spawn> {
    if (this.proc) return this.proc;

    const proc = Bun.spawn([this.bin, "browse", "--session", this.session, "stdio"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;
    this.consecutiveTimeouts = 0;

    let stderrBuf = "";
    const stderrReader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const stderrDec = new TextDecoder();
    void (async () => {
      try {
        while (true) {
          const { value, done } = await stderrReader.read();
          if (done) break;
          if (stderrBuf.length < 2048) stderrBuf += stderrDec.decode(value, { stream: true });
        }
      } catch {
        // ignore
      }
    })();

    const stdoutReader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const stdoutDec = new TextDecoder();
    void (async () => {
      let buf = "";
      try {
        while (true) {
          const { value, done } = await stdoutReader.read();
          if (done) break;
          buf += stdoutDec.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) this.handleLine(line);
            nl = buf.indexOf("\n");
          }
        }
      } catch {
        // stream closed
      } finally {
        const exitCode = await proc.exited.catch(() => -1);
        if (this.proc === proc) this.proc = null;
        if (!this.hasSucceededOnce && /unknown command|invalid.*stdio|unrecognized/i.test(stderrBuf)) {
          this.disabled = true;
        }
        const detail = stderrBuf.trim() || `ardia stdio exited (${exitCode})`;
        const err = new ArdiaError(detail, { exitCode });
        for (const [id, req] of this.pending) {
          clearTimeout(req.timer);
          this.pending.delete(id);
          req.reject(err);
        }
      }
    })();

    return proc;
  }

  private handleLine(line: string): void {
    let reply: StdioReply;
    try {
      reply = JSON.parse(line) as StdioReply;
    } catch {
      return;
    }
    const id = typeof reply.id === "number" ? reply.id : Number(reply.id);
    const req = this.pending.get(id);
    if (!req) return;
    clearTimeout(req.timer);
    this.pending.delete(id);
    this.hasSucceededOnce = true;
    this.consecutiveTimeouts = 0;
    req.resolve(reply);
  }

  private writeJsonLine(proc: ReturnType<typeof Bun.spawn>, obj: unknown): void {
    const stdin = proc.stdin;
    if (!stdin || typeof stdin === "number") {
      throw new ArdiaError("ardia stdio stdin unavailable");
    }
    stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request(argv: string[], timeoutMs: number, opts?: { full?: boolean }): Promise<StdioReply> {
    return new Promise<StdioReply>((resolve, reject) => {
      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = this.ensureStarted();
      } catch (err) {
        this.disabled = true;
        reject(err instanceof Error ? err : new ArdiaError(String(err)));
        return;
      }

      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.consecutiveTimeouts += 1;
        try {
          if (this.proc === proc) this.writeJsonLine(proc, { cancel: id });
        } catch {
          // ignore
        }
        if (this.consecutiveTimeouts >= 2 && this.proc === proc) {
          this.stop();
        }
        reject(new ArdiaError(`ardia command timed out after ${timeoutMs}ms`, { timedOut: true }));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.writeJsonLine(proc, {
          id,
          argv,
          json: true,
          full: Boolean(opts?.full),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.stop();
        reject(err instanceof Error ? err : new ArdiaError(String(err)));
      }
    });
  }

  stop(): void {
    const proc = this.proc;
    this.proc = null;
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      this.pending.delete(id);
      req.reject(new ArdiaError("ardia stdio stopped"));
    }
    if (!proc) return;
    try {
      const stdin = proc.stdin;
      if (stdin && typeof stdin !== "number") stdin.end();
    } catch {
      // ignore
    }
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
}

/** One named Ardia session. Tabs opened through it are tagged with the session name. */
export class ArdiaSession {
  private readonly stdio: ArdiaStdioClient | null;

  constructor(
    readonly bin: string,
    readonly session: string,
    opts?: { persistent?: boolean }
  ) {
    this.stdio = opts?.persistent ? new ArdiaStdioClient(bin, session) : null;
  }

  private parseResponse(stdout: string, stderr: string, exitCode: number): ArdiaResponse {
    const trimmed = stdout.trim();
    if (trimmed) {
      try {
        const payload = JSON.parse(trimmed) as ArdiaResponse;
        if (!payload.success) {
          throw new ArdiaError(String(payload.error ?? "ardia command failed"), {
            code: payload.code,
            exitCode,
          });
        }
        return payload;
      } catch (err) {
        if (err instanceof ArdiaError) throw err;
        if (exitCode !== 0) {
          throw new ArdiaError(`ardia failed (${exitCode}): ${stderr || trimmed}`, { exitCode });
        }
        throw new ArdiaError(`ardia returned non-JSON: ${trimmed.slice(0, 200)}`, { exitCode });
      }
    }
    if (exitCode !== 0) {
      throw new ArdiaError(`ardia failed (${exitCode}): ${stderr || "empty output"}`, { exitCode });
    }
    throw new ArdiaError("ardia returned empty output", { exitCode });
  }

  private async runSpawn(
    args: string[],
    timeoutMs: number,
    opts?: { full?: boolean }
  ): Promise<ArdiaResponse> {
    const cmd = [
      this.bin,
      "browse",
      "--session",
      this.session,
      "--json",
      ...(opts?.full ? ["--full"] : []),
      ...args,
    ];
    const res = await runCommand(cmd, timeoutMs);
    if (res.timedOut) {
      throw new ArdiaError(`ardia command timed out after ${timeoutMs}ms`, { timedOut: true });
    }
    return this.parseResponse(res.stdout, res.stderr, res.exitCode);
  }

  async run(args: string[], timeoutMs = 25_000, opts?: { full?: boolean }): Promise<ArdiaResponse> {
    if (this.stdio?.isAvailable) {
      try {
        const reply = await this.stdio.request(args, timeoutMs, opts);
        const exitCode = typeof reply.exit === "number" ? reply.exit : reply.ok ? 0 : 1;
        return this.parseResponse(reply.out ?? "", reply.err ?? "", exitCode);
      } catch (err) {
        if (!this.stdio.isAvailable) {
          return this.runSpawn(args, timeoutMs, opts);
        }
        throw err;
      }
    }
    return this.runSpawn(args, timeoutMs, opts);
  }

  async listTabs(): Promise<ArdiaTabInfo[]> {
    const res = await this.run(["tab", "list"], 10_000);
    return res.data?.tabs ?? [];
  }

  /** Opens a background tab and returns its id (falls back to looking it up by label). */
  async openBackgroundTab(url: string, label: string): Promise<string> {
    let opened: ArdiaResponse;
    try {
      opened = await this.run(
        ["tab", "new", "--background", "--instant-motion", "--label", label, url],
        25_000
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/label\b.*\balready used/i.test(msg)) throw err;
      const existing = (await this.listTabs()).find((t) => t.label === label && Boolean(t.tabId));
      if (existing?.tabId) return String(existing.tabId);
      opened = await this.run(["tab", "new", "--background", "--instant-motion", url], 25_000);
    }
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

  /** Stops the persistent stdio coprocess without closing any browser tabs. */
  dispose(): void {
    this.stdio?.stop();
  }

  /** Best-effort: closes every tab owned by this session and stops the coprocess. */
  async closeQuietly(): Promise<void> {
    try {
      await this.run(["close"], 10_000);
    } catch {
      // best-effort cleanup
    } finally {
      this.dispose();
    }
  }

  /**
   * Runs an Ardia automation script and returns its `return` value.
   * `close: true` closes the session's tabs afterwards (one-shot use).
   */
  async script(
    source: string,
    timeoutMs: number,
    opts?: { close?: boolean }
  ): Promise<Record<string, unknown>> {
    const args = opts?.close ? ["script", "--close", "-e", source] : ["script", "-e", source];
    const payload = await this.run(args, timeoutMs, { full: true });
    return payload.data?.value ?? {};
  }
}
