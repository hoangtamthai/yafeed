// JSON request/response helpers.

export function acceptsGzip(req: Request): boolean {
  return (req.headers.get("accept-encoding") ?? "").includes("gzip");
}

/** JSON response, gzip-compressed when the client accepts it and the body is >= 1 KiB. */
export function jsonResponse(req: Request, status: number, data: unknown, headOnly = false): Response {
  const raw = Buffer.from(JSON.stringify(data), "utf-8");
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });

  if (raw.byteLength >= 1024 && acceptsGzip(req)) {
    const compressed = Bun.gzipSync(raw);
    headers.set("Content-Encoding", "gzip");
    headers.set("Vary", "Accept-Encoding");
    headers.set("Content-Length", String(compressed.byteLength));
    return new Response(headOnly ? null : (compressed as Uint8Array<ArrayBuffer>), { status, headers });
  }

  headers.set("Content-Length", String(raw.byteLength));
  return new Response(headOnly ? null : raw, { status, headers });
}

/** Parses a JSON object body (max 64 KiB); anything invalid becomes `{}`. */
export async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const text = await req.text();
    if (!text) return {};
    const parsed = JSON.parse(text.slice(0, 65_536));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
