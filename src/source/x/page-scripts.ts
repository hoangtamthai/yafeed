// In-page scripts for x.com.
//
// Everything in this file is JavaScript *source text* that runs inside the
// browser tab (via Ardia `script -e` / `p.evaluate`), not in Bun. Keep it
// self-contained: it cannot import anything from the server.

import { X_HOME_URL } from "./urls.ts";

/**
 * Walks the rendered home timeline and returns
 * `{ account, feed, tabs, newPostsQueued, news, url, title, count, posts }`.
 * Evaluated with `p.evaluate(() => (X_EXTRACT_JS))`.
 */
export const X_EXTRACT_JS = String.raw`(() => {
  const SNOWFLAKE_EPOCH = 1288834974657n;
  const STATUS_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)$/;
  const HANDLE_RE = /^@[A-Za-z0-9_]{1,30}$/;
  const AGE_RE = /^(?:\d+[smhdwy]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d+(?:,\s*\d{4})?)$/;
  const COUNT_RE = /^\d+(?:\.\d+)?[KMB]?$/;
  const DURATION_RE = /^\d{2}:\d{2}(?:\s*\/\s*\d{2}:\d{2})?$/;

  function snowflakeToIso(idStr) {
    try {
      const ms = Number((BigInt(idStr) >> 22n) + SNOWFLAKE_EPOCH);
      if (!Number.isFinite(ms) || ms <= 0) return null;
      return new Date(ms).toISOString();
    } catch {
      return null;
    }
  }

  function upgradeAvatar(src) {
    if (!src) return null;
    return src.replace(/_normal\.(jpg|jpeg|png|webp)(\?|$)/i, '_x96.$1$2');
  }

  function extractCount(aria, text) {
    const cleanText = (text || '').trim();
    if (cleanText && COUNT_RE.test(cleanText)) return cleanText;
    const m = String(aria || '').match(/^(\d[\d,]*)/);
    return m ? m[1].replace(/,/g, '') : '0';
  }

  const tabs = [...document.querySelectorAll('[role="tablist"] [role="tab"]')];
  const selectedTab = tabs.find(t => t.getAttribute('aria-selected') === 'true');
  const selectedTabName = selectedTab ? (selectedTab.innerText || '').trim() : '';
  const activeFeed = /^following$/i.test(selectedTabName) ? 'following' : 'for_you';

  const profileLink = document.querySelector('a[aria-label="Profile"], nav a[href^="/"][aria-label*="Profile"]');
  const profileHref = profileLink ? (profileLink.getAttribute('href') || '').trim() : '';
  const account = /^\/[A-Za-z0-9_]+$/.test(profileHref) ? '@' + profileHref.slice(1) : null;

  let newPostsQueued = null;
  for (const btn of document.querySelectorAll('button, [role="button"]')) {
    const t = (btn.innerText || '').trim();
    const m = t.match(/^Show\s+(\d+)\s+posts?$/i);
    if (m) {
      newPostsQueued = Number(m[1]);
      break;
    }
  }

  const news = [];
  for (const el of document.querySelectorAll('aside, [aria-label]')) {
    const txt = (el.innerText || '').trim();
    if (!/Today[’']s News/i.test(txt) || txt.length > 2500) continue;
    const lines = txt.split('\n').map(s => s.trim()).filter(Boolean);
    const start = lines.findIndex(l => /^Today[’']s News$/i.test(l));
    if (start >= 0) {
      for (let i = start + 1; i < lines.length; i++) {
        const l = lines[i];
        if (/^(What[’']s happening|Who to follow|Trending now|Subscribe to Premium)$/i.test(l)) break;
        if (l === 'Show more' || l.includes('·')) continue;
        news.push(l);
      }
      break;
    }
  }

  const topArticles = [...document.querySelectorAll('article')].filter(a => !a.parentElement?.closest('article'));
  const seenUrls = new Set();
  const posts = [];

  for (const art of topArticles) {
    const qEl = art.querySelector('article');
    const inQuote = node => Boolean(qEl && qEl.contains(node));

    const cleanStatusLinks = [...art.querySelectorAll('a[href*="/status/"]')]
      .filter(a => !inQuote(a))
      .map(a => {
        const href = (a.getAttribute('href') || '').split('?')[0].split('#')[0];
        const m = href.match(STATUS_RE);
        if (!m) return null;
        return { el: a, href, user: m[1], id: m[2], text: (a.innerText || '').trim() };
      })
      .filter(Boolean);

    if (!cleanStatusLinks.length) continue;
    const outerLink = cleanStatusLinks.find(l => l.text && AGE_RE.test(l.text)) ||
      cleanStatusLinks.find(l => l.text) ||
      cleanStatusLinks[0];
    const url = 'https://x.com' + outerLink.href;
    if (seenUrls.has(url)) continue;

    let rawOuter = art.innerText || '';
    const qRawText = qEl ? (qEl.innerText || '') : '';
    if (qRawText) {
      rawOuter = rawOuter.replace(qRawText, '');
    }
    const rawLines = rawOuter.split('\n').map(s => s.trim()).filter(Boolean);

    if (rawLines.slice(0, 5).some(l => l === 'Ad' || l === 'Promoted')) continue;
    seenUrls.add(url);

    let handleIdx = rawLines.slice(0, 6).findIndex(
      l => HANDLE_RE.test(l) && l.slice(1).toLowerCase() === outerLink.user.toLowerCase()
    );
    if (handleIdx < 0) {
      handleIdx = rawLines.slice(0, 6).findIndex(l => HANDLE_RE.test(l));
    }
    const handle = handleIdx >= 0 ? rawLines[handleIdx] : ('@' + outerLink.user);
    const author = handleIdx >= 1 ? rawLines[handleIdx - 1] : outerLink.user;
    let reposted = null;
    if (handleIdx >= 2) {
      const pre = rawLines.slice(0, handleIdx - 1).find(l => /reposted/i.test(l));
      if (pre) reposted = pre;
    }

    let age = outerLink.text && AGE_RE.test(outerLink.text) ? outerLink.text : '';
    let contentStart = handleIdx >= 0 ? handleIdx + 1 : 0;
    if (handleIdx >= 0 && contentStart < rawLines.length && (AGE_RE.test(rawLines[contentStart]) || rawLines[contentStart] === age)) {
      if (!age) age = rawLines[contentStart];
      contentStart += 1;
    }

    let contentLines = rawLines.slice(contentStart);

    let replies = '0', reposts = '0', likes = '0', liked = false;
    for (const btn of art.querySelectorAll('button[aria-label]')) {
      if (inQuote(btn)) continue;
      const aria = btn.getAttribute('aria-label') || '';
      if (/Repl(?:y|ies)/i.test(aria)) replies = extractCount(aria, btn.innerText);
      else if (/repost/i.test(aria)) reposts = extractCount(aria, btn.innerText);
      else if (/Like/i.test(aria)) {
        likes = extractCount(aria, btn.innerText);
        liked = btn.getAttribute('aria-pressed') === 'true' || /\bUnlike\b|\bLiked\b/i.test(aria);
      }
    }

    let poppedCounts = 0;
    while (contentLines.length && COUNT_RE.test(contentLines[contentLines.length - 1]) && poppedCounts < 3) {
      contentLines.pop();
      poppedCounts += 1;
    }

    const media = [];
    while (contentLines.length && (DURATION_RE.test(contentLines[contentLines.length - 1]) || /^GIF$/i.test(contentLines[contentLines.length - 1]))) {
      media.unshift(contentLines.pop());
    }

    const outerImgs = [...art.querySelectorAll('img')].filter(img => !inQuote(img));
    const profileImgs = outerImgs.filter(img => (img.currentSrc || img.src || '').includes('/profile_images/'));
    const authorImg = profileImgs.find(img => (img.alt || '').trim().toLowerCase() === handle.toLowerCase()) ||
      profileImgs[0] ||
      null;
    const avatar = authorImg ? upgradeAvatar(authorImg.currentSrc || authorImg.src || '') : null;

    const images = [];
    const seenImgs = new Set();
    const addImage = (src, alt, kind) => {
      if (!src || !/^https?:\/\//.test(src) || seenImgs.has(src)) return;
      seenImgs.add(src);
      const item = { src, alt: alt || '' };
      if (kind) item.kind = kind;
      images.push(item);
    };

    for (const img of outerImgs) {
      const src = img.currentSrc || img.src || '';
      if (/^https?:\/\/pbs\.twimg\.com\/media\//.test(src)) {
        addImage(src, img.alt || '', 'photo');
      } else if (/^https?:\/\/pbs\.twimg\.com\/(?:amplify_video_thumb|ext_tw_video_thumb)\//.test(src)) {
        addImage(src, img.alt || 'Video thumbnail', 'video');
      }
    }
    for (const vid of art.querySelectorAll('video')) {
      if (inQuote(vid)) continue;
      if (vid.poster) addImage(vid.poster, 'Video thumbnail', 'video');
    }

    const cardImgEl = outerImgs.find(img => /^https?:\/\/pbs\.twimg\.com\/card_img\//.test(img.currentSrc || img.src || ''));
    const tcoAnchors = [...art.querySelectorAll('a[href^="https://t.co/"]')].filter(a => !inQuote(a));
    const fromAnchor = tcoAnchors.find(a => /^From\s+/i.test((a.innerText || '').trim()));
    let card = null;
    if (fromAnchor || cardImgEl) {
      const cardUrl = fromAnchor ? fromAnchor.getAttribute('href') : (tcoAnchors[0] ? tcoAnchors[0].getAttribute('href') : null);
      const domainText = fromAnchor ? (fromAnchor.innerText || '').trim() : '';
      const domain = domainText.replace(/^From\s+/i, '').trim() || null;
      let cardTitle = null;
      if (cardUrl) {
        const titleAnchor = tcoAnchors.find(a => a.getAttribute('href') === cardUrl && a !== fromAnchor && (a.innerText || '').trim());
        if (titleAnchor) cardTitle = (titleAnchor.innerText || '').trim();
      }
      const cardImage = cardImgEl ? (cardImgEl.currentSrc || cardImgEl.src || null) : null;
      if (cardUrl && (cardTitle || domain || cardImage)) {
        card = { url: cardUrl, title: cardTitle, domain, image: cardImage };
        contentLines = contentLines.filter(ln => {
          if (domainText && ln === domainText) return false;
          if (cardTitle && ln === cardTitle) return false;
          return true;
        });
      }
    }

    let quoted = null;
    if (qEl) {
      const qLines = qRawText.split('\n').map(s => s.trim()).filter(Boolean);
      const qHandleIdx = qLines.slice(0, 4).findIndex(l => HANDLE_RE.test(l));
      const qAuthor = qHandleIdx >= 1 ? qLines[qHandleIdx - 1] : (qLines[0] || '');
      const qHandle = qHandleIdx >= 0 ? qLines[qHandleIdx] : '';
      let qAge = '';
      let qBodyStart = qHandleIdx >= 0 ? qHandleIdx + 1 : 1;
      if (qBodyStart < qLines.length && AGE_RE.test(qLines[qBodyStart])) {
        qAge = qLines[qBodyStart];
        qBodyStart += 1;
      }
      const qImgsAll = [...qEl.querySelectorAll('img')];
      const qProfileImgs = qImgsAll.filter(i => (i.currentSrc || i.src || '').includes('/profile_images/'));
      const qAvatarImg = qProfileImgs.find(i => qHandle && (i.alt || '').trim().toLowerCase() === qHandle.toLowerCase()) ||
        qProfileImgs[0] || null;
      const qAvatar = qAvatarImg ? upgradeAvatar(qAvatarImg.currentSrc || qAvatarImg.src || '') : null;

      const qImages = [];
      const qSeen = new Set();
      for (const img of qImgsAll) {
        const src = img.currentSrc || img.src || '';
        if (qSeen.has(src)) continue;
        if (/^https?:\/\/pbs\.twimg\.com\/media\//.test(src)) {
          qSeen.add(src);
          qImages.push({ src, alt: img.alt || '', kind: 'photo' });
        } else if (/^https?:\/\/pbs\.twimg\.com\/(?:amplify_video_thumb|ext_tw_video_thumb)\//.test(src)) {
          qSeen.add(src);
          qImages.push({ src, alt: img.alt || 'Video thumbnail', kind: 'video' });
        }
      }
      for (const vid of qEl.querySelectorAll('video')) {
        if (vid.poster && !qSeen.has(vid.poster)) {
          qSeen.add(vid.poster);
          qImages.push({ src: vid.poster, alt: 'Video thumbnail', kind: 'video' });
        }
      }

      const wrappedQLink = qEl.closest('a[href*="/status/"]');
      const wrappedHref = wrappedQLink ? (wrappedQLink.getAttribute('href') || '').split('?')[0].split('#')[0] : '';
      const wrappedMatch = wrappedHref && wrappedHref.match(STATUS_RE) && wrappedHref !== outerLink.href ? { href: wrappedHref, id: wrappedHref.match(STATUS_RE)[2] } : null;
      const siblingQLink = wrappedMatch || cleanStatusLinks.find(l => l.href !== outerLink.href) || null;
      const qUrl = siblingQLink ? ('https://x.com' + siblingQLink.href) : null;
      const qCreatedAt = siblingQLink ? snowflakeToIso(siblingQLink.id) : null;

      quoted = {
        author: qAuthor,
        handle: qHandle,
        age: qAge,
        text: qLines.slice(qBodyStart).join('\n').trim(),
        avatar: qAvatar,
        images: qImages.slice(0, 4),
        url: qUrl,
        createdAt: qCreatedAt,
      };
    }

    posts.push({
      author,
      handle,
      age: age || null,
      createdAt: snowflakeToIso(outerLink.id),
      url,
      feed: activeFeed,
      avatar,
      images: images.slice(0, 4),
      media,
      card,
      quoted,
      reposted,
      liked,
      stats: { replies, reposts, likes },
      text: contentLines.join('\n').trim(),
    });
  }

  return {
    account,
    feed: activeFeed,
    tabs: tabs.map(t => ({ text: (t.innerText || '').trim(), selected: t.getAttribute('aria-selected') === 'true' })),
    newPostsQueued,
    news,
    url: location.href,
    title: document.title,
    count: posts.length,
    posts,
  };
})()`;

