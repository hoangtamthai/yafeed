// In-page scripts for x.com.
//
// Everything in this file is JavaScript *source text* that runs inside the
// browser tab (via Ardia `script -e` / `p.evaluate`), not in Bun. Keep it
// self-contained: it cannot import anything from the server.
//
// Architecture:
//   - Primary extraction reads directly from X's in-page Relay store
//     (`client:root.home_timeline` + `client:root.home_latest_timeline`),
//     capturing 50–80+ posts across both feeds in ~3–5ms without DOM
//     virtualization limits or tab switching.
//   - Fresh pulls (`reloadPage` / stale refresh / missing feed) and older-post
//     pagination (`fetchOlder`) execute X's own persisted GraphQL operations
//     (`HomeTimeline` / `HomeLatestTimelineQuery`) through Relay's network layer
//     (`env.getNetwork().execute`) — avoiding hard `p.reload()` and DOM scroll waits.
//   - `X_EXTRACT_JS` (DOM walker) remains as an automatic fallback if Relay
//     internals are unavailable.

import { X_HOME_URL } from "./urls.ts";

/**
 * Fallback DOM extractor: walks mounted `<article>` nodes and returns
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

/**
 * Shared in-page Relay + GraphQL helpers.
 * Installs/reuses a helper factory inside `p.evaluate(...)` to read X's Relay
 * store, parse tweets (store records or raw GraphQL JSON), discover persisted
 * query IDs, and execute `HomeTimeline` / `HomeLatestTimelineQuery`.
 */
