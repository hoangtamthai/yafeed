// In-page scripts for threads.com.
//
// Everything in this file is JavaScript *source text* evaluated inside the
// headless/extension tab via `sq eval`. Results are JSON-stringified because
// `sq eval` returns them as a string.

/** Reads both visible columns ("For you" + "Following") and returns `{ account, url, title, count, posts }`. */
export const THREADS_EXTRACT_JS = String.raw`JSON.stringify((() => {
  const followingHeader = [...document.querySelectorAll('a[href="/following"], h2, span')]
    .find(el => (el.textContent || '').trim() === 'Following' && el.getBoundingClientRect().height > 0);
  const splitX = followingHeader ? followingHeader.getBoundingClientRect().left - 60 : Infinity;
  const profileLink = document.querySelector('a[aria-label="Profile"][href^="/@"]') ||
    [...document.querySelectorAll('a[href^="/@"]')].find(a => (a.textContent || '').trim() === 'Profile');
  const account = profileLink ? profileLink.getAttribute('href').replace(/^\//, '') : null;

  const seen = new Set();
  const posts = [];
  for (const a of document.querySelectorAll('a[href*="/post/"]')) {
    const rawHref = a.getAttribute('href') || '';
    const m = rawHref.match(/^\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)$/);
    if (!m) continue;
    const url = 'https://www.threads.com' + rawHref;
    if (seen.has(url)) continue;
    seen.add(url);

    const card = a.closest('[data-pressable-container]') ||
      a.parentElement?.parentElement?.parentElement?.parentElement;
    if (!card) continue;

    const rect = card.getBoundingClientRect();
    const feed = rect.left >= splitX && splitX !== Infinity ? 'following' : 'for_you';
    const timeEl = card.querySelector('time');
    const createdAt = timeEl ? timeEl.getAttribute('datetime') : null;
    const age = (a.textContent || '').trim();

    let avatar = null;
    const images = [];
    for (const img of card.querySelectorAll('img')) {
      const src = img.currentSrc || img.src || '';
      if (!src || !src.startsWith('http')) continue;
      const alt = (img.alt || '').trim();
      if (/profile picture/i.test(alt) && !avatar) {
        avatar = src;
      } else if ((img.naturalWidth || 0) >= 80 || (img.width || 0) >= 80 || alt) {
        if (!images.some(x => x.src === src)) {
          images.push({ src, alt });
        }
      }
    }

    const rawLines = (card.innerText || '')
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean);

    let reposted = null;
    let lines = [...rawLines];
    if (lines.length && /reposted\s+/i.test(lines[0])) {
      reposted = lines.shift();
    }

    const handle = m[1];
    if (lines.length && lines[0] === handle) lines.shift();
    let tag = null;
    if (lines.length && lines[0] === age) {
      lines.shift();
    } else if (lines.length >= 2 && lines[1] === age) {
      tag = lines.shift();
      lines.shift();
    } else if (lines.length && /^\d+[smhdwy]$/.test(lines[0])) {
      lines.shift();
    }

    const COUNT_RE = /^\d+(?:[.,]\d+)?[KMB]?$/i;
    const btnCount = (btn) => {
      const t = (btn.innerText || '').trim();
      if (COUNT_RE.test(t)) return t;
      const parts = t.split('\n').map(s => s.trim()).filter(Boolean);
      return parts.find(l => COUNT_RE.test(l)) || '';
    };

    let liked = null;
    let foundActionBtn = false;
    let likes = '';
    let replies = '';
    let reposts = '';
    let shares = '';
    for (const btn of card.querySelectorAll('[role="button"], button')) {
      const svgTitle = (btn.querySelector('svg title')?.textContent || '').trim();
      const svgAria = (btn.querySelector('svg')?.getAttribute('aria-label') || '').trim();
      const aria = (btn.getAttribute('aria-label') || '').trim();
      const lbl = svgTitle || svgAria || aria;
      if (!lbl) continue;
      if (liked === null && /^(Like|Unlike)$/i.test(lbl)) {
        foundActionBtn = true;
        liked = /^unlike$/i.test(lbl);
        likes = btnCount(btn);
      } else if (!replies && /^(Reply|Comment)$/i.test(lbl)) {
        foundActionBtn = true;
        replies = btnCount(btn);
      } else if (!reposts && /^(Repost|Unrepost|Remove)$/i.test(lbl)) {
        foundActionBtn = true;
        reposts = btnCount(btn);
      } else if (!shares && /^Share$/i.test(lbl)) {
        foundActionBtn = true;
        shares = btnCount(btn);
      }
    }

    const fallbackCounts = [];
    if (foundActionBtn) {
      const expected = [likes, replies, reposts, shares].filter(Boolean);
      for (let ei = expected.length - 1; ei >= 0; ei--) {
        if (lines.length && lines[lines.length - 1] === expected[ei]) {
          lines.pop();
        }
      }
    } else {
      while (lines.length && COUNT_RE.test(lines[lines.length - 1]) && fallbackCounts.length < 3) {
        fallbackCounts.unshift(lines.pop());
      }
    }

    let threadPart = null;
    if (lines.length >= 3 && lines[lines.length - 2] === '/' && /^\d+$/.test(lines[lines.length - 3]) && /^\d+$/.test(lines[lines.length - 1])) {
      threadPart = lines[lines.length - 3] + '/' + lines[lines.length - 1];
      lines = lines.slice(0, -3);
    }
    lines = lines.filter(l => l !== 'Translate' && l !== 'Reply' && l !== 'Follow');

    let stats = {};
    if (foundActionBtn) {
      stats = {
        likes: likes || '0',
        replies: replies || '0',
        reposts: reposts || '0',
      };
    } else if (fallbackCounts.length) {
      stats = {
        likes: fallbackCounts[0] || '0',
        replies: fallbackCounts[1] || '0',
        reposts: fallbackCounts[2] || '0',
      };
    }

    posts.push({
      handle: '@' + handle,
      author: handle,
      age,
      createdAt,
      feed,
      url,
      avatar,
      images: images.slice(0, 4),
      reposted,
      tag,
      threadPart,
      liked,
      stats,
      text: lines.join('\n').trim(),
    });
  }
  return { account, url: location.href, title: document.title, count: posts.length, posts };
})())`;