/** Ardia script: (optionally) reload / drain "Show N posts", then extract one or both feeds. */
export function buildFetchScript(
  tabId: string,
  opts: { reloadPage: boolean; fetchBothFeeds: boolean; waitForArticles: boolean }
): string {
  return `
const p = await attachTab(${JSON.stringify(tabId)});
const waitArticles = async (ms = 12000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const cnt = await p.evaluate(() => document.querySelectorAll('article').length);
    if (cnt > 0) return cnt;
    await sleep(350);
  }
  return 0;
};
const hasShowQueued = () => p.evaluate(() => {
  if (window.scrollY >= 400) return false;
  return [...document.querySelectorAll('button, [role="button"]')]
    .some(b => /^Show\\s+\\d+\\s+posts?$/i.test((b.innerText || '').trim()));
});
const clickShowQueued = () => p.evaluate(() => {
  if (window.scrollY >= 400) return false;
  const btn = [...document.querySelectorAll('button, [role="button"]')]
    .find(b => /^Show\\s+\\d+\\s+posts?$/i.test((b.innerText || '').trim()));
  if (!btn) return false;
  btn.click();
  return true;
});
const switchTab = (nameRe) => p.evaluate((src) => {
  const re = new RegExp(src, 'i');
  const tabs = [...document.querySelectorAll('[role="tablist"] [role="tab"]')];
  const target = tabs.find(t => re.test((t.innerText || '').trim()));
  if (!target) return { found: false, clicked: false };
  if (target.getAttribute('aria-selected') === 'true') return { found: true, clicked: false };
  target.click();
  return { found: true, clicked: true };
}, nameRe);
const firstArticleHref = () => p.evaluate(() => {
  const a = document.querySelector('article a[href*="/status/"]');
  return a ? a.getAttribute('href') : null;
});
const waitFeedChange = async (prevHref, ms = 3500) => {
  await sleep(1400);
  const deadline = Date.now() + Math.max(0, ms - 1400);
  while (Date.now() < deadline) {
    const cur = await firstArticleHref();
    if (cur && cur !== prevHref) break;
    await sleep(250);
  }
};

if (${opts.waitForArticles ? "true" : "false"}) {
  await waitArticles(12000);
}

if (${opts.reloadPage ? "true" : "false"}) {
  await p.reload();
  await waitArticles(12000);
} else {
  const clickedQueued = await clickShowQueued();
  if (clickedQueued) {
    await sleep(800);
    // X hoists queued tweets inside requestAnimationFrame, which is paused in
    // background tabs. If the "Show N posts" pill is still there, reload.
    if (await hasShowQueued()) {
      await p.reload();
      await waitArticles(12000);
    }
  }
}

const extract = () => p.evaluate(() => (${X_EXTRACT_JS}));
const first = await extract();
let posts = [...(first.posts || [])];
let news = first.news || [];
let account = first.account || null;
let newPostsQueued = first.newPostsQueued ?? null;
const initialFeed = first.feed || 'for_you';

if (${opts.fetchBothFeeds ? "true" : "false"}) {
  const otherFeed = initialFeed === 'following' ? 'for_you' : 'following';
  const otherPattern = otherFeed === 'following' ? '^following$' : '^for\\\\s+you$';
  const prevHref = await firstArticleHref();
  const sw = await switchTab(otherPattern);
  if (sw.clicked) {
    await waitFeedChange(prevHref, 3500);
    const second = await extract();
    posts = [...posts, ...(second.posts || [])];
    if (!news.length && second.news?.length) news = second.news;
    if (!account && second.account) account = second.account;
  }
  const back = await switchTab('^for\\\\s+you$');
  if (back.clicked) {
    await sleep(400);
  }
}

return {
  account,
  newPostsQueued,
  news,
  url: await p.url(),
  title: await p.title(),
  posts,
};
`;
}