const X_RELAY_CORE_JS = String.raw`(() => {
  const SNOWFLAKE_EPOCH = 1288834974657n;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const FALLBACK_OPS = {
    homeId: 'yr12BPCIH3twWcRZsAomPw',
    homeName: 'HomeTimeline',
    latestId: '6-1IQ65DBFmxfj9YxMFTtA',
    latestName: 'HomeLatestTimelineQuery',
    likeId: 'gWHQmsY1Atd_XuOoMR2v5A',
    likeName: 'FavoriteTweet',
    unlikeId: 'jd_5MSDRzKH4MJ3c4BmrqQ',
    unlikeName: 'likeButtonControlUnfavoriteMutation',
  };

  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

  function isLoginUrl(href) {
    const u = String(href || '').toLowerCase();
    return u.includes('/i/flow/login') || u.includes('/account/access') || /^https?:\/\/(?:x|twitter)\.com\/login(?:[/?#]|$)/.test(u);
  }

  function snowflakeToIso(idStr) {
    try {
      const ms = Number((BigInt(idStr) >> 22n) + SNOWFLAKE_EPOCH);
      return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
    } catch {
      return null;
    }
  }

  function formatCompact(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    if (v < 1000) return String(Math.round(v));
    if (v < 1_000_000) return (v / 1000).toFixed(v >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return (v / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  }

  function formatAge(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return null;
    const diffSec = Math.max(1, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return diffSec + 's';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + 'h';
    const d = new Date(ms);
    const now = new Date();
    const label = MONTHS[d.getMonth()] + ' ' + d.getDate();
    return d.getFullYear() === now.getFullYear() ? label : label + ', ' + d.getFullYear();
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(Number(ms) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? (h + ':' + pad(m) + ':' + pad(s)) : (pad(m) + ':' + pad(s));
  }

  function decodeHtml(s) {
    return String(s || '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  }

  function upgradeAvatar(src) {
    if (!src) return null;
    return String(src).replace(/_normal\.(jpg|jpeg|png|webp)(\?|$)/i, '_x96.$1$2');
  }

  function getState() {
    if (!window.__yafeedXState || typeof window.__yafeedXState !== 'object') {
      window.__yafeedXState = {
        lastLiveFetchMs: { for_you: 0, following: 0 },
        livePosts: { for_you: [], following: [] },
        bottomCursors: { for_you: null, following: null },
        topCursors: { for_you: null, following: null },
        rateLimitUntilMs: 0,
      };
    }
    return window.__yafeedXState;
  }

  function findEnv() {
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
  }

  function getTimelineEntryCount(env) {
    try {
      const src = env.getStore().getSource();
      const root = src.get('client:root');
      if (!root) return 0;
      let total = 0;
      for (const tlKey of ['home_timeline', 'home_latest_timeline']) {
        const tlRef = root[tlKey] && root[tlKey].__ref;
        const tl = tlRef ? src.get(tlRef) : null;
        if (!tl) continue;
        const uk = Object.keys(tl).find((k) => k.startsWith('__home_timeline_urt_urt'));
        const u = uk && tl[uk] && tl[uk].__ref ? src.get(tl[uk].__ref) : null;
        if (u && u.entries && Array.isArray(u.entries.__refs)) {
          total += u.entries.__refs.length;
        }
      }
      return total;
    } catch {
      return 0;
    }
  }

  function tryClickRetryButton() {
    const bodyText = (document.body && document.body.innerText) || '';
    if (!/something went wrong|try reloading|failed to load/i.test(bodyText)) return false;
    const btn = [...document.querySelectorAll('button, [role="button"]')]
      .find((b) => /^retry$/i.test((b.innerText || '').trim()));
    if (!btn) return false;
    btn.click();
    return true;
  }

  async function waitUntilReady(maxMs) {
    const deadline = Date.now() + Math.max(0, maxMs);
    let retriedOnce = false;
    while (true) {
      if (isLoginUrl(location.href)) return { ready: false, loginRequired: true };
      const env = findEnv();
      const storeEntries = env ? getTimelineEntryCount(env) : 0;
      const articles = document.querySelectorAll('article').length;
      if (storeEntries > 0 || articles > 0) return { ready: true, env, storeEntries, articles };
      if (!retriedOnce && tryClickRetryButton()) {
        retriedOnce = true;
      }
      if (Date.now() >= deadline) {
        return { ready: false, env, storeEntries, articles };
      }
      await pause(200);
    }
  }

  async function discoverOps(forceRefresh) {
    const cached = window.__yafeedXOps;
    if (!forceRefresh && cached && cached.homeId && cached.latestId && cached.likeId && cached.unlikeId) {
      return cached;
    }
    const found = {};
    const scripts = [...new Set(
      performance.getEntriesByType('resource')
        .map((r) => r.name)
        .filter((u) => u.includes('abs.twimg.com/x-web/') && u.endsWith('.js'))
    )];
    const opReSource = 'params:\\{id:[\\x60\'"]([^\\x60\'"]+)[\\x60\'"],metadata:\\{[^}]*\\},name:[\\x60\'"](HomeTimeline|HomeLatestTimelineQuery|FavoriteTweet|likeButtonControlUnfavoriteMutation|UnfavoriteTweet)[\\x60\'"]';
    await Promise.all(scripts.map(async (url) => {
      try {
        const text = await fetch(url).then((r) => r.text());
        if (!/(?:HomeTimeline|HomeLatestTimelineQuery|FavoriteTweet|UnfavoriteTweet)/.test(text)) return;
        const re = new RegExp(opReSource, 'g');
        let m;
        while ((m = re.exec(text)) !== null) {
          found[m[2]] = m[1];
        }
      } catch {}
    }));
    const unlikeName = found.likeButtonControlUnfavoriteMutation
      ? 'likeButtonControlUnfavoriteMutation'
      : (found.UnfavoriteTweet ? 'UnfavoriteTweet' : FALLBACK_OPS.unlikeName);
    const ops = {
      homeId: found.HomeTimeline || FALLBACK_OPS.homeId,
      homeName: 'HomeTimeline',
      latestId: found.HomeLatestTimelineQuery || FALLBACK_OPS.latestId,
      latestName: 'HomeLatestTimelineQuery',
      likeId: found.FavoriteTweet || FALLBACK_OPS.likeId,
      likeName: 'FavoriteTweet',
      unlikeId: found.likeButtonControlUnfavoriteMutation || found.UnfavoriteTweet || FALLBACK_OPS.unlikeId,
      unlikeName,
    };
    window.__yafeedXOps = ops;
    return ops;
  }

  function deref(v, src) {
    return (v && typeof v === 'object' && v.__ref && src) ? src.get(v.__ref) : v;
  }

  function derefList(v, src) {
    if (!v) return [];
    if (Array.isArray(v)) return v.map((item) => deref(item, src)).filter(Boolean);
    if (v.__refs && src) return v.__refs.map((r) => src.get(r)).filter(Boolean);
    return [];
  }

  function unwrapTweet(raw, src) {
    let t = deref(raw, src);
    if (!t || typeof t !== 'object') return null;
    if (t.__typename === 'TweetWithVisibilityResults' && t.tweet) {
      t = deref(t.tweet, src);
    }
    if (!t || (t.__typename && t.__typename !== 'Tweet')) return null;
    return t;
  }

  function parseUnifiedCard(rawJson) {
    if (!rawJson || typeof rawJson !== 'string') return null;
    try {
      const uc = JSON.parse(rawJson);
      const dests = uc && uc.destination_objects ? Object.values(uc.destination_objects) : [];
      const firstDest = dests.find((d) => d && d.data && d.data.url_data && d.data.url_data.url);
      const url = firstDest ? firstDest.data.url_data.url : null;
      const comps = uc && uc.component_objects ? Object.values(uc.component_objects) : [];
      const details = comps.find((c) => c && c.type === 'details' && c.data);
      const title = (details && details.data && details.data.title && details.data.title.content) || null;
      const mediaObjs = uc && uc.media_entities ? Object.values(uc.media_entities) : [];
      const firstMedia = mediaObjs.find((m) => m && (m.media_url_https || m.media_url));
      const image = firstMedia ? (firstMedia.media_url_https || firstMedia.media_url) : null;
      let domain = null;
      if (url) {
        try { domain = new URL(url).hostname.replace(/^www\./, ''); } catch {}
      }
      if (url && (title || domain || image)) {
        return { url, title, domain, image };
      }
    } catch {}
    return null;
  }

  function parseTweet(rawTweet, feed, src, allowQuote) {
    const outer = unwrapTweet(rawTweet, src);
    if (!outer) return null;

    let reposted = null;
    const outerLegacy = deref(outer.legacy, src);
    const rtResult = deref(outerLegacy && outerLegacy.retweeted_status_results, src) ||
      deref(outerLegacy && outerLegacy.retweeted_status_result, src) ||
      deref(outer.retweeted_status_results, src) ||
      deref(outer.retweeted_status_result, src);
    const rtInner = unwrapTweet(rtResult && (rtResult.result || rtResult), src);
    let tw = outer;
    if (rtInner) {
      const outerCore = deref(outer.core, src);
      const outerUserRes = deref(outerCore && outerCore.user_results, src);
      const outerUser = deref(outerUserRes && outerUserRes.result, src);
      const outerUserCore = deref(outerUser && outerUser.core, src);
      const outerUserLegacy = deref(outerUser && outerUser.legacy, src);
      const reposterName = (outerUserCore && outerUserCore.name) ||
        (outerUserLegacy && outerUserLegacy.name) ||
        (outerUserCore && outerUserCore.screen_name) ||
        (outerUserLegacy && outerUserLegacy.screen_name) || '';
      reposted = reposterName ? (reposterName + ' reposted') : 'Reposted';
      tw = rtInner;
    }

    const restId = String(tw.rest_id || '');
    if (!restId) return null;
    const twCore = deref(tw.core, src);
    const userRes = deref(twCore && twCore.user_results, src);
    const user = deref(userRes && userRes.result, src);
    const userCore = deref(user && user.core, src);
    const userLegacy = deref(user && user.legacy, src);
    const screenName = String((userCore && userCore.screen_name) || (userLegacy && userLegacy.screen_name) || '').trim();
    if (!screenName) return null;
    const author = String((userCore && userCore.name) || (userLegacy && userLegacy.name) || screenName).trim();
    const handle = '@' + screenName;
    const userAvatar = deref(user && user.avatar, src);
    const avatar = upgradeAvatar((userAvatar && userAvatar.image_url) || (userLegacy && userLegacy.profile_image_url_https) || null);
    const url = 'https://x.com/' + screenName + '/status/' + restId;

    const details = deref(tw.details, src);
    const legacy = deref(tw.legacy, src);
    const snowIso = snowflakeToIso(restId);
    const createdMs = Number(details && details.created_at_ms) ||
      (legacy && legacy.created_at ? Date.parse(legacy.created_at) : 0) ||
      (snowIso ? Date.parse(snowIso) : 0);
    const createdAt = createdMs > 0 && Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : snowIso;
    const age = formatAge(createdMs);

    // Media (photos, videos, GIFs)
    const mediaList = derefList(tw.media_entities2, src);
    const fallbackMedia = mediaList.length ? mediaList : derefList(deref(legacy && legacy.entities, src)?.media, src);
    const images = [];
    const media = [];
    const seenImgs = new Set();
    const mediaTcoUrls = new Set();
    for (const m of fallbackMedia) {
      if (m.url) mediaTcoUrls.add(m.url);
      const imgSrc = m.media_url_https || m.media_url || '';
      if (m.type === 'photo') {
        if (imgSrc && !seenImgs.has(imgSrc)) {
          seenImgs.add(imgSrc);
          images.push({ src: imgSrc, alt: m.ext_alt_text || '', kind: 'photo' });
        }
      } else if (m.type === 'video') {
        if (imgSrc && !seenImgs.has(imgSrc)) {
          seenImgs.add(imgSrc);
          images.push({ src: imgSrc, alt: m.ext_alt_text || 'Video thumbnail', kind: 'video' });
        }
        const vi = deref(m.video_info, src);
        if (vi && typeof vi.duration_millis === 'number' && vi.duration_millis > 0) {
          media.push(formatDuration(vi.duration_millis));
        }
      } else if (m.type === 'animated_gif') {
        if (imgSrc && !seenImgs.has(imgSrc)) {
          seenImgs.add(imgSrc);
          images.push({ src: imgSrc, alt: m.ext_alt_text || 'GIF', kind: 'video' });
        }
        media.push('GIF');
      }
    }

    // URL entities
    const noteData = deref(tw.note_tweet, src);
    const noteResWrap = deref(noteData && noteData.note_tweet_results, src);
    const noteRes = deref(noteResWrap && noteResWrap.result, src);
    const noteEntitySet = deref(noteRes && noteRes.entity_set, src);
    const noteUrls = derefList(noteEntitySet && noteEntitySet.urls, src);
    const tweetUrls = derefList(tw.url_entities, src);
    const legEntitySet = deref(legacy && legacy.entities, src);
    const legUrls = derefList(legEntitySet && legEntitySet.urls, src);
    const urlByTco = new Map();
    for (const u of [...legUrls, ...tweetUrls, ...noteUrls]) {
      if (u && u.url) urlByTco.set(u.url, u);
    }

    // Link Card
    let card = null;
    const urlsToStrip = new Set();
    const cardRec = deref(tw.card, src);
    const cardLeg = deref(cardRec && cardRec.legacy, src);
    if (cardLeg) {
      const bvs = derefList(cardLeg.binding_values, src);
      const bmap = {};
      for (const b of bvs) {
        const val = deref(b && b.value, src);
        if (!val) continue;
        if (typeof val.string_value === 'string') bmap[b.key] = val.string_value;
        else if (val.image_value) {
          const iv = deref(val.image_value, src);
          if (iv && iv.url) bmap[b.key] = iv.url;
        }
      }
      if (bmap.unified_card) {
        card = parseUnifiedCard(bmap.unified_card);
      }
      if (!card) {
        const rawCardUrl = bmap.card_url || cardLeg.url || null;
        if (rawCardUrl) urlsToStrip.add(rawCardUrl);
        const expandedCard = rawCardUrl && urlByTco.get(rawCardUrl) && urlByTco.get(rawCardUrl).expanded_url;
        const cardUrl = expandedCard || rawCardUrl;
        let domain = bmap.domain || bmap.vanity_url || null;
        if (!domain && cardUrl) {
          try { domain = new URL(cardUrl).hostname.replace(/^www\./, ''); } catch {}
        }
        const cardTitle = bmap.title || null;
        const cardImage = bmap.summary_photo_image_large || bmap.photo_image_full_size_large ||
          bmap.thumbnail_image_large || bmap.summary_photo_image || bmap.photo_image_full_size ||
          bmap.thumbnail_image || null;
        if (cardUrl && (cardTitle || domain || cardImage)) {
          card = { url: cardUrl, title: cardTitle, domain, image: cardImage };
        }
      } else if (cardLeg.url) {
        urlsToStrip.add(cardLeg.url);
      }
    }

    // X Articles
    const artData = deref(tw.article, src);
    const artResWrap = deref(artData && artData.article_results, src);
    const artRes = deref(artResWrap && artResWrap.result, src);
    if (!card && artRes && artRes.title) {
      const coverWrap = deref(artRes.cover_media_results, src);
      const coverRes = deref(coverWrap && coverWrap.result, src);
      const coverInfo = deref(coverRes && coverRes.media_info, src);
      const coverImg = (coverInfo && coverInfo.original_img_url) || (coverRes && coverRes.media_url_https) || null;
      const artUrl = artRes.rest_id ? ('https://x.com/i/article/' + artRes.rest_id) : url;
      card = { url: artUrl, title: artRes.title, domain: 'x.com', image: coverImg };
      for (const [tco, u] of urlByTco) {
        if (u.expanded_url && u.expanded_url.includes('/i/article/')) urlsToStrip.add(tco);
      }
    }

    // Quoted post
    let quoted = null;
    if (allowQuote && tw.quoted_tweet_results) {
      const qRec = deref(tw.quoted_tweet_results, src);
      const qParsed = parseTweet(qRec && (qRec.result || qRec), feed, src, false);
      if (qParsed) {
        quoted = {
          author: qParsed.author,
          handle: qParsed.handle,
          age: qParsed.age,
          text: qParsed.text,
          avatar: qParsed.avatar,
          images: qParsed.images,
          url: qParsed.url,
          createdAt: qParsed.createdAt,
        };
      }
      const qPerm = deref(legacy && legacy.quoted_status_permalink, src);
      if (qPerm && qPerm.url) urlsToStrip.add(qPerm.url);
    }

    // Text (prefer full NoteTweet text over truncated 280-char full_text)
    let text = '';
    if (noteRes && typeof noteRes.text === 'string' && noteRes.text.trim()) {
      text = noteRes.text;
    } else {
      const rawText = String((details && details.full_text) || (legacy && legacy.full_text) || '');
      const range = (details && details.display_text_range) || (legacy && legacy.display_text_range);
      if (Array.isArray(range) && range.length === 2 && range[1] >= range[0]) {
        text = [...rawText].slice(range[0], range[1]).join('');
      } else {
        text = rawText;
      }
    }
    text = decodeHtml(text);
    for (const u of mediaTcoUrls) text = text.split(u).join('');
    for (const u of urlsToStrip) text = text.split(u).join('');
    const quotedId = quoted && quoted.url ? quoted.url.split('/status/')[1] : null;
    for (const [tco, u] of urlByTco) {
      if (urlsToStrip.has(tco) || mediaTcoUrls.has(tco)) continue;
      if (quotedId && u.expanded_url && u.expanded_url.includes(quotedId)) {
        text = text.split(tco).join('');
      } else {
        text = text.split(tco).join(u.display_url || u.expanded_url || tco);
      }
    }
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text && artRes && artRes.preview_text) {
      text = decodeHtml(artRes.preview_text).trim();
    }

    const counts = deref(tw.counts, src) || legacy || {};
    const replies = formatCompact(counts.reply_count || 0);
    const reposts = formatCompact((Number(counts.retweet_count) || 0) + (Number(counts.quote_count) || 0));
    const likes = formatCompact(counts.favorite_count || 0);
    const persp = deref(tw.perspective, src);
    const liked = Boolean((persp && persp.favorited) ?? (legacy && legacy.favorited));

    return {
      author,
      handle,
      age,
      createdAt,
      url,
      feed,
      avatar,
      images: images.slice(0, 4),
      media,
      card,
      quoted,
      reposted,
      liked,
      stats: { replies, reposts, likes },
      text,
    };
  }

  function extractEntries(entries, feed, src) {
    const posts = [];
    const seen = new Set();
    let topCursor = null;
    let bottomCursor = null;

    const pushTimelineTweet = (ic) => {
      if (!ic || ic.__typename !== 'TimelineTweet') return;
      if (ic.promoted_metadata || ic.promotedMetadata) return;
      const tr = deref(ic.tweet_results, src);
      const parsed = parseTweet(tr && (tr.result || tr), feed, src, true);
      if (!parsed || seen.has(parsed.url)) return;
      if (!parsed.reposted) {
        const sc = deref(ic.social_context, src);
        if (sc && typeof sc.text === 'string' && /reposted/i.test(sc.text)) {
          parsed.reposted = sc.text;
        }
      }
      seen.add(parsed.url);
      posts.push(parsed);
    };

    for (const entry of entries) {
      const c = deref(entry && entry.content, src);
      if (!c) continue;
      if (c.__typename === 'TimelineTimelineCursor' || c.cursor_type || c.cursorType) {
        const ct = String(c.cursor_type || c.cursorType || '').toLowerCase();
        if (ct === 'top' && c.value) topCursor = c.value;
        else if (ct === 'bottom' && c.value) bottomCursor = c.value;
      } else if (c.__typename === 'TimelineTimelineItem') {
        pushTimelineTweet(deref(c.content, src) || deref(c.itemContent, src));
      } else if (c.__typename === 'TimelineTimelineModule') {
        for (const mi of derefList(c.items, src)) {
          const item = deref(mi && mi.item, src);
          pushTimelineTweet(deref(item && item.content, src) || deref(item && item.itemContent, src));
        }
      }
    }

    return { posts, topCursor, bottomCursor };
  }

  function extractFromGraphqlResp(resp, feed) {
    const tl = resp && resp.data && resp.data.home && resp.data.home.home_timeline_urt;
    const instrs = (tl && Array.isArray(tl.instructions)) ? tl.instructions : [];
    const entries = [];
    for (const ins of instrs) {
      if (!ins) continue;
      if (Array.isArray(ins.entries)) entries.push(...ins.entries);
      if (ins.entry) entries.push(ins.entry);
      if (Array.isArray(ins.moduleItems)) {
        entries.push({ content: { __typename: 'TimelineTimelineModule', items: ins.moduleItems } });
      }
    }
    return extractEntries(entries, feed, null);
  }

  function readDomExtras() {
    const tabs = [...document.querySelectorAll('[role="tablist"] [role="tab"]')];
    const selectedTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
    const selectedTabName = selectedTab ? (selectedTab.innerText || '').trim() : '';
    const activeFeed = /^following$/i.test(selectedTabName) ? 'following' : 'for_you';

    const profileLink = document.querySelector('a[aria-label="Profile"], nav a[href^="/"][aria-label*="Profile"]');
    const profileHref = profileLink ? (profileLink.getAttribute('href') || '').trim() : '';
    const account = /^\/[A-Za-z0-9_]+$/.test(profileHref) ? ('@' + profileHref.slice(1)) : null;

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
      const lines = txt.split('\n').map((s) => s.trim()).filter(Boolean);
      const start = lines.findIndex((l) => /^Today[’']s News$/i.test(l));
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

    return { activeFeed, account, newPostsQueued, news };
  }

  function extractFromStore(env) {
    const src = env.getStore().getSource();
    const root = src.get('client:root');
    const dom = readDomExtras();

    let account = dom.account;
    if (!account && root) {
      const viewerKey = Object.keys(root).find((k) => k.startsWith('viewer_v2'));
      const viewer = viewerKey ? deref(root[viewerKey], src) : null;
      const uRes = deref(viewer && viewer.user_results, src);
      const u = deref(uRes && uRes.result, src);
      const uCore = deref(u && u.core, src);
      if (uCore && uCore.screen_name) account = '@' + uCore.screen_name;
    }

    const readTl = (tlKey, feedName) => {
      const tl = root ? deref(root[tlKey], src) : null;
      if (!tl) return { posts: [], topCursor: null, bottomCursor: null, heldCount: 0, lastTopFetchMs: 0 };
      const uk = Object.keys(tl).find((k) => k.startsWith('__home_timeline_urt_urt'));
      const urt = uk ? deref(tl[uk], src) : null;
      if (!urt) return { posts: [], topCursor: null, bottomCursor: null, heldCount: 0, lastTopFetchMs: 0 };
      const heldEntries = derefList(urt.held_entries, src);
      const mainEntries = derefList(urt.entries, src);
      const extracted = extractEntries([...heldEntries, ...mainEntries], feedName, src);
      return {
        posts: extracted.posts,
        topCursor: urt.top_cursor || extracted.topCursor || null,
        bottomCursor: urt.bottom_cursor || extracted.bottomCursor || null,
        heldCount: heldEntries.length,
        lastTopFetchMs: Number(urt.last_top_fetch_timestamp_ms) || 0,
      };
    };

    const forYou = readTl('home_timeline', 'for_you');
    const following = readTl('home_latest_timeline', 'following');
    const heldTotal = forYou.heldCount + following.heldCount;
    const newPostsQueued = dom.newPostsQueued !== null ? dom.newPostsQueued : (heldTotal > 0 ? heldTotal : null);

    return {
      account,
      activeFeed: dom.activeFeed,
      news: dom.news,
      newPostsQueued,
      forYou,
      following,
    };
  }

  function extractRelayVars(src, feed) {
    const root = src.get('client:root');
    const readJsonFromTl = (tlKey, prefix) => {
      const tl = root ? deref(root[tlKey], src) : null;
      if (!tl) return null;
      for (const k of Object.keys(tl)) {
        const ref = tl[k] && tl[k].__ref;
        if (ref && ref.includes(prefix + '{')) {
          const s = ref.indexOf('{');
          const e = ref.lastIndexOf('}');
          if (s >= 0 && e > s) {
            try { return JSON.parse(ref.slice(s, e + 1)); } catch {}
          }
        }
      }
      return null;
    };

    const own = feed === 'following'
      ? readJsonFromTl('home_latest_timeline', 'HomeLatestTimelineQuery')
      : readJsonFromTl('home_timeline', 'HomeTimeline');
    if (own) return own;

    // Borrow __relay_internal__pv__* flags from the other loaded timeline!
    const peer = feed === 'following'
      ? readJsonFromTl('home_timeline', 'HomeTimeline')
      : readJsonFromTl('home_latest_timeline', 'HomeLatestTimelineQuery');
    const pv = {};
    if (peer) {
      for (const [k, v] of Object.entries(peer)) {
        if (k.startsWith('__relay_internal__pv__')) pv[k] = v;
      }
    }
    if (feed === 'following') {
      return { ...pv, count: 40, cursor: null, enableRanking: true, requestContext: 'ptr', seenTweetIds: null };
    }
    return { ...pv, count: 40, cursor: null, deviceStatus: null, requestContext: 'ptr', seenTweetIds: null, tag: null, topicIds: null };
  }

  function execRelayOp(env, params, variables, timeoutMs = 12000) {
    return new Promise((resolve) => {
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
      const timer = setTimeout(() => finish({ ok: false, error: 'X GraphQL request timed out' }), timeoutMs);
      try {
        const obs = env.getNetwork().execute(params, variables, {});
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
  }

  async function fetchLiveFeed(env, feed, opts) {
    const state = getState();
    if (!opts.ignoreRateLimit && Date.now() < state.rateLimitUntilMs) {
      return { ok: false, rateLimited: true, error: 'rate limited backoff' };
    }
    const src = env.getStore().getSource();
    const baseVars = extractRelayVars(src, feed);
    const variables = {
      ...baseVars,
      count: opts.count || 40,
      cursor: opts.cursor ?? null,
      requestContext: opts.requestContext || 'ptr',
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const ops = await discoverOps(attempt > 0);
      const params = feed === 'following'
        ? { id: ops.latestId, metadata: {}, name: ops.latestName, operationKind: 'query', text: null }
        : { id: ops.homeId, metadata: {}, name: ops.homeName, operationKind: 'query', text: null };
      const res = await execRelayOp(env, params, variables, opts.timeoutMs || 12000);
      if (res.ok && res.resp && res.resp.data && res.resp.data.home) {
        const extracted = extractFromGraphqlResp(res.resp, feed);
        return { ok: true, ...extracted };
      }
      const errMsg = res.error || (res.resp && res.resp.errors && res.resp.errors[0] && res.resp.errors[0].message) || 'GraphQL query failed';
      if (/429|rate.?limit|too many requests/i.test(errMsg)) {
        state.rateLimitUntilMs = Date.now() + 120_000;
        return { ok: false, rateLimited: true, error: errMsg };
      }
      if (attempt === 0 && /query|persisted|404|not found/i.test(errMsg)) {
        continue;
      }
      return { ok: false, error: errMsg };
    }
    return { ok: false, error: 'GraphQL query failed' };
  }

  function syncLikesFromStore(posts, src) {
    if (!src || !Array.isArray(posts)) return posts;
    for (const p of posts) {
      if (!p || !p.url) continue;
      const m = p.url.match(/\/status\/(\d+)$/);
      if (!m) continue;
      try {
        const rec = src.get(btoa('Tweet:' + m[1]));
        if (!rec) continue;
        const persp = deref(rec.perspective, src);
        if (persp && typeof persp.favorited === 'boolean') {
          p.liked = persp.favorited;
        }
        const counts = deref(rec.counts, src);
        if (counts && typeof counts.favorite_count === 'number' && p.stats) {
          p.stats.likes = formatCompact(counts.favorite_count);
        }
      } catch {}
    }
    return posts;
  }

  function mergePosts(primary, secondary) {
    const out = [];
    const seen = new Set();
    for (const list of [primary, secondary]) {
      for (const p of (list || [])) {
        if (!p || !p.url || seen.has(p.url)) continue;
        seen.add(p.url);
        out.push(p);
      }
    }
    return out;
  }

  function interleaveFeeds(forYou, following) {
    const out = [];
    const seen = new Set();
    const maxLen = Math.max(forYou.length, following.length);
    for (let i = 0; i < maxLen; i++) {
      for (const p of [forYou[i], following[i]]) {
        if (!p || !p.url || seen.has(p.url)) continue;
        seen.add(p.url);
        out.push(p);
      }
    }
    return out;
  }

  async function drainShowQueuedButton(env) {
    if (window.scrollY >= 400) return false;
    const btn = [...document.querySelectorAll('button, [role="button"]')]
      .find((b) => /^Show\s+\d+\s+posts?$/i.test((b.innerText || '').trim()));
    if (!btn) return false;
    const beforeCount = env ? getTimelineEntryCount(env) : document.querySelectorAll('article').length;
    btn.click();
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      await pause(60);
      const stillThere = [...document.querySelectorAll('button, [role="button"]')]
        .some((b) => /^Show\s+\d+\s+posts?$/i.test((b.innerText || '').trim()));
      const curCount = env ? getTimelineEntryCount(env) : document.querySelectorAll('article').length;
      if (!stillThere || curCount !== beforeCount) break;
    }
    return true;
  }

  return {
    pause,
    isLoginUrl,
    formatCompact,
    getState,
    findEnv,
    waitUntilReady,
    discoverOps,
    execRelayOp,
    extractFromStore,
    fetchLiveFeed,
    syncLikesFromStore,
    mergePosts,
    interleaveFeeds,
    drainShowQueuedButton,
    readDomExtras,
  };
})()`;