/** Scrolls the page and every inner scrollable column to trigger lazy loading. */
export const THREADS_SCROLL_JS = String.raw`JSON.stringify((() => {
  const beforeY = window.scrollY;
  const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  let scrolledInner = 0;
  for (const el of document.querySelectorAll('div')) {
    const s = getComputedStyle(el);
    if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 200) {
      const b = el.scrollTop;
      el.scrollTop = b + 1600;
      if (el.scrollTop > b) scrolledInner++;
    }
  }
  window.scrollBy(0, 1600);
  return { beforeY, afterY: window.scrollY, maxScroll, scrolledInner, articles: document.querySelectorAll('a[href*="/post/"]').length };
})())`;

/** Like/unlike through Threads' own Relay `commitMutation` (no DOM clicking). */
export function buildLikeScript(mediaID: string, desired: boolean | null): string {
  return `new Promise((resolve) => {
  let done = false;
  const finish = (obj) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    resolve(JSON.stringify(obj));
  };
  const timer = setTimeout(() => finish({ ok: false, error: "Threads mutation timed out" }), 15000);
  try {
    const mediaID = ${JSON.stringify(mediaID)};
    const desiredVal = ${JSON.stringify(desired)};
    const env = window.require("BarcelonaRelayEnvironment");
    const CometRelay = window.require("CometRelay");
    if (!env || !CometRelay || typeof CometRelay.commitMutation !== "function") {
      finish({ ok: false, retryable: true, error: "Threads Relay environment not ready" });
      return;
    }
    let prevLiked = null;
    try {
      const src = env.getStore().getSource();
      const ids = src.getRecordIDs();
      for (let i = 0; i < ids.length; i++) {
        const rec = src.get(ids[i]);
        if (rec && String(rec.pk ?? "") === mediaID && typeof rec.has_liked === "boolean") {
          prevLiked = rec.has_liked;
          break;
        }
      }
    } catch {}
    const wantLiked = typeof desiredVal === "boolean" ? desiredVal : (prevLiked !== null ? !prevLiked : true);
    const modName = wantLiked ? "useTHLikeMutationLikeMutation.graphql" : "useTHLikeMutationUnlikeMutation.graphql";
    const mutation = window.require(modName);
    if (!mutation) {
      finish({ ok: false, retryable: true, error: "Threads mutation module unavailable: " + modName });
      return;
    }
    const requestData = { container_module: "ig_text_feed_timeline" };
    try {
      const navMod = window.require("IGNavChain");
      const inst = navMod && typeof navMod.getInstance === "function" ? navMod.getInstance() : null;
      const nc = inst && typeof inst.getNavChainForSend === "function" ? inst.getNavChainForSend() : null;
      if (nc) requestData.nav_chain = nc;
    } catch {}
    CometRelay.commitMutation(env, {
      mutation,
      variables: { mediaID, requestData },
      onCompleted(response, errors) {
        if (Array.isArray(errors) && errors.length > 0) {
          finish({ ok: false, error: (errors[0] && errors[0].message) || JSON.stringify(errors[0]) });
          return;
        }
        const media = response && response.record && response.record.media;
        const liked = (media && typeof media.has_liked === "boolean") ? media.has_liked : wantLiked;
        const likeCount = (media && typeof media.like_count === "number") ? media.like_count : null;
        const toggled = prevLiked !== null ? prevLiked !== liked : true;
        finish({ ok: true, liked, likeCount, toggled });
      },
      onError(err) {
        finish({ ok: false, error: (err && err.message) ? err.message : String(err) });
      },
    });
  } catch (err) {
    finish({ ok: false, retryable: true, error: (err && err.message) ? err.message : String(err) });
  }
})`;
}