/** Ardia script: switch to `wanted` feed if needed, scroll to the bottom, extract again. */
export function buildScrollScript(tabId: string, reused: boolean, wanted: string): string {
  return `
const p = await attachTab(${JSON.stringify(tabId)});
if (${reused ? "false" : "true"}) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const cnt = await p.evaluate(() => document.querySelectorAll('article').length);
    if (cnt > 0) break;
    await sleep(350);
  }
}
const wanted = ${JSON.stringify(wanted)};
if (wanted === 'for_you' || wanted === 'following') {
  const pattern = wanted === 'following' ? '^following$' : '^for\\\\s+you$';
  const prevHref = await p.evaluate(() => {
    const a = document.querySelector('article a[href*="/status/"]');
    return a ? a.getAttribute('href') : null;
  });
  const clicked = await p.evaluate((src) => {
    const re = new RegExp(src, 'i');
    const target = [...document.querySelectorAll('[role="tablist"] [role="tab"]')]
      .find(t => re.test((t.innerText || '').trim()));
    if (!target || target.getAttribute('aria-selected') === 'true') return false;
    target.click();
    return true;
  }, pattern);
  if (clicked) {
    await sleep(1400);
    const waitEnd = Date.now() + 2000;
    while (Date.now() < waitEnd) {
      const cur = await p.evaluate(() => {
        const a = document.querySelector('article a[href*="/status/"]');
        return a ? a.getAttribute('href') : null;
      });
      if (cur && cur !== prevHref) break;
      await sleep(250);
    }
  }
}
const getUrls = () => p.evaluate(() => {
  return [...document.querySelectorAll('article')]
    .filter(a => !a.parentElement?.closest('article'))
    .map(a => {
      const lk = a.querySelector('a[href*="/status/"]');
      return lk ? (lk.getAttribute('href') || '').split('?')[0] : '';
    })
    .filter(Boolean);
});
const beforeUrls = new Set(await getUrls());
const before = await p.evaluate(() => ({
  beforeY: window.scrollY,
  scrollHeight: document.documentElement.scrollHeight,
  articles: document.querySelectorAll('article').length,
}));
const kickScroll = () => p.evaluate(() => {
  const arts = [...document.querySelectorAll('article')].filter(a => !a.parentElement?.closest('article'));
  const last = arts[arts.length - 1];
  if (last) last.scrollIntoView({ behavior: 'instant', block: 'end' });
  else window.scrollBy(0, 1800);
  window.dispatchEvent(new Event('scroll'));
});
await kickScroll();
let gained = false;
for (let i = 0; i < 6; i++) {
  await sleep(450);
  const curUrls = await getUrls();
  if (curUrls.some(u => !beforeUrls.has(u))) {
    gained = true;
    break;
  }
  if (i === 2) {
    await p.evaluate(() => window.scrollBy(0, 900));
    await kickScroll();
  }
}
const after = await p.evaluate(() => ({
  afterY: window.scrollY,
  scrollHeight: document.documentElement.scrollHeight,
  articles: document.querySelectorAll('article').length,
}));
const data = await p.evaluate(() => (${X_EXTRACT_JS}));
return { ...data, scrollInfo: { ...before, ...after, gained } };
`;
}