/**
 * Ardia script: ensures tab is on X home, reads both timelines from X's Relay
 * store, and triggers fast parallel GraphQL fetches when reloading,
 * bootstrapping a missing feed, or refreshing stale background cache — without
 * hard `p.reload()` or tab switching.
 */
export function buildFetchScript(
  tabId: string,
  opts: {
    reloadPage: boolean;
    fetchBothFeeds: boolean;
    waitForArticles: boolean;
    navigateHome?: boolean;
    softReload?: boolean;
    liveStaleMs?: number;
  }
): string {
  const liveStaleMs = opts.liveStaleMs ?? 60_000;
  return `
const p = await attachTab(${JSON.stringify(tabId)});
const curUrl = String(await p.url() || '');
const isLogin = (u) => {
  const s = String(u || '').toLowerCase();
  return s.includes('/i/flow/login') || s.includes('/account/access') || /^https?:\\/\\/(?:x|twitter)\\.com\\/login(?:[/?#]|$)/.test(s);
};
const isHome = (u) => {
  const c = String(u || '').trim().split('#', 1)[0].split('?', 1)[0].replace(/\\/+$/, '');
  return c === 'https://x.com/home' || c === 'https://twitter.com/home';
};

if (isLogin(curUrl)) {
  return { loginRequired: true, url: curUrl, title: await p.title(), posts: [] };
}

let navigated = false;
if (${opts.navigateHome ? "true" : "false"} || !isHome(curUrl)) {
  await p.goto(${JSON.stringify(X_HOME_URL)}, { instantMotion: true });
  navigated = true;
}
if (${opts.softReload ? "true" : "false"}) {
  await p.reload();
  navigated = true;
}

const rawJson = await p.evaluate(async (cfg) => {
  const core = (${X_RELAY_CORE_JS});
  const ready = await core.waitUntilReady(cfg.waitMs);
  if (ready.loginRequired || core.isLoginUrl(location.href)) {
    return JSON.stringify({ loginRequired: true, url: location.href, title: document.title, posts: [] });
  }

  const env = ready.env || core.findEnv();
  if (!env) {
    const dom = (${X_EXTRACT_JS});
    return JSON.stringify({
      ...dom,
      empty: !dom.posts || dom.posts.length === 0,
    });
  }

  await core.drainShowQueuedButton(env);

  const state = core.getState();
  const src = env.getStore().getSource();
  let store = core.extractFromStore(env);
  const now = Date.now();

  // Initialize lastLiveFetchMs from Relay store's own fetch timestamps if never set
  if (!state.lastLiveFetchMs.for_you && store.forYou.lastTopFetchMs) {
    state.lastLiveFetchMs.for_you = store.forYou.lastTopFetchMs;
  }
  if (!state.lastLiveFetchMs.following && store.following.lastTopFetchMs) {
    state.lastLiveFetchMs.following = store.following.lastTopFetchMs;
  }

  // Decide which feeds to refresh live over Relay's GraphQL network layer
  const wantLive = new Set();
  if (cfg.reloadPage) {
    wantLive.add('for_you');
    wantLive.add('following');
  } else {
    if (cfg.fetchBothFeeds) {
      if (store.forYou.posts.length === 0 && state.livePosts.for_you.length === 0) wantLive.add('for_you');
      if (store.following.posts.length === 0 && state.livePosts.following.length === 0) wantLive.add('following');
    }
    if (cfg.liveStaleMs > 0 && now >= state.rateLimitUntilMs) {
      if (now - state.lastLiveFetchMs.for_you >= cfg.liveStaleMs) wantLive.add('for_you');
      if (now - state.lastLiveFetchMs.following >= cfg.liveStaleMs) wantLive.add('following');
    }
  }

  const liveFetched = [];
  if (wantLive.size > 0) {
    const feeds = [...wantLive];
    const results = await Promise.all(
      feeds.map((feed) => core.fetchLiveFeed(env, feed, {
        count: 40,
        cursor: null,
        requestContext: 'ptr',
        ignoreRateLimit: cfg.reloadPage,
      }))
    );
    for (let i = 0; i < feeds.length; i++) {
      const feed = feeds[i];
      const r = results[i];
      if (r && r.ok && r.posts.length > 0) {
        liveFetched.push(feed);
        state.livePosts[feed] = r.posts;
        state.lastLiveFetchMs[feed] = Date.now();
        if (r.topCursor) state.topCursors[feed] = r.topCursor;
        if (r.bottomCursor && (cfg.reloadPage || !state.bottomCursors[feed])) {
          state.bottomCursors[feed] = r.bottomCursor;
        }
      }
    }
    // Re-read store extras after async awaits
    store = core.extractFromStore(env);
  }

  // Seed bottom cursors from store if still unset (for scrollMore / fetchOlder)
  if (!state.bottomCursors.for_you && store.forYou.bottomCursor) {
    state.bottomCursors.for_you = store.forYou.bottomCursor;
  }
  if (!state.bottomCursors.following && store.following.bottomCursor) {
    state.bottomCursors.following = store.following.bottomCursor;
  }

  // Merge fresh live GraphQL posts (first) with Relay store posts, keeping optimistic likes in sync
  const fyLive = core.syncLikesFromStore(state.livePosts.for_you, src);
  const flLive = core.syncLikesFromStore(state.livePosts.following, src);
  const forYouPosts = core.mergePosts(fyLive, store.forYou.posts);
  const followingPosts = core.mergePosts(flLive, store.following.posts);

  let posts = core.interleaveFeeds(forYouPosts, followingPosts);

  // Fallback to DOM extraction if Relay store & GraphQL both returned nothing
  if (posts.length === 0) {
    const dom = (${X_EXTRACT_JS});
    return JSON.stringify({
      ...dom,
      empty: !dom.posts || dom.posts.length === 0,
    });
  }

  return JSON.stringify({
    account: store.account,
    newPostsQueued: store.newPostsQueued,
    news: store.news,
    url: location.href,
    title: document.title,
    posts,
    empty: false,
    meta: {
      method: liveFetched.length > 0 ? 'relay-graphql' : 'relay-store',
      liveFetched,
      forYouCount: forYouPosts.length,
      followingCount: followingPosts.length,
    },
  });
}, {
  reloadPage: ${opts.reloadPage ? "true" : "false"},
  fetchBothFeeds: ${opts.fetchBothFeeds ? "true" : "false"},
  waitMs: navigated || ${opts.waitForArticles ? "true" : "false"} ? 12000 : 4000,
  liveStaleMs: ${liveStaleMs},
});
return JSON.parse(rawJson);
`;
}

