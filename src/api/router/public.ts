// Static file server with an in-memory gzip/ETag cache (invalidated by mtime + size).

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { acceptsGzip, jsonResponse } from "../responses.ts";

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/vnd.microsoft.icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".webmanifest", ".txt"]);

interface CachedAsset {
  mtimeMs: number;
  size: number;
  raw: Uint8Array<ArrayBuffer>;
  gzip: Uint8Array<ArrayBuffer> | null;
  etag: string;
  contentType: string;
}

export class StaticFiles {
  private readonly cache = new Map<string, CachedAsset>();

  constructor(private readonly dir: string) {}

  private load(relPath: string): CachedAsset | null {
    const clean = relPath.replace(/^\/+/, "") || "index.html";
    const resolved = resolve(this.dir, clean);
    if (resolved !== this.dir && !resolved.startsWith(this.dir + sep)) return null;
    if (!existsSync(resolved)) return null;

    let st;
    try {
      st = statSync(resolved);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;

    const cached = this.cache.get(resolved);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;

    const rawBuf = readFileSync(resolved);
    const raw = new Uint8Array(rawBuf.buffer as ArrayBuffer, rawBuf.byteOffset, rawBuf.byteLength);
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(raw);
    const ext = extname(resolved).toLowerCase();
    const entry: CachedAsset = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      raw,
      gzip:
        COMPRESSIBLE_EXTS.has(ext) && raw.byteLength >= 256
          ? (Bun.gzipSync(raw) as Uint8Array<ArrayBuffer>)
          : null,
      etag: `"${hasher.digest("hex").slice(0, 16)}"`,
      contentType: MIME_MAP[ext] ?? "application/octet-stream",
    };
    this.cache.set(resolved, entry);
    return entry;
  }

  serve(req: Request, relPath: string, headOnly = false): Response {
    const asset = this.load(relPath);
    if (!asset) return jsonResponse(req, 404, { error: "Not found" }, headOnly);

    const baseHeaders: Record<string, string> = {
      ETag: asset.etag,
      "Cache-Control": "public, max-age=0, must-revalidate",
    };
    if (req.headers.get("if-none-match") === asset.etag) {
      return new Response(null, { status: 304, headers: { ...baseHeaders, "Content-Length": "0" } });
    }

    const useGzip = asset.gzip !== null && acceptsGzip(req);
    const body = useGzip ? asset.gzip! : asset.raw;
    const headers = new Headers({
      ...baseHeaders,
      "Content-Type": asset.contentType,
      "Content-Length": String(body.byteLength),
    });
    if (asset.gzip !== null) headers.set("Vary", "Accept-Encoding");
    if (useGzip) headers.set("Content-Encoding", "gzip");
    return new Response(headOnly ? null : body, { status: 200, headers });
  }
}