/**
 * Ardia script: like/unlike via X's own Relay environment (persisted GraphQL
 * mutation), discovering the operation ids from the loaded JS bundles.
 */
export function buildLikeScript(
  tabId: string,
  tweetId: string,
  desired: boolean | null,
  forceRefreshOps: boolean
): string {
  return `
const p = await attachTab(${JSON.stringify(tabId)});
return await p.evaluate(async (tid, desiredVal, forceOps) => {
  const findEnv = () => {
    const cached = window.__yafeedXRelayEnv;
    if (cached && typeof cached.getNetwork === 'function' && typeof cached.getStore === 'function') {
      return cached;
    }
    const roots = [
      ...[...document.querySelectorAll('article')].filter((a) => !a.parentElement?.closest('article')).slice(0, 2),
      document.querySelector('#react-root'),
      document.querySelector('#root'),
      document.querySelector('main'),
      document.querySelector('body > div'),
    ].filter(Boolean);
    for (const root of roots) {
      const fk = Object.keys(root).find((k) => k.startsWith('__reactFiber'));
      let f = fk ? root[fk] : null;
      while (f) {
        const v = f.memoizedProps && f.memoizedProps.value;
        if (v && typeof v === 'object') {
          if (v.environment && typeof v.environment.getNetwork === 'function' && typeof v.environment.getStore === 'function') {
            window.__yafeedXRelayEnv = v.environment;
            return v.environment;
          }
          if (typeof v.getNetwork === 'function' && typeof v.getStore === 'function') {
            window.__yafeedXRelayEnv = v;
            return v;
          }
        }
        f = f.return;
      }
    }
    return null;
  };

  const discoverOps = async (refresh) => {
    if (!refresh && window.__yafeedXLikeOps && window.__yafeedXLikeOps.likeId && window.__yafeedXLikeOps.unlikeId) {
      return window.__yafeedXLikeOps;
    }
    const fallback = {
      likeId: 'gWHQmsY1Atd_XuOoMR2v5A',
      likeName: 'FavoriteTweet',
      unlikeId: 'jd_5MSDRzKH4MJ3c4BmrqQ',
      unlikeName: 'likeButtonControlUnfavoriteMutation',
    };
    const found = { likeId: null, likeName: null, unlikeId: null, unlikeName: null };
    const likeRe = /params:\\{id:[\\x60'"]([^\\x60'"]+)[\\x60'"][^\\}]{0,80}?name:[\\x60'"]FavoriteTweet[\\x60'"]/;
    const unlikeRe = /params:\\{id:[\\x60'"]([^\\x60'"]+)[\\x60'"][^\\}]{0,80}?name:[\\x60'"](likeButtonControlUnfavoriteMutation|UnfavoriteTweet)[\\x60'"]/;
    const scripts = [...new Set(
      performance.getEntriesByType('resource')
        .map((r) => r.name)
        .filter((u) => u.includes('abs.twimg.com/x-web/') && u.endsWith('.js'))
    )];
    for (const url of scripts) {
      if (found.likeId && found.unlikeId) break;
      try {
        const text = await fetch(url).then((r) => r.text());
        if (!found.likeId && text.includes('FavoriteTweet')) {
          const lm = text.match(likeRe);
          if (lm) {
            found.likeId = lm[1];
            found.likeName = 'FavoriteTweet';
          }
        }
        if (!found.unlikeId && (text.includes('likeButtonControlUnfavoriteMutation') || text.includes('UnfavoriteTweet'))) {
          const um = text.match(unlikeRe);
          if (um) {
            found.unlikeId = um[1];
            found.unlikeName = um[2];
          }
        }
      } catch {}
    }
    const ops = {
      likeId: found.likeId || fallback.likeId,
      likeName: found.likeName || fallback.likeName,
      unlikeId: found.unlikeId || fallback.unlikeId,
      unlikeName: found.unlikeName || fallback.unlikeName,
    };
    window.__yafeedXLikeOps = ops;
    return ops;
  };

  const env = findEnv();
  if (!env) {
    return { ok: false, retryable: true, resetTab: true, error: 'X Relay environment not ready' };
  }

  const ops = await discoverOps(Boolean(forceOps));
  const recId = btoa('Tweet:' + tid);
  const src = env.getStore().getSource();
  const rec = src.get(recId);
  const perspRef = rec && rec.perspective && rec.perspective.__ref;
  const prevFav = perspRef && src.get(perspRef) ? Boolean(src.get(perspRef).favorited) : null;
  const wantLiked = typeof desiredVal === 'boolean' ? desiredVal : (prevFav !== null ? !prevFav : true);

  const params = wantLiked
    ? { id: ops.likeId, metadata: {}, name: ops.likeName, operationKind: 'mutation', text: null }
    : { id: ops.unlikeId, metadata: {}, name: ops.unlikeName, operationKind: 'mutation', text: null };

  const execResult = await new Promise((resolve) => {
    let settled = false;
    let sub = null;
    let lastResp = null;
    const finish = (obj) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (sub && typeof sub.unsubscribe === 'function') sub.unsubscribe(); } catch {}
      resolve(obj);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'X GraphQL mutation timed out' }), 15000);
    try {
      const obs = env.getNetwork().execute(params, { tweetId: tid, engagementRequest: null }, {});
      if (obs && typeof obs.subscribe === 'function') {
        sub = obs.subscribe({
          next(resp) { lastResp = resp; },
          error(err) { finish({ ok: false, error: (err && err.message) ? err.message : String(err) }); },
          complete() { finish({ ok: true, resp: lastResp }); },
        });
      } else if (obs && typeof obs.toPromise === 'function') {
        Promise.resolve(obs.toPromise())
          .then((resp) => finish({ ok: true, resp }))
          .catch((err) => finish({ ok: false, error: (err && err.message) ? err.message : String(err) }));
      } else if (obs && typeof obs.then === 'function') {
        Promise.resolve(obs)
          .then((resp) => finish({ ok: true, resp }))
          .catch((err) => finish({ ok: false, error: (err && err.message) ? err.message : String(err) }));
      } else {
        finish({ ok: false, error: 'Unexpected Relay network return value' });
      }
    } catch (err) {
      finish({ ok: false, error: (err && err.message) ? err.message : String(err) });
    }
  });

  if (!execResult.ok) {
    const errMsg = execResult.error || 'X GraphQL mutation failed';
    return {
      ok: false,
      retryable: /query|persisted|404|not found/i.test(errMsg),
      resetOps: /query|persisted|404/i.test(errMsg),
      error: errMsg,
    };
  }

  const resp = execResult.resp || {};
  const errors = Array.isArray(resp.errors) ? resp.errors : [];
  const doneVal = wantLiked
    ? (resp.data && resp.data.favorite_tweet)
    : (resp.data && resp.data.unfavorite_tweet);

  let confirmed = Boolean(doneVal);
  let idempotent = false;
  if (!confirmed && errors.length > 0) {
    const msgAll = errors.map((e) => (e && e.message) ? String(e.message) : '').join(' | ');
    const codes = errors.map((e) => Number(e && (e.code !== undefined ? e.code : (e.extensions && e.extensions.code))));
    if (wantLiked && (codes.includes(139) || /already favorited/i.test(msgAll))) {
      confirmed = true;
      idempotent = true;
    } else if (!wantLiked && (codes.includes(144) || /not favorited|has not favorited|haven't liked|have not liked/i.test(msgAll))) {
      confirmed = true;
      idempotent = true;
    }
  }

  if (!confirmed) {
    const errMsg = (errors[0] && errors[0].message) || resp.message || 'X GraphQL mutation failed';
    return {
      ok: false,
      retryable: /query|persisted|404/i.test(errMsg),
      resetOps: /query|persisted|404/i.test(errMsg),
      error: errMsg,
      rawErrors: errors.slice(0, 2),
    };
  }

  const toggled = idempotent ? false : (prevFav !== null ? prevFav !== wantLiked : true);
  try {
    env.commitUpdate((store) => {
      const r = store.get(recId);
      if (!r) return;
      const pRec = r.getLinkedRecord('perspective');
      if (pRec) pRec.setValue(wantLiked, 'favorited');
      const cRec = r.getLinkedRecord('counts');
      if (cRec && toggled && prevFav !== null && prevFav !== wantLiked) {
        const cur = Number(cRec.getValue('favorite_count'));
        if (Number.isFinite(cur)) {
          cRec.setValue(Math.max(0, cur + (wantLiked ? 1 : -1)), 'favorite_count');
        }
      }
    });
  } catch {}

  const freshRec = env.getStore().getSource().get(recId);
  const countsRef = freshRec && freshRec.counts && freshRec.counts.__ref;
  const freshCounts = countsRef ? env.getStore().getSource().get(countsRef) : null;
  const favoriteCount = (freshCounts && typeof freshCounts.favorite_count === 'number')
    ? freshCounts.favorite_count
    : null;

  return { ok: true, liked: wantLiked, favoriteCount, toggled };
}, ${JSON.stringify(tweetId)}, ${JSON.stringify(desired)}, ${forceRefreshOps ? "true" : "false"});
`;
}