/**
 * Ardia script: loads older posts via Relay bottom-cursor pagination
 * (`HomeTimeline` / `HomeLatestTimelineQuery`), falling back to DOM scrolling
 * only if Relay pagination is unavailable.
 */
export function buildScrollScript(
  tabId: string,
  reused: boolean,
  wanted: string,
  opts?: { navigateHome?: boolean; softReload?: boolean }
): string {
  return `
const p = await attachTab(${JSON.stringify(tabId)});
const curUrl = String(await p.url() || '');
const isLogin = (u) => {
  const s = String(u || '').toLowerCase();
  return s.includes('/i/flow/login') || s.includes('/account/access') || /^https?:\\/\\/(?:x|twitter)\\.com\\/login(?:[/?#]|$)/.test(s);
};
const isHome = (u) => {
  const c = String(u || '').trim().split('#', 1)[0].split('?', 1)[0].replace(/\\/+$/, '');
  return c === 'https://x.com/home' || c === 'https://twitter.com/home';
};

if (isLogin(curUrl)) {
  return { loginRequired: true, url: curUrl, title: await p.title(), posts: [] };
}

let navigated = false;
if (${opts?.navigateHome ? "true" : "false"} || !isHome(curUrl)) {
  await p.goto(${JSON.stringify(X_HOME_URL)}, { instantMotion: true });
  navigated = true;
}
if (${opts?.softReload ? "true" : "false"}) {
  await p.reload();
  navigated = true;
}

const rawRelay = await p.evaluate(async (cfg) => {
  const core = (${X_RELAY_CORE_JS});
  const ready = await core.waitUntilReady(cfg.waitMs);
  if (ready.loginRequired || core.isLoginUrl(location.href)) {
    return JSON.stringify({ loginRequired: true, url: location.href, title: document.title, posts: [] });
  }
  const env = ready.env || core.findEnv();
  if (!env) return JSON.stringify({ fallbackDom: true });

  const state = core.getState();
  const store = core.extractFromStore(env);
  if (!state.bottomCursors.for_you && store.forYou.bottomCursor) {
    state.bottomCursors.for_you = store.forYou.bottomCursor;
  }
  if (!state.bottomCursors.following && store.following.bottomCursor) {
    state.bottomCursors.following = store.following.bottomCursor;
  }

  const targetFeeds = cfg.wanted === 'for_you'
    ? ['for_you']
    : (cfg.wanted === 'following' ? ['following'] : ['for_you', 'following']);

  const results = await Promise.all(
    targetFeeds.map(async (feed) => {
      const cursor = state.bottomCursors[feed] || null;
      const r = await core.fetchLiveFeed(env, feed, {
        count: 40,
        cursor,
        requestContext: 'launch',
        ignoreRateLimit: true,
      });
      if (r.ok && r.bottomCursor && r.bottomCursor !== cursor) {
        state.bottomCursors[feed] = r.bottomCursor;
      }
      return { feed, usedCursor: Boolean(cursor), ...r };
    })
  );

  const byFeed = { for_you: [], following: [] };
  const cursorInfo = {};
  for (const r of results) {
    cursorInfo[r.feed] = {
      ok: Boolean(r.ok),
      usedCursor: r.usedCursor,
      fetched: r.posts ? r.posts.length : 0,
      hasNextCursor: Boolean(r.bottomCursor),
      error: r.ok ? null : (r.error || null),
    };
    if (r.ok && Array.isArray(r.posts)) {
      byFeed[r.feed] = r.posts;
    }
  }

  const posts = targetFeeds.length === 1
    ? byFeed[targetFeeds[0]]
    : core.interleaveFeeds(byFeed.for_you, byFeed.following);

  if (posts.length === 0) {
    return JSON.stringify({ fallbackDom: true, cursorInfo });
  }

  return JSON.stringify({
    account: store.account,
    newPostsQueued: store.newPostsQueued,
    news: store.news,
    url: location.href,
    title: document.title,
    posts,
    scrollInfo: {
      method: 'relay-cursor',
      feed: cfg.wanted,
      gained: posts.length > 0,
      fetched: posts.length,
      cursors: cursorInfo,
    },
  });
}, {
  wanted: ${JSON.stringify(wanted)},
  waitMs: navigated || ${reused ? "false" : "true"} ? 12000 : 4000,
});

const relayRes = JSON.parse(rawRelay);
if (!relayRes.fallbackDom) {
  return relayRes;
}

// Fallback: DOM scroll when Relay cursor pagination is unavailable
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
    const waitEnd = Date.now() + 3000;
    while (Date.now() < waitEnd) {
      await sleep(200);
      const cur = await p.evaluate(() => {
        const a = document.querySelector('article a[href*="/status/"]');
        return a ? a.getAttribute('href') : null;
      });
      if (cur && cur !== prevHref) break;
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
  await sleep(350);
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
return { ...data, scrollInfo: { method: 'dom-scroll', ...before, ...after, gained } };
`;
}

