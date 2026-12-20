// Markdown rendering of one-shot fetch results (CLI `--format markdown`).

import type { FetchResult, RawPost } from "../core/types.ts";

export interface RenderSection {
  label: string;
  result: FetchResult;
}

function oneLine(text: string | undefined): string {
  return (text ?? "").replaceAll("\n", " / ");
}

function titleCase(feed: string): string {
  return feed.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function renderPost(p: RawPost, idx: number, showFeed: boolean): string[] {
  const stats = p.stats ?? {};
  const statStr =
    stats.replies !== undefined ? ` · ${stats.replies}/${stats.reposts ?? "0"}/${stats.likes ?? "0"}` : "";
  const feedTag = showFeed && (p.feed === "for_you" || p.feed === "following") ? ` [${p.feed}]` : "";
  const rep = p.reposted ? ` *(${p.reposted})*` : "";
  const link = p.url ? ` — [post](${p.url})` : "";
  const handle = p.handle ?? "";
  const hasDistinctAuthor = Boolean(p.author && p.author !== handle.replace(/^@/, ""));
  const who = hasDistinctAuthor ? p.author! : handle || "Unknown";
  const meta = hasDistinctAuthor ? `(\`${handle}\`, ${p.age ?? ""})` : `(${p.age ?? ""})`;
  const lines = [
    `${idx + 1}. **${who}** ${meta}${feedTag}${statStr}${rep}${link}: ${oneLine(p.text)}`,
  ];
  if (p.quoted) {
    const q = p.quoted;
    lines.push(`   - *Quoting ${q.author ?? ""} (\`${q.handle ?? ""}\`, ${q.age ?? ""})*: ${oneLine(q.text)}`);
  }
  return lines;
}

export function renderMarkdown(fetchedAt: string, sections: RenderSection[]): string {
  const lines: string[] = [`# Timelines (${fetchedAt})`, ""];

  for (const { label, result: r } of sections) {
    lines.push(`## ${label}`);
    if (!r.ok) {
      lines.push(`- Error: ${r.error ?? "unknown"}`, "");
      continue;
    }

    let meta = `target=\`${r.target ?? "?"}\`, reused=${Boolean(r.reusedTab)}`;
    if (r.account) meta += `, account=\`@${r.account.replace(/^@/, "")}\``;
    if (typeof r.newPostsQueued === "number") meta += `, queued=${r.newPostsQueued}`;
    lines.push(`- Status: ok (${meta})`);

    if (r.feeds) {
      for (const [feedName, items] of Object.entries(r.feeds)) {
        if (!items || items.length === 0) continue;
        lines.push(`### ${titleCase(feedName)}`);
        items.forEach((p, idx) => lines.push(...renderPost(p, idx, false)));
      }
    } else {
      (r.posts ?? []).forEach((p, idx) => lines.push(...renderPost(p, idx, true)));
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