/** Ardia script for one-shot CLI fetches: open a background tab, extract, optionally switch to Following. */
export function buildOneShotScript(fetchFollowing: boolean): string {
  return `
const p = await openTab(${JSON.stringify(X_HOME_URL)}, { background: true, instantMotion: true });
const deadline = Date.now() + 12000;
while (Date.now() < deadline) {
  const cnt = await p.evaluate(() => document.querySelectorAll('article').length);
  if (cnt > 0) break;
  await sleep(400);
}
const extract = () => p.evaluate(() => (${X_EXTRACT_JS}));
const first = await extract();
let allPosts = [...(first.posts || [])];
let news = first.news || [];
let account = first.account || null;
let newPostsQueued = first.newPostsQueued ?? null;
if (${fetchFollowing ? "true" : "false"}) {
  const clicked = await p.evaluate(() => {
    const tabs = [...document.querySelectorAll('[role="tablist"] [role="tab"]')];
    const target = tabs.find(t => /^following$/i.test((t.innerText || '').trim()));
    if (!target || target.getAttribute('aria-selected') === 'true') return false;
    target.click();
    return true;
  });
  if (clicked) {
    const firstUrl = allPosts[0]?.url || null;
    const waitEnd = Date.now() + 3500;
    await sleep(1400);
    while (Date.now() < waitEnd) {
      const cur = await p.evaluate(() => {
        const a = document.querySelector('article a[href*="/status/"]');
        return a ? a.getAttribute('href') : null;
      });
      if (cur && ('https://x.com' + cur.split('?')[0]) !== firstUrl) break;
      await sleep(300);
    }
    const second = await extract();
    allPosts = [...allPosts, ...(second.posts || [])];
    if (!news.length && second.news?.length) news = second.news;
    if (!account && second.account) account = second.account;
  }
}
return {
  account,
  newPostsQueued,
  news,
  url: await p.url(),
  title: await p.title(),
  posts: allPosts,
};
`;
}