/**
 * Ardia script: like/unlike via X's own Relay environment (persisted GraphQL
 * mutation), discovering the operation ids from the loaded JS bundles and
 * updating both the Relay store and cached live posts.
 */
export function buildLikeScript(
  tabId: string,
  tweetId: string,
  desired: boolean | null,
  forceRefreshOps: boolean,
  opts?: { navigateHome?: boolean; softReload?: boolean }
): string {
  return `
const p = await attachTab(${JSON.stringify(tabId)});
const curUrl = String(await p.url() || '');
const isLogin = (u) => {
  const s = String(u || '').toLowerCase();
  return s.includes('/i/flow/login') || s.includes('/account/access') || /^https?:\\/\\/(?:x|twitter)\\.com\\/login(?:[/?#]|$)/.test(s);
};
const isHome = (u) => {
  const c = String(u || '').trim().split('#', 1)[0].split('?', 1)[0].replace(/\\/+$/, '');
  return c === 'https://x.com/home' || c === 'https://twitter.com/home';
};

if (isLogin(curUrl)) {
  return { ok: false, retryable: false, error: 'X tab in Ardia requires login' };
}
let navigated = false;
if (${opts?.navigateHome ? "true" : "false"} || !isHome(curUrl)) {
  await p.goto(${JSON.stringify(X_HOME_URL)}, { instantMotion: true });
  navigated = true;
}
if (${opts?.softReload ? "true" : "false"}) {
  await p.reload();
  navigated = true;
}

return await p.evaluate(async (tid, desiredVal, forceOps, waitMs) => {
  const core = (${X_RELAY_CORE_JS});

  // Wait briefly if tab just woke from discard / navigation
  let env = core.findEnv();
  if (!env) {
    const ready = await core.waitUntilReady(waitMs);
    if (ready.loginRequired || core.isLoginUrl(location.href)) {
      return { ok: false, retryable: false, error: 'X tab in Ardia requires login' };
    }
    env = ready.env || core.findEnv();
  }
  if (!env) {
    return { ok: false, retryable: true, needsHeal: true, error: 'X Relay environment not ready' };
  }

  const ops = await core.discoverOps(Boolean(forceOps));
  const recId = btoa('Tweet:' + tid);
  const src = env.getStore().getSource();
  const rec = src.get(recId);
  const perspRef = rec && rec.perspective && rec.perspective.__ref;
  const prevFav = perspRef && src.get(perspRef) ? Boolean(src.get(perspRef).favorited) : null;
  const wantLiked = typeof desiredVal === 'boolean' ? desiredVal : (prevFav !== null ? !prevFav : true);

  const params = wantLiked
    ? { id: ops.likeId, metadata: {}, name: ops.likeName, operationKind: 'mutation', text: null }
    : { id: ops.unlikeId, metadata: {}, name: ops.unlikeName, operationKind: 'mutation', text: null };

  const execResult = await core.execRelayOp(env, params, { tweetId: tid, engagementRequest: null }, 15000);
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

  // Keep cached livePosts in sync with optimistic like state
  try {
    const state = core.getState();
    const suffix = '/status/' + tid;
    for (const feedKey of ['for_you', 'following']) {
      for (const post of (state.livePosts[feedKey] || [])) {
        if (post && typeof post.url === 'string' && post.url.endsWith(suffix)) {
          post.liked = wantLiked;
          if (favoriteCount !== null && post.stats) {
            post.stats.likes = core.formatCompact(favoriteCount);
          }
        }
      }
    }
  } catch {}

  return { ok: true, liked: wantLiked, favoriteCount, toggled };
}, ${JSON.stringify(tweetId)}, ${JSON.stringify(desired)}, ${forceRefreshOps ? "true" : "false"}, navigated ? 10000 : 5000);
`;
}

