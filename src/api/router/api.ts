// HTTP API routes. All source-specific behaviour is behind TimelineStore.
//
//   GET  /api/events     Server-Sent Events (status, new_posts, older_posts, updated_posts, posts_seen)
//   GET  /api/status     ServerStatus
//   GET  /api/feed       ?source=all|<name>&feed=all|for_you|following&seen=unseen|seen|all&q=&before=<cursor>&limit=
//   POST /api/refresh    { source?: "both"|<name>, reload?: boolean }  (?wait=1 to block)
//   POST /api/more       { source?: "both"|<name>, feed?: string }     older posts
//   POST /api/like       { id: string, liked?: boolean }
//   POST /api/seen       { ids?: string[], all?: boolean, source?: string, feed?: string }
//   GET  /*              static files from ./static

import type { EventBroker } from "../../service/timeline/event-broker.ts";
import type { TimelineStore } from "../../service/timeline/timeline-service.ts";
import { jsonResponse, readJsonBody } from "../responses.ts";
import type { StaticFiles } from "./public.ts";

function isTruthyParam(v: string | null): boolean {
  const s = (v ?? "").toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

export function createHandler(deps: {
  store: TimelineStore;
  broker: EventBroker;
  staticFiles: StaticFiles;
}): (req: Request) => Promise<Response> {
  const { store, broker, staticFiles } = deps;

  return async function handle(req: Request): Promise<Response> {
    const method = req.method;
    const url = new URL(req.url);
    const path = url.pathname;
    const headOnly = method === "HEAD";

    if (method === "GET" || headOnly) {
      if (path === "/api/events" && !headOnly) {
        return broker.createResponse(store.status(), req.signal);
      }
      if (path === "/api/status") {
        return jsonResponse(req, 200, store.status(), headOnly);
      }
      if (path === "/api/feed") {
        const p = url.searchParams;
        const parsedLimit = Number.parseInt(p.get("limit") ?? "20", 10);
        const rawSeen = (p.get("seen") ?? "all").toLowerCase();
        const seen = rawSeen === "unseen" || rawSeen === "seen" ? rawSeen : "all";
        const result = store.queryFeed({
          source: (p.get("source") ?? "all").toLowerCase(),
          feed: (p.get("feed") ?? "all").toLowerCase(),
          seen,
          q: p.get("q") ?? "",
          before: p.get("before"),
          limit: Number.isFinite(parsedLimit) ? parsedLimit : 20,
        });
        return jsonResponse(req, 200, result, headOnly);
      }
      if (path === "/" || path === "/index.html") return staticFiles.serve(req, "index.html", headOnly);
      if (path.startsWith("/static/")) return staticFiles.serve(req, path.slice("/static/".length), headOnly);
      return staticFiles.serve(req, path, headOnly);
    }

    if (method === "POST") {
      const body = await readJsonBody(req);

      if (path === "/api/refresh") {
        const wait = isTruthyParam(url.searchParams.get("wait"));
        const { started, status } = await store.refresh({
          source: String(body.source ?? "both").toLowerCase(),
          wait,
          reload: body.reload !== undefined ? Boolean(body.reload) : true,
        });
        return jsonResponse(req, wait ? 200 : started ? 202 : 409, { started, status });
      }

      if (path === "/api/more") {
        const result = await store.scrollMore({
          source: String(body.source ?? "both").toLowerCase(),
          feed: String(body.feed ?? "all").toLowerCase(),
        });
        return jsonResponse(req, result.ok ? 200 : 502, result);
      }

      if (path === "/api/like") {
        const postId = String(body.id ?? "").trim();
        if (!postId) return jsonResponse(req, 400, { ok: false, error: "Missing post id" });
        const desired = typeof body.liked === "boolean" ? body.liked : null;
        const { statusCode, ...payload } = await store.toggleLike(postId, desired);
        return jsonResponse(req, payload.ok ? 200 : statusCode ?? 502, payload);
      }

      if (path === "/api/seen") {
        if (body.all === true) {
          const source = String(body.source ?? "all").toLowerCase();
          const feed = String(body.feed ?? "all").toLowerCase();
          const { marked, status } = store.markAllSeen({ source, feed });
          return jsonResponse(req, 200, { ok: true, marked, status });
        }
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
        if (ids.length === 0) {
          return jsonResponse(req, 400, { ok: false, error: "Missing ids or all: true" });
        }
        const { marked, status } = store.markSeen(ids);
        return jsonResponse(req, 200, { ok: true, marked, status });
      }

      return jsonResponse(req, 404, { error: "Not found" });
    }

    return jsonResponse(req, 405, { error: "Method not allowed" });
  };
}