/**
 * Ardia script for one-shot CLI fetches: opens a background tab, extracts
 * For You from Relay store and (when `fetchFollowing`) pulls Following via
 * Relay GraphQL in parallel — no tab switching or fixed sleeps.
 */
export function buildOneShotScript(fetchFollowing: boolean): string {
  return `
const p = await openTab(${JSON.stringify(X_HOME_URL)}, { background: true, instantMotion: true });
const rawJson = await p.evaluate(async (wantFollowing) => {
  const core = (${X_RELAY_CORE_JS});
  const ready = await core.waitUntilReady(12000);
  if (ready.loginRequired || core.isLoginUrl(location.href)) {
    return JSON.stringify({ loginRequired: true, url: location.href, title: document.title, posts: [] });
  }
  const env = ready.env || core.findEnv();
  if (!env) {
    return JSON.stringify((${X_EXTRACT_JS}));
  }
  const store = core.extractFromStore(env);
  let forYouPosts = store.forYou.posts;
  let followingPosts = store.following.posts;
  const missing = [];
  if (forYouPosts.length === 0) missing.push('for_you');
  if (wantFollowing && followingPosts.length === 0) missing.push('following');
  if (missing.length > 0) {
    const results = await Promise.all(
      missing.map((feed) => core.fetchLiveFeed(env, feed, {
        count: 40,
        cursor: null,
        requestContext: 'launch',
        ignoreRateLimit: true,
      }))
    );
    for (let i = 0; i < missing.length; i++) {
      const r = results[i];
      if (r && r.ok && r.posts.length > 0) {
        if (missing[i] === 'for_you') forYouPosts = r.posts;
        else followingPosts = r.posts;
      }
    }
  }
  const posts = wantFollowing
    ? core.interleaveFeeds(forYouPosts, followingPosts)
    : forYouPosts;
  if (posts.length === 0) {
    return JSON.stringify((${X_EXTRACT_JS}));
  }
  return JSON.stringify({
    account: store.account,
    newPostsQueued: store.newPostsQueued,
    news: store.news,
    url: location.href,
    title: document.title,
    posts,
  });
}, ${fetchFollowing ? "true" : "false"});
return JSON.parse(rawJson);
`;
}
