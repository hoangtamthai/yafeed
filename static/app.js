(() => {
  const PAGE_SIZE = 20;
  const AUTO_OLDER_COOLDOWN_MS = 8_000;
  const SEEN_DWELL_MS = 700;
  const SEEN_FLUSH_MS = 1_200;
  const SHOW_SEEN_KEY = "yafeed.showSeen";

  const state = {
    source: "all",
    feed: "all",
    q: "",
    showSeen: (() => {
      try {
        return window.localStorage.getItem(SHOW_SEEN_KEY) === "1";
      } catch {
        return false;
      }
    })(),
    nextCursor: null,
    total: 0,
    hasMore: false,
    loadingPage: false,
    loadingOlder: false,
    refreshing: false,
    reloadAfterRefresh: false,
    lastStatus: null,
    lastAutoOlder: 0,
    renderedIds: new Set(),
    seenIds: new Set(),
    pendingSeenIds: new Set(),
    pendingNewPosts: [],
    focusedIndex: -1,
    evtSource: null,
  };

  const els = {
    topbarInner: document.getElementById("topbar-inner"),
    brandLink: document.getElementById("brand-link"),
    livePill: document.getElementById("live-pill"),
    liveLabel: document.getElementById("live-label"),
    statusLine: document.getElementById("status-line"),
    refreshBtn: document.getElementById("refresh-btn"),
    searchBox: document.getElementById("search-box"),
    searchInput: document.getElementById("search-input"),
    searchToggleBtn: document.getElementById("search-toggle-btn"),
    searchCloseBtn: document.getElementById("search-close-btn"),
    countAll: document.getElementById("count-all"),
    countX: document.getElementById("count-x"),
    countThreads: document.getElementById("count-threads"),
    newPostsPill: document.getElementById("new-posts-pill"),
    pullIndicator: document.getElementById("pull-indicator"),
    pullIcon: document.getElementById("pull-icon"),
    pullLabel: document.getElementById("pull-label"),
    alertBanner: document.getElementById("alert-banner"),
    feedList: document.getElementById("feed-list"),
    sentinel: document.getElementById("sentinel"),
    sentinelText: document.getElementById("sentinel-text"),
    loadOlderBtn: document.getElementById("load-older-btn"),
    sourcesPanel: document.getElementById("sources-panel"),
    newsPanel: document.getElementById("news-panel"),
    newsList: document.getElementById("news-list"),
    autoOlderToggle: document.getElementById("auto-older-toggle"),
    showSeenToggle: document.getElementById("show-seen-toggle"),
    markAllSeenBtn: document.getElementById("mark-all-seen-btn"),
    scrollTopBtn: document.getElementById("scroll-top-btn"),
  };

  const pendingLikes = new Set();
  const viewTimers = new Map();
  let seenFlushTimer = null;
  let alertTimer = null;

  function syncShowSeenUi() {
    document.body.classList.toggle("showing-seen", state.showSeen);
    if (els.showSeenToggle) els.showSeenToggle.checked = state.showSeen;
  }
  syncShowSeenUi();

  function clearViewTimers() {
    for (const timer of viewTimers.values()) window.clearTimeout(timer);
    viewTimers.clear();
  }

  async function flushSeenNow({ beacon = false } = {}) {
    if (seenFlushTimer) {
      window.clearTimeout(seenFlushTimer);
      seenFlushTimer = null;
    }
    if (state.pendingSeenIds.size === 0) return;
    const ids = [...state.pendingSeenIds];
    state.pendingSeenIds.clear();

    if (beacon && typeof navigator.sendBeacon === "function") {
      try {
        const blob = new Blob([JSON.stringify({ ids })], { type: "application/json" });
        if (navigator.sendBeacon("/api/seen", blob)) return;
      } catch {
        // fall through to fetch
      }
    }

    try {
      const res = await fetch("/api/seen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
        keepalive: beacon,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.status) renderStatus(data.status);
    } catch {
      for (const id of ids) state.pendingSeenIds.add(id);
    }
  }

  function scheduleSeenFlush() {
    if (state.pendingSeenIds.size >= 15) {
      void flushSeenNow();
      return;
    }
    if (seenFlushTimer) return;
    seenFlushTimer = window.setTimeout(() => {
      seenFlushTimer = null;
      void flushSeenNow();
    }, SEEN_FLUSH_MS);
  }

  function queueSeen(id, card) {
    if (!id) return;
    if (card) card.classList.add("is-seen");
    if (state.seenIds.has(id)) return;
    state.seenIds.add(id);
    state.pendingSeenIds.add(id);
    scheduleSeenFlush();
  }

  const seenObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const card = entry.target;
        const id = card.dataset.postId;
        if (!id || state.seenIds.has(id)) continue;

        const tallCard = entry.boundingClientRect.height > window.innerHeight * 0.6;
        if (entry.isIntersecting && (entry.intersectionRatio >= 0.35 || tallCard)) {
          if (!viewTimers.has(id)) {
            const t = window.setTimeout(() => {
              viewTimers.delete(id);
              queueSeen(id, card);
            }, SEEN_DWELL_MS);
            viewTimers.set(id, t);
          }
        } else {
          const existing = viewTimers.get(id);
          if (existing) {
            window.clearTimeout(existing);
            viewTimers.delete(id);
          }
          // Scrolled past the top of the viewport => already read/skipped
          if (!entry.isIntersecting && entry.boundingClientRect.bottom <= 80 && entry.boundingClientRect.height > 0) {
            queueSeen(id, card);
          }
        }
      }
    },
    { rootMargin: "-54px 0px -8% 0px", threshold: [0, 0.35] }
  );

  function observeCardForSeen(card) {
    if (!card || !card.dataset.postId) return;
    if (state.seenIds.has(card.dataset.postId)) {
      card.classList.add("is-seen");
      return;
    }
    seenObserver.observe(card);
  }

  function showTransientError(msg) {
    if (alertTimer) {
      window.clearTimeout(alertTimer);
      alertTimer = null;
    }
    els.alertBanner.textContent = msg;
    els.alertBanner.classList.remove("hidden");
    alertTimer = window.setTimeout(() => {
      els.alertBanner.classList.add("hidden");
      alertTimer = null;
    }, 8_000);
  }

  function safeUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function externalLink(href, className, title) {
    const safe = safeUrl(href);
    if (!safe) return null;
    const a = document.createElement("a");
    if (className) a.className = className;
    a.href = safe;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    if (title) {
      a.title = title;
      a.setAttribute("aria-label", title);
    }
    return a;
  }

  function profileUrl(source, handle) {
    const clean = String(handle || "").trim().replace(/^@/, "");
    if (source === "x") {
      return /^[A-Za-z0-9_]{1,30}$/.test(clean) ? `https://x.com/${clean}` : "https://x.com/home";
    }
    return /^[A-Za-z0-9._]{1,30}$/.test(clean) ? `https://www.threads.com/@${clean}` : "https://www.threads.com/";
  }

  function sitePostUrl(post) {
    return safeUrl(post && post.url) || profileUrl(post && post.source, post && post.handle);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatRelativeTime(iso) {
    if (!iso) return "never";
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return iso;
    const diff = Math.max(0, Math.floor((Date.now() - then) / 1000));
    if (diff < 10) return "just now";
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  function matchesFilter(post) {
    if (state.source !== "all" && post.source !== state.source) return false;
    if (state.feed !== "all" && post.feed !== state.feed) return false;
    if (state.q) {
      const q = state.q.toLowerCase();
      const hay = [
        post.text || "",
        post.author || "",
        post.handle || "",
        post.tag || "",
        (post.quoted && post.quoted.text) || "",
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function renderStatus(status) {
    if (!status) return;
    const wasRefreshing = state.refreshing;
    state.lastStatus = status;

    const counts = state.showSeen
      ? status.counts || {}
      : status.unseenCounts || status.counts || {};
    els.countAll.textContent = counts.all ?? 0;
    els.countX.textContent = counts.x ?? 0;
    els.countThreads.textContent = counts.threads ?? 0;

    if (els.markAllSeenBtn) {
      const unseen = status.unseenCounts || {};
      const activeUnseen = state.source === "all" ? (unseen.all ?? 0) : (unseen[state.source] ?? 0);
      els.markAllSeenBtn.disabled = activeUnseen <= 0;
      els.markAllSeenBtn.textContent =
        activeUnseen > 0 ? `Mark all as seen (${activeUnseen})` : "All caught up";
    }

    state.refreshing = Boolean(status.refreshing);
    if (wasRefreshing && !state.refreshing) {
      finishPullRefresh();
      if (state.reloadAfterRefresh) {
        state.reloadAfterRefresh = false;
        void loadPage({ reset: true });
      }
    }
    els.refreshBtn.disabled = state.refreshing;
    els.refreshBtn.classList.toggle("spinning", state.refreshing);
    els.refreshBtn.title = state.refreshing ? "Pulling…" : "Refresh (r)";
    els.refreshBtn.setAttribute("aria-label", state.refreshing ? "Pulling…" : "Refresh");

    if (state.refreshing) {
      els.statusLine.textContent = `Pulling ${status.refreshSource || "both"}…`;
    } else if (status.lastFetchedAt) {
      const durs = status.lastRefreshDurationMs || {};
      const parts = [];
      if (durs.x !== undefined) parts.push(`X ${durs.x}ms`);
      if (durs.threads !== undefined) parts.push(`Threads ${durs.threads}ms`);
      const timing = parts.length ? ` · ${parts.join(", ")}` : "";
      els.statusLine.textContent = `Synced ${formatRelativeTime(status.lastFetchedAt)}${timing}`;
    } else {
      els.statusLine.textContent = "No data yet — click Refresh";
    }
    els.livePill.title = `${els.liveLabel.textContent} · ${els.statusLine.textContent}`;

    if (status.lastRefreshError) {
      els.alertBanner.textContent = `Last refresh issue: ${status.lastRefreshError}`;
      els.alertBanner.classList.remove("hidden");
    } else {
      els.alertBanner.classList.add("hidden");
    }

    els.sourcesPanel.textContent = "";
    const meta = status.meta || {};
    for (const [key, label] of [
      ["x", "X"],
      ["threads", "Threads"],
    ]) {
      const info = meta[key];
      const row = el("div", "source-row");
      const left = el("div");
      const title = el("div", "source-title");
      const dot = el("span", `dot ${info ? (info.ok ? "ok" : "err") : ""}`);
      title.append(dot, document.createTextNode(label));
      let detailText = "not fetched yet";
      if (info) {
        if (info.ok) {
          detailText = `${info.target || "?"}${info.reusedTab ? " · warm" : ""}`;
          if (info.rich) detailText += " · rich";
          if (info.durationMs !== undefined) detailText += ` · ${info.durationMs}ms`;
          if (info.account) detailText += ` · ${info.account}`;
          if (typeof info.newPostsQueued === "number" && info.newPostsQueued > 0) {
            detailText += ` · ${info.newPostsQueued} queued`;
          }
        } else {
          detailText = info.error || "failed";
        }
      }
      left.append(title, el("div", "source-detail", detailText));

      const right = el("button", "btn-ghost", "Pull");
      right.type = "button";
      right.style.padding = "4px 10px";
      right.style.fontSize = "12px";
      right.disabled = state.refreshing;
      right.addEventListener("click", () => triggerRefresh(key, { reload: true }));
      row.append(left, right);
      els.sourcesPanel.appendChild(row);
    }

    const news = (meta.x && Array.isArray(meta.x.news) && meta.x.news) || [];
    els.newsList.textContent = "";
    if (news.length) {
      els.newsPanel.classList.remove("hidden");
      for (const headline of news) {
        const li = document.createElement("li");
        const searchUrl = `https://x.com/search?q=${encodeURIComponent(headline)}`;
        const link = externalLink(searchUrl, "news-link", `Search "${headline}" on X`);
        if (link) {
          link.textContent = headline;
          li.appendChild(link);
        } else {
          li.textContent = headline;
        }
        els.newsList.appendChild(li);
      }
    } else {
      els.newsPanel.classList.add("hidden");
    }
  }

  const SVG_NS = "http://www.w3.org/2000/svg";

  function svgEl(viewBox, paths, className) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("aria-hidden", "true");
    if (className) svg.setAttribute("class", className);
    for (const def of paths) {
      const node = document.createElementNS(SVG_NS, def.tag || "path");
      for (const [k, v] of Object.entries(def)) {
        if (k === "tag") continue;
        node.setAttribute(k, v);
      }
      svg.appendChild(node);
    }
    return svg;
  }

  function iconXLogo() {
    return svgEl(
      "0 0 24 24",
      [{ d: "M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z", fill: "currentColor" }],
      "platform-logo x-logo"
    );
  }

  function iconThreadsLogo() {
    return svgEl(
      "0 0 192 192",
      [{
        d: "M141.537 88.988a66.667 66.667 0 0 0-2.518-1.143c-1.482-27.307-16.403-42.94-41.457-43.1h-.34c-14.986 0-27.449 6.396-35.12 18.036l13.779 9.452c5.73-8.695 14.724-10.548 21.348-10.548h.229c8.249.053 14.474 2.452 18.503 7.129 2.932 3.405 4.893 8.111 5.864 14.05-7.314-1.243-15.224-1.626-23.68-1.14-23.82 1.371-39.134 15.264-38.105 34.568.522 9.792 5.4 18.216 13.735 23.719 7.047 4.652 16.124 6.927 25.557 6.412 12.458-.683 22.231-5.436 29.049-14.127 5.178-6.6 8.453-15.153 9.899-25.93 5.937 3.583 10.337 8.298 12.767 13.966 4.132 9.635 4.373 25.468-8.546 38.376-11.319 11.308-24.925 16.2-45.488 16.35-22.809-.169-40.06-7.484-51.275-21.742C35.236 139.966 29.808 120.682 29.605 96c.203-24.682 5.63-43.966 16.133-57.317C56.954 24.425 74.204 17.11 97.013 16.94c22.975.17 40.526 7.52 52.171 21.847 5.71 7.026 10.015 15.86 12.853 26.162l16.147-4.308c-3.44-12.68-8.853-23.606-16.219-32.668C147.036 9.607 125.202.195 97.07 0h-.113C68.882.195 47.292 9.643 32.788 28.08 19.882 44.485 13.224 67.315 13.001 95.932L13 96v.067c.224 28.617 6.882 51.447 19.788 67.854C47.292 182.358 68.882 191.806 96.957 192h.113c24.96-.173 42.554-6.708 57.048-21.19 18.963-18.945 18.392-42.692 12.142-57.27-4.484-10.454-13.033-18.945-24.723-24.552zM98.44 129.507c-10.44.588-21.286-4.098-21.82-14.135-.397-7.442 5.296-15.746 22.461-16.735 1.966-.113 3.895-.169 5.79-.169 6.235 0 12.068.606 17.371 1.765-1.978 24.702-13.58 28.713-23.802 29.274z",
        fill: "currentColor",
      }],
      "platform-logo threads-logo"
    );
  }

  function iconReply() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z",
        fill: "currentColor",
      }],
      "action-icon"
    );
  }

  function iconRepost() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2H13v2H7.5c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H11V4h5.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z",
        fill: "currentColor",
      }],
      "action-icon"
    );
  }

  function iconLike() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z",
        fill: "currentColor",
      }],
      "action-icon"
    );
  }

  function iconLikeFilled() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M20.884 13.19c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z",
        fill: "currentColor",
      }],
      "action-icon"
    );
  }

  function iconThreadComment() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M20.656 17.008a9.993 9.993 0 1 0-3.59 3.615L22 22Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-linejoin": "round",
        "stroke-width": "1.85",
      }],
      "action-icon"
    );
  }

  function iconThreadHeart() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M16.792 3.904A4.989 4.989 0 0 1 21.5 9.122c0 3.072-2.652 4.959-5.197 7.222-2.512 2.243-3.865 3.469-4.303 3.752-.477-.309-2.143-1.823-4.303-3.752C5.141 14.072 2.5 12.167 2.5 9.122a4.989 4.989 0 0 1 4.708-5.218 4.21 4.21 0 0 1 3.675 1.941c.84 1.175.98 1.763 1.12 1.763s.278-.588 1.11-1.766a4.17 4.17 0 0 1 3.679-1.938z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.85",
        "stroke-linejoin": "round",
      }],
      "action-icon"
    );
  }

  function iconThreadHeartFilled() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M16.792 3.904A4.989 4.989 0 0 1 21.5 9.122c0 3.072-2.652 4.959-5.197 7.222-2.512 2.243-3.865 3.469-4.303 3.752-.477-.309-2.143-1.823-4.303-3.752C5.141 14.072 2.5 12.167 2.5 9.122a4.989 4.989 0 0 1 4.708-5.218 4.21 4.21 0 0 1 3.675 1.941c.84 1.175.98 1.763 1.12 1.763s.278-.588 1.11-1.766a4.17 4.17 0 0 1 3.679-1.938z",
        fill: "currentColor",
        stroke: "currentColor",
        "stroke-width": "1.2",
        "stroke-linejoin": "round",
      }],
      "action-icon"
    );
  }

  function iconThreadRepost() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M4.5 12.5V9a4 4 0 0 1 4-4H18m-3-2.5L18.5 5 15 8m4.5 3.5V15a4 4 0 0 1-4 4H6m3 2.5L5.5 19 9 16",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }],
      "action-icon"
    );
  }

  function iconShareOut() {
    return svgEl(
      "0 0 24 24",
      [{
        d: "M12 2.59l5.7 5.7-1.41 1.42L13 6.41V16h-2V6.41l-3.3 3.3-1.41-1.42L12 2.59zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L21 15z",
        fill: "currentColor",
      }],
      "action-icon"
    );
  }

  function iconPlay() {
    return svgEl(
      "0 0 24 24",
      [{ d: "M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14z", fill: "currentColor" }],
      "play-icon"
    );
  }

  const AVATAR_TONES = [
    ["#1d9bf0", "#0b4f8c"],
    ["#794bc4", "#432578"],
    ["#f91880", "#8c0f4d"],
    ["#00ba7c", "#0a6b4a"],
    ["#ff7a00", "#9c4700"],
    ["#2f5bea", "#1a338c"],
    ["#0ea5e9", "#0369a1"],
    ["#ec4899", "#9d174d"],
  ];

  function makeFallbackAvatar(name, className = "avatar-fallback") {
    const clean = String(name || "?").replace(/^@/, "");
    const initial = clean.charAt(0).toUpperCase() || "?";
    let hash = 0;
    for (let i = 0; i < clean.length; i += 1) {
      hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
    }
    const [c1, c2] = AVATAR_TONES[hash % AVATAR_TONES.length];
    const node = el("div", className, initial);
    node.style.background = `linear-gradient(135deg, ${c1}, ${c2})`;
    return node;
  }

  function makeAvatarNode(url, name, sizeClass = "avatar", fallbackClass = "avatar-fallback") {
    const safe = safeUrl(url);
    if (!safe) return makeFallbackAvatar(name, fallbackClass);
    const img = document.createElement("img");
    img.className = sizeClass;
    img.src = safe;
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      img.replaceWith(makeFallbackAvatar(name, fallbackClass));
    });
    return img;
  }

  function makeActionItem(kind, iconNode, value, label, href) {
    const safeHref = safeUrl(href);
    const hasVal = value !== "" && value !== null && value !== undefined;
    const item = safeHref
      ? externalLink(safeHref, `action-item action-${kind}`, label)
      : el("span", `action-item action-${kind}`);
    if (!safeHref) item.title = label;
    item.setAttribute("aria-label", hasVal ? `${label}: ${value}` : label);
    item.append(iconNode);
    if (hasVal) item.appendChild(el("span", "action-count", value));
    return item;
  }

  function setLikeBtnVisual(btn, source, liked, labelPrefix) {
    const isX = source === "x";
    btn.classList.toggle("liked", liked);
    btn.setAttribute("aria-pressed", liked ? "true" : "false");
    const actionLabel = `${liked ? "Unlike" : "Like"} on ${labelPrefix}`;
    btn.title = actionLabel;
    const countEl = btn.querySelector(".action-count");
    const countVal = countEl ? countEl.textContent : "";
    btn.setAttribute("aria-label", countVal ? `${actionLabel}: ${countVal}` : actionLabel);
    const oldIcon = btn.querySelector(".action-icon");
    const nextIcon = isX
      ? (liked ? iconLikeFilled() : iconLike())
      : (liked ? iconThreadHeartFilled() : iconThreadHeart());
    if (oldIcon) oldIcon.replaceWith(nextIcon);
    else btn.prepend(nextIcon);
  }

  async function handleLikeClick(post, btn) {
    if (btn.dataset.busy === "1") return;
    const source = post.source;
    const labelPrefix = source === "x" ? "X" : "Threads";
    const prevLiked = btn.classList.contains("liked");
    const targetLiked = !prevLiked;
    btn.dataset.busy = "1";
    btn.classList.add("busy");
    btn.disabled = true;
    pendingLikes.add(post.id);
    setLikeBtnVisual(btn, source, targetLiked, labelPrefix);

    try {
      const res = await fetch("/api/like", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: post.id, liked: targetLiked }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (data.post) {
        post.liked = Boolean(data.post.liked);
        post.stats = data.post.stats || post.stats;
        patchCardInPlace(data.post, true);
      } else {
        post.liked = Boolean(data.liked);
        setLikeBtnVisual(btn, source, post.liked, labelPrefix);
      }
      if (alertTimer) {
        window.clearTimeout(alertTimer);
        alertTimer = null;
      }
      els.alertBanner.classList.add("hidden");
    } catch (err) {
      setLikeBtnVisual(btn, source, prevLiked, labelPrefix);
      showTransientError(`Could not toggle like on ${labelPrefix}: ${err.message}`);
    } finally {
      pendingLikes.delete(post.id);
      btn.dataset.busy = "0";
      btn.classList.remove("busy");
      btn.disabled = false;
    }
  }

  function makeLikeButton(post, value) {
    const isX = post.source === "x";
    const labelPrefix = isX ? "X" : "Threads";
    const permalink = safeUrl(post.url);
    if (!permalink) {
      return makeActionItem(
        "like",
        isX ? iconLike() : iconThreadHeart(),
        value,
        `Like on ${labelPrefix}`,
        sitePostUrl(post)
      );
    }

    const liked = Boolean(post.liked);
    const hasVal = value !== "" && value !== null && value !== undefined;
    const btn = el("button", `action-item action-like${liked ? " liked" : ""}`);
    btn.type = "button";
    const actionLabel = `${liked ? "Unlike" : "Like"} on ${labelPrefix}`;
    btn.title = actionLabel;
    btn.setAttribute("aria-pressed", liked ? "true" : "false");
    btn.setAttribute("aria-label", hasVal ? `${actionLabel}: ${value}` : actionLabel);
    btn.append(isX ? (liked ? iconLikeFilled() : iconLike()) : (liked ? iconThreadHeartFilled() : iconThreadHeart()));
    if (hasVal) btn.appendChild(el("span", "action-count", value));
    btn.addEventListener("click", () => handleLikeClick(post, btn));
    return btn;
  }

  function renderStats(post) {
    const source = post.source;
    const isX = source === "x";
    const labelPrefix = isX ? "X" : "Threads";
    const stats = post.stats || {};
    const wrap = el("div", isX ? "stats action-bar x-actions" : "stats action-bar th-actions");
    const targetUrl = sitePostUrl(post);

    if (stats && typeof stats === "object") {
      const cleanCount = (v) =>
        v === "0" || v === 0 || v === undefined || v === null || v === "" ? "" : String(v);
      if (isX) {
        const likesVal =
          stats.likes !== undefined ? stats.likes : Array.isArray(stats.raw) && stats.raw.length === 1 ? stats.raw[0] : "";
        wrap.appendChild(makeActionItem("reply", iconReply(), cleanCount(stats.replies), `Reply on ${labelPrefix}`, targetUrl));
        wrap.appendChild(makeActionItem("repost", iconRepost(), cleanCount(stats.reposts), `Repost on ${labelPrefix}`, targetUrl));
        wrap.appendChild(makeLikeButton(post, cleanCount(likesVal)));
      } else {
        const legacy = Array.isArray(stats.counts) ? stats.counts : [];
        const hasStructured =
          stats.likes !== undefined || stats.replies !== undefined || stats.reposts !== undefined;
        const likesVal = hasStructured ? stats.likes : legacy[0];
        const repliesVal = hasStructured ? stats.replies : legacy[1];
        const repostsVal = hasStructured ? stats.reposts : legacy[2];
        wrap.appendChild(makeLikeButton(post, cleanCount(likesVal)));
        wrap.appendChild(makeActionItem("reply", iconThreadComment(), cleanCount(repliesVal), `Reply on ${labelPrefix}`, targetUrl));
        wrap.appendChild(makeActionItem("repost", iconThreadRepost(), cleanCount(repostsVal), `Repost on ${labelPrefix}`, targetUrl));
      }
    }

    if (targetUrl) {
      const link = externalLink(
        targetUrl,
        isX ? "action-item action-share x-share" : "action-item action-share",
        isX ? "Open on X" : "Open on Threads"
      );
      link.appendChild(iconShareOut());
      wrap.appendChild(link);
    }

    return wrap;
  }

  function wrapMediaImage(imgObj, href, label) {
    const img = document.createElement("img");
    img.src = safeUrl(imgObj.src);
    img.alt = imgObj.alt || "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    const link = externalLink(href, "media-link", label);
    if (link) {
      img.addEventListener("error", () => link.remove());
      link.appendChild(img);
      return link;
    }
    img.addEventListener("error", () => img.remove());
    return img;
  }

  function buildMediaImages(images, source, media, postUrl) {
    const valid = (Array.isArray(images) ? images : []).slice(0, 4).filter((o) => safeUrl(o && o.src));
    if (!valid.length) return { node: null, usedMedia: false };
    const mediaLabel = source === "x" ? "Open media on X" : "Open media on Threads";

    if (source === "x" && valid.length === 1 && valid[0].kind === "video") {
      const safePost = safeUrl(postUrl);
      const thumbWrap = safePost
        ? externalLink(safePost, "x-video-thumb", "Watch on X")
        : el("div", "x-video-thumb");
      const img = document.createElement("img");
      img.src = safeUrl(valid[0].src);
      img.alt = valid[0].alt || "Video thumbnail";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => thumbWrap.remove());
      thumbWrap.appendChild(img);

      const overlay = el("div", "x-play-overlay");
      overlay.appendChild(iconPlay());
      thumbWrap.appendChild(overlay);

      const badgeText = Array.isArray(media) && media.length ? String(media[0] || "").trim() : "";
      if (badgeText) {
        thumbWrap.appendChild(el("div", "x-duration-badge", /gif/i.test(badgeText) ? "GIF" : badgeText));
      }
      return { node: thumbWrap, usedMedia: true };
    }

    if (source === "threads" && valid.length > 1) {
      const carousel = el("div", "th-carousel");
      for (const imgObj of valid) {
        carousel.appendChild(wrapMediaImage(imgObj, postUrl, mediaLabel));
      }
      return { node: carousel, usedMedia: false };
    }

    const grid = el(
      "div",
      source === "x" ? `x-media-grid count-${valid.length}` : "th-media-single"
    );
    for (const imgObj of valid) {
      grid.appendChild(wrapMediaImage(imgObj, postUrl, mediaLabel));
    }
    return { node: grid, usedMedia: false };
  }

  function buildLinkCard(cardObj) {
    if (!cardObj || typeof cardObj !== "object") return null;
    const href = safeUrl(cardObj.url);
    if (!href) return null;

    const a = document.createElement("a");
    a.className = "x-link-card";
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";

    const imgUrl = safeUrl(cardObj.image);
    if (imgUrl) {
      const img = document.createElement("img");
      img.className = "x-link-card-img";
      img.src = imgUrl;
      img.alt = cardObj.title || cardObj.domain || "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => img.remove());
      a.appendChild(img);
    }

    if (cardObj.domain || cardObj.title) {
      const meta = el("div", "x-link-card-meta");
      if (cardObj.domain) meta.appendChild(el("div", "x-link-card-domain", cardObj.domain));
      if (cardObj.title) meta.appendChild(el("div", "x-link-card-title", cardObj.title));
      a.appendChild(meta);
    }
    return a;
  }

  function richSignature(post) {
    return JSON.stringify([
      post.url || "",
      post.avatar || "",
      Array.isArray(post.images) ? post.images.length : 0,
      post.card && post.card.url ? post.card.url : "",
      post.quoted && post.quoted.avatar ? post.quoted.avatar : "",
      post.quoted && post.quoted.url ? post.quoted.url : "",
      Array.isArray(post.quoted && post.quoted.images) ? post.quoted.images.length : 0,
      post.reposted || "",
    ]);
  }

  function buildMediaBadges(media, source, postUrl) {
    if (!Array.isArray(media) || !media.length) return null;
    const wrap = el("div", source === "x" ? "x-video-strip" : "th-video-strip");
    const safePost = safeUrl(postUrl);
    const chipTitle = source === "x" ? "Open media on X" : "Open media on Threads";
    for (const label of media) {
      const text = String(label || "").trim();
      if (!text) continue;
      const isGif = /gif/i.test(text);
      const chip = safePost ? externalLink(safePost, "media-chip", chipTitle) : el("div", "media-chip");
      if (!isGif) chip.appendChild(iconPlay());
      chip.appendChild(el("span", "media-chip-label", isGif ? "GIF" : `Video · ${text}`));
      wrap.appendChild(chip);
    }
    return wrap.children.length ? wrap : null;
  }

  function buildCard(post, { fresh = false } = {}) {
    const isX = post.source === "x";
    const siteName = isX ? "X" : "Threads";
    const postUrl = sitePostUrl(post);
    const authorUrl = profileUrl(post.source, post.handle);
    const card = el("article", `card ${isX ? "card-x" : "card-threads"}${fresh ? " fresh" : ""}`);
    card.dataset.postId = post.id;
    card.dataset.postUrl = post.url || "";
    card.dataset.source = post.source;
    card.dataset.richSig = richSignature(post);
    if (post.seenAt || state.seenIds.has(post.id)) {
      state.seenIds.add(post.id);
      card.classList.add("is-seen");
    }
    card.addEventListener("click", () => queueSeen(post.id, card), { passive: true });

    if (post.reposted) {
      const repRow = el("div", isX ? "x-reposted" : "th-reposted");
      repRow.append(isX ? iconRepost() : iconThreadRepost(), el("span", null, post.reposted));
      card.appendChild(repRow);
    }

    const row = el("div", isX ? "x-row" : "th-row");

    // Left avatar column (+ thread rail on multi-part Threads posts)
    const avatarCol = el("div", isX ? "x-avatar-col" : "th-avatar-col");
    const avatarNode = makeAvatarNode(
      post.avatar,
      post.author || post.handle,
      isX ? "avatar x-avatar" : "avatar th-avatar",
      isX ? "avatar-fallback x-avatar" : "avatar-fallback th-avatar"
    );
    const avatarLink = externalLink(authorUrl, "avatar-link", `Open ${post.handle || post.author || ""} on ${siteName}`);
    if (avatarLink) {
      avatarLink.appendChild(avatarNode);
      avatarCol.appendChild(avatarLink);
    } else {
      avatarCol.appendChild(avatarNode);
    }
    if (!isX && post.threadPart) {
      avatarCol.appendChild(el("div", "th-rail"));
    }

    // Right content column
    const contentCol = el("div", isX ? "x-content" : "th-content");

    if (isX) {
      const header = el("div", "x-header");
      const meta = el("div", "x-meta");
      const nameLink = externalLink(authorUrl, "author-link x-name", `Open ${post.handle || post.author || ""} on X`);
      if (nameLink) {
        nameLink.textContent = post.author || post.handle || "Unknown";
        meta.appendChild(nameLink);
      } else {
        meta.appendChild(el("span", "x-name", post.author || post.handle || "Unknown"));
      }
      if (post.handle && post.author !== post.handle) {
        const handleLink = externalLink(authorUrl, "author-link x-handle", `Open ${post.handle} on X`);
        if (handleLink) {
          handleLink.textContent = post.handle;
          meta.appendChild(handleLink);
        } else {
          meta.appendChild(el("span", "x-handle", post.handle));
        }
      }
      if (post.age) {
        const ageLink = externalLink(postUrl, "age age-link x-age", post.createdAt || "Open post on X");
        if (ageLink) {
          ageLink.textContent = `· ${post.age}`;
          meta.appendChild(ageLink);
        } else {
          const ageEl = el("span", "age x-age", `· ${post.age}`);
          if (post.createdAt) ageEl.title = post.createdAt;
          meta.appendChild(ageEl);
        }
      }
      const logoLink = externalLink(postUrl, "logo-link", "Open on X");
      if (logoLink) {
        logoLink.appendChild(iconXLogo());
        header.append(meta, logoLink);
      } else {
        header.append(meta, iconXLogo());
      }
      contentCol.appendChild(header);
    } else {
      const header = el("div", "th-header");
      const meta = el("div", "th-meta");
      const displayName = String(post.author || post.handle || "unknown").replace(/^@/, "");
      const nameLink = externalLink(authorUrl, "author-link th-name", post.handle || `Open ${displayName} on Threads`);
      if (nameLink) {
        nameLink.textContent = displayName;
        meta.appendChild(nameLink);
      } else {
        const nameEl = el("span", "th-name", displayName);
        if (post.handle) nameEl.title = post.handle;
        meta.appendChild(nameEl);
      }
      if (post.tag) {
        meta.appendChild(el("span", "th-chevron", "›"));
        meta.appendChild(el("span", "th-tag", post.tag));
      }
      if (post.age) {
        const ageLink = externalLink(postUrl, "age age-link th-age", post.createdAt || "Open post on Threads");
        if (ageLink) {
          ageLink.textContent = post.age;
          meta.appendChild(ageLink);
        } else {
          const ageEl = el("span", "age th-age", post.age);
          if (post.createdAt) ageEl.title = post.createdAt;
          meta.appendChild(ageEl);
        }
      }
      if (post.threadPart) {
        meta.appendChild(el("span", "th-part", post.threadPart));
      }
      const logoLink = externalLink(postUrl, "logo-link", "Open on Threads");
      if (logoLink) {
        logoLink.appendChild(iconThreadsLogo());
        header.append(meta, logoLink);
      } else {
        header.append(meta, iconThreadsLogo());
      }
      contentCol.appendChild(header);
    }

    if (post.text) {
      contentCol.appendChild(el("p", isX ? "x-text" : "th-text", post.text));
    }

    const { node: mediaImages, usedMedia } = buildMediaImages(post.images, post.source, post.media, postUrl);
    if (mediaImages) contentCol.appendChild(mediaImages);

    if (!usedMedia) {
      const mediaBadges = buildMediaBadges(post.media, post.source, postUrl);
      if (mediaBadges) contentCol.appendChild(mediaBadges);
    }

    if (isX && post.card) {
      const linkCard = buildLinkCard(post.card);
      if (linkCard) contentCol.appendChild(linkCard);
    }

    if (post.quoted && typeof post.quoted === "object") {
      const q = el("div", isX ? "x-quoted" : "th-quoted");
      const qh = el("div", isX ? "x-quoted-header" : "th-quoted-header");
      const qAuthorUrl = profileUrl(post.source, post.quoted.handle);
      const qUrl = safeUrl(post.quoted.url) || qAuthorUrl || postUrl;
      const qAvatarNode = makeAvatarNode(
        post.quoted.avatar,
        post.quoted.author || post.quoted.handle,
        "avatar mini-avatar",
        "avatar-fallback mini-avatar"
      );
      const qAvatarLink = externalLink(qAuthorUrl, "avatar-link", `Open ${post.quoted.handle || ""} on ${siteName}`);
      if (qAvatarLink) {
        qAvatarLink.appendChild(qAvatarNode);
        qh.appendChild(qAvatarLink);
      } else {
        qh.appendChild(qAvatarNode);
      }
      const qDisplayName = isX
        ? (post.quoted.author || post.quoted.handle || "")
        : String(post.quoted.author || post.quoted.handle || "").replace(/^@/, "");
      const qNameLink = externalLink(qAuthorUrl, "author-link", `Open ${post.quoted.handle || qDisplayName} on ${siteName}`);
      if (qNameLink) {
        qNameLink.appendChild(el("strong", null, qDisplayName));
        qh.appendChild(qNameLink);
      } else {
        qh.appendChild(el("strong", null, qDisplayName));
      }
      if (isX && post.quoted.handle && post.quoted.author !== post.quoted.handle) {
        const qHandleLink = externalLink(qAuthorUrl, "author-link x-handle", `Open ${post.quoted.handle} on X`);
        if (qHandleLink) {
          qHandleLink.textContent = post.quoted.handle;
          qh.appendChild(qHandleLink);
        } else {
          qh.appendChild(el("span", "x-handle", post.quoted.handle));
        }
      }
      if (post.quoted.age) {
        const ageText = isX ? `· ${post.quoted.age}` : post.quoted.age;
        const qLink = externalLink(qUrl, "age quoted-link", post.quoted.createdAt || `Open quoted post on ${siteName}`);
        if (qLink) {
          qLink.textContent = ageText;
          qh.appendChild(qLink);
        } else {
          const qAge = el("span", "age", ageText);
          if (post.quoted.createdAt) qAge.title = post.quoted.createdAt;
          qh.appendChild(qAge);
        }
      } else if (qUrl) {
        const qLink = externalLink(qUrl, "age quoted-link", "Open quoted post");
        if (qLink) {
          qLink.textContent = "↗";
          qh.appendChild(qLink);
        }
      }
      q.append(qh);
      if (post.quoted.text) q.appendChild(el("p", isX ? "x-quoted-text" : "th-quoted-text", post.quoted.text));
      if (Array.isArray(post.quoted.images) && post.quoted.images.length) {
        const qImgs = post.quoted.images.slice(0, 4).filter((o) => safeUrl(o && o.src));
        if (qImgs.length) {
          const qGrid = el("div", `quoted-media count-${qImgs.length}`);
          for (const imgObj of qImgs) {
            qGrid.appendChild(wrapMediaImage(imgObj, qUrl, `Open quoted media on ${siteName}`));
          }
          q.appendChild(qGrid);
        }
      }
      contentCol.appendChild(q);
    }

    contentCol.appendChild(renderStats(post));
    row.append(avatarCol, contentCol);
    card.appendChild(row);
    return card;
  }

  function patchCardInPlace(post, force = false) {
    const cards = els.feedList.querySelectorAll(".card");
    for (const card of cards) {
      if (card.dataset.postId !== post.id) continue;
      if (post.url) card.dataset.postUrl = post.url;
      const inFlightLike = !force && pendingLikes.has(post.id);
      if (!inFlightLike && card.dataset.richSig !== richSignature(post)) {
        const wasFocused = card.classList.contains("focused");
        const replacement = buildCard(post);
        if (wasFocused) replacement.classList.add("focused");
        seenObserver.unobserve(card);
        card.replaceWith(replacement);
        observeCardForSeen(replacement);
        return true;
      }
      const mergedPost = { ...post, url: post.url || card.dataset.postUrl || null };
      if (!inFlightLike) {
        const oldStats = card.querySelector(".stats");
        if (oldStats) {
          const nextStats = renderStats(mergedPost);
          nextStats.classList.add("stats-flash");
          oldStats.replaceWith(nextStats);
          window.setTimeout(() => nextStats.classList.remove("stats-flash"), 900);
        }
      }
      const ageEl = card.querySelector(".age");
      if (ageEl && post.age) {
        ageEl.textContent = post.source === "x" ? `· ${post.age}` : post.age;
      }
      return true;
    }
    return false;
  }

  function updateNewPostsPill() {
    const n = state.pendingNewPosts.length;
    if (n === 0) {
      els.newPostsPill.classList.add("hidden");
      return;
    }
    els.newPostsPill.textContent = `↑ ${n} new post${n === 1 ? "" : "s"}`;
    els.newPostsPill.classList.remove("hidden");
  }

  function interleavePostsBySource(posts, maxStreak = 2) {
    if (posts.length <= 2) return posts;
    const buckets = new Map();
    for (const post of posts) {
      const key = post.source || "unknown";
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(post);
    }
    if (buckets.size <= 1) return posts;

    const sources = [...buckets.keys()];
    const idx = new Map(sources.map((s) => [s, 0]));
    const out = [];
    let lastSource = null;
    let streak = 0;

    while (out.length < posts.length) {
      const available = sources.filter((s) => idx.get(s) < buckets.get(s).length);
      if (!available.length) break;
      const candidates =
        lastSource && streak >= maxStreak && available.length > 1
          ? available.filter((s) => s !== lastSource)
          : available;
      // Prefer whichever candidate's head appeared earliest in the original list
      let pick = candidates[0];
      for (let i = 1; i < candidates.length; i += 1) {
        const s = candidates[i];
        const a = buckets.get(pick)[idx.get(pick)];
        const b = buckets.get(s)[idx.get(s)];
        if (posts.indexOf(b) < posts.indexOf(a)) pick = s;
      }
      out.push(buckets.get(pick)[idx.get(pick)]);
      idx.set(pick, idx.get(pick) + 1);
      if (pick === lastSource) streak += 1;
      else {
        lastSource = pick;
        streak = 1;
      }
    }
    return out;
  }

  function flushPendingNewPosts({ scrollTop = true } = {}) {
    if (!state.pendingNewPosts.length) return;
    const empty = els.feedList.querySelector(".empty");
    if (empty) empty.remove();

    const ordered =
      state.source === "all" ? interleavePostsBySource(state.pendingNewPosts, 2) : state.pendingNewPosts;
    const frag = document.createDocumentFragment();
    const addedCards = [];
    for (const post of ordered) {
      if (state.renderedIds.has(post.id) || !matchesFilter(post)) continue;
      if (!state.showSeen && !state.q && (post.seenAt || state.seenIds.has(post.id))) continue;
      state.renderedIds.add(post.id);
      const card = buildCard(post, { fresh: true });
      addedCards.push(card);
      frag.appendChild(card);
    }
    els.feedList.prepend(frag);
    for (const card of addedCards) observeCardForSeen(card);
    state.total += addedCards.length;
    state.pendingNewPosts = [];
    updateNewPostsPill();
    if (scrollTop) window.scrollTo({ top: 0, behavior: "smooth" });
    updateSentinel();
  }

  function updateSentinel() {
    if (state.loadingPage) {
      els.sentinelText.textContent = "Loading posts…";
      els.loadOlderBtn.classList.add("hidden");
      return;
    }
    if (state.loadingOlder) {
      const label = state.source === "x" ? "X" : state.source === "threads" ? "Threads" : "X & Threads";
      els.sentinelText.textContent = `Scrolling warm ${label} tab${state.source === "all" ? "s" : ""} for older posts…`;
      els.loadOlderBtn.disabled = true;
      els.loadOlderBtn.classList.remove("hidden");
      return;
    }
    els.loadOlderBtn.disabled = false;
    const unseenOnly = !state.showSeen && !state.q;
    if (state.hasMore) {
      els.sentinelText.textContent = unseenOnly
        ? `Loaded ${state.renderedIds.size} new — scroll for more`
        : `Loaded ${state.renderedIds.size} of ${state.total} — scroll for more`;
      els.loadOlderBtn.classList.add("hidden");
      return;
    }
    if (unseenOnly && state.renderedIds.size === 0) {
      els.sentinelText.textContent = "";
      els.loadOlderBtn.classList.add("hidden");
      return;
    }
    const count = unseenOnly ? state.renderedIds.size : state.total;
    els.sentinelText.textContent =
      count > 0
        ? unseenOnly
          ? `Showing ${count} new post${count === 1 ? "" : "s"}.`
          : `Showing all ${count} cached posts.`
        : "No matching posts.";
    els.loadOlderBtn.classList.remove("hidden");
  }

  function buildEmptyState() {
    const unseenOnly = !state.showSeen && !state.q;
    const box = el("div", "empty");
    box.appendChild(
      el(
        "p",
        null,
        unseenOnly
          ? "You're all caught up — no new posts right now."
          : "No posts match this filter yet. Try clearing search or clicking Refresh."
      )
    );
    if (unseenOnly) {
      const actions = el("div", "empty-actions");
      const refreshBtn = el("button", "btn-ghost", "Refresh");
      refreshBtn.type = "button";
      refreshBtn.addEventListener("click", () => {
        triggerRefresh(state.source === "all" ? "both" : state.source, { reload: true });
      });
      const showBtn = el("button", "btn-ghost", "Show seen posts");
      showBtn.type = "button";
      showBtn.addEventListener("click", () => setShowSeen(true));
      actions.append(refreshBtn, showBtn);
      box.appendChild(actions);
    }
    return box;
  }

  async function loadPage({ reset = false } = {}) {
    if (state.loadingPage) return;
    if (reset) {
      clearViewTimers();
      await flushSeenNow();
    }
    state.loadingPage = true;
    if (reset) {
      seenObserver.disconnect();
      state.nextCursor = null;
      state.renderedIds.clear();
      state.pendingNewPosts = [];
      state.focusedIndex = -1;
      els.feedList.textContent = "";
      updateNewPostsPill();
    }
    updateSentinel();

    try {
      const seenParam = state.showSeen || state.q ? "all" : "unseen";
      const params = new URLSearchParams({
        source: state.source,
        feed: state.feed,
        seen: seenParam,
        q: state.q,
        limit: String(PAGE_SIZE),
      });
      if (!reset && state.nextCursor) params.set("before", state.nextCursor);
      const res = await fetch(`/api/feed?${params}`);
      const data = await res.json();
      renderStatus(data.status);

      const items = Array.isArray(data.items) ? data.items : [];
      if (reset && items.length === 0) {
        els.feedList.appendChild(buildEmptyState());
      } else {
        const frag = document.createDocumentFragment();
        const addedCards = [];
        for (const post of items) {
          if (state.renderedIds.has(post.id)) continue;
          state.renderedIds.add(post.id);
          const card = buildCard(post);
          addedCards.push(card);
          frag.appendChild(card);
        }
        els.feedList.appendChild(frag);
        for (const card of addedCards) observeCardForSeen(card);
      }

      state.nextCursor = data.nextCursor || null;
      state.total = Number(data.total || 0);
      state.hasMore = Boolean(data.hasMore);
    } catch (err) {
      els.alertBanner.textContent = `Failed to load feed: ${err.message}`;
      els.alertBanner.classList.remove("hidden");
    } finally {
      state.loadingPage = false;
      updateSentinel();
    }
  }

  function setShowSeen(next) {
    state.showSeen = Boolean(next);
    try {
      window.localStorage.setItem(SHOW_SEEN_KEY, state.showSeen ? "1" : "0");
    } catch {
      // ignore storage errors
    }
    syncShowSeenUi();
    if (state.lastStatus) renderStatus(state.lastStatus);
    void loadPage({ reset: true });
  }

  async function markAllSeen() {
    clearViewTimers();
    state.pendingSeenIds.clear();
    try {
      const res = await fetch("/api/seen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true, source: state.source, feed: state.feed }),
      });
      const data = await res.json();
      if (data.status) renderStatus(data.status);
      for (const id of state.renderedIds) state.seenIds.add(id);
      if (!state.showSeen) {
        await loadPage({ reset: true });
      } else {
        for (const card of els.feedList.querySelectorAll(".card")) {
          card.classList.add("is-seen");
        }
      }
    } catch (err) {
      showTransientError(`Failed to mark posts as seen: ${err.message}`);
    }
  }

  async function triggerRefresh(source = "both", { reload = true } = {}) {
    clearViewTimers();
    await flushSeenNow();
    state.reloadAfterRefresh = true;
    try {
      const res = await fetch("/api/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, reload }),
      });
      const data = await res.json();
      renderStatus(data.status);
      if (!data.started && !(data.status && data.status.refreshing)) {
        state.reloadAfterRefresh = false;
        finishPullRefresh();
        await loadPage({ reset: true });
      }
    } catch (err) {
      state.reloadAfterRefresh = false;
      finishPullRefresh();
      els.alertBanner.textContent = `Refresh failed: ${err.message}`;
      els.alertBanner.classList.remove("hidden");
    }
  }

  async function loadOlder() {
    if (state.loadingOlder) return;
    state.loadingOlder = true;
    updateSentinel();
    try {
      const reqSource = state.source === "all" ? "both" : state.source;
      const res = await fetch("/api/more", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: reqSource, feed: state.feed }),
      });
      const data = await res.json();
      if (data.status) renderStatus(data.status);
      if (!data.ok && data.error) {
        els.sentinelText.textContent = `Could not scroll older posts: ${data.error}`;
      } else if (Array.isArray(data.posts) && data.posts.length) {
        const frag = document.createDocumentFragment();
        const addedCards = [];
        for (const post of data.posts) {
          if (state.renderedIds.has(post.id) || !matchesFilter(post)) continue;
          if (!state.showSeen && !state.q && (post.seenAt || state.seenIds.has(post.id))) continue;
          state.renderedIds.add(post.id);
          const card = buildCard(post, { fresh: true });
          addedCards.push(card);
          frag.appendChild(card);
        }
        els.feedList.appendChild(frag);
        for (const card of addedCards) observeCardForSeen(card);
        state.total += addedCards.length;
      } else {
        els.sentinelText.textContent = "No additional older posts loaded on that scroll.";
      }
    } catch (err) {
      els.alertBanner.textContent = `Scroll more failed: ${err.message}`;
      els.alertBanner.classList.remove("hidden");
    } finally {
      state.loadingOlder = false;
      updateSentinel();
    }
  }

  function connectSSE() {
    if (state.evtSource) state.evtSource.close();
    const es = new EventSource("/api/events");
    state.evtSource = es;

    es.onopen = () => {
      els.livePill.classList.add("connected");
      els.livePill.classList.remove("offline");
      els.liveLabel.textContent = "Live";
    };
    es.onerror = () => {
      els.livePill.classList.remove("connected");
      els.livePill.classList.add("offline");
      els.liveLabel.textContent = "Reconnecting";
    };
    es.addEventListener("status", (ev) => {
      try {
        renderStatus(JSON.parse(ev.data));
      } catch {
        // ignore
      }
    });
    es.addEventListener("new_posts", (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        const incoming = (payload.posts || []).filter(
          (p) =>
            !p.seenAt &&
            !state.seenIds.has(p.id) &&
            !state.renderedIds.has(p.id) &&
            !state.pendingNewPosts.some((x) => x.id === p.id) &&
            matchesFilter(p)
        );
        if (!incoming.length) return;
        state.pendingNewPosts = [...incoming, ...state.pendingNewPosts];
        if (window.scrollY < 40) {
          flushPendingNewPosts({ scrollTop: false });
        } else {
          updateNewPostsPill();
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener("older_posts", (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        const incoming = (payload.posts || []).filter(
          (p) =>
            !state.renderedIds.has(p.id) &&
            matchesFilter(p) &&
            (state.showSeen || state.q || (!p.seenAt && !state.seenIds.has(p.id)))
        );
        if (!incoming.length) return;
        const frag = document.createDocumentFragment();
        const addedCards = [];
        for (const p of incoming) {
          state.renderedIds.add(p.id);
          const card = buildCard(p, { fresh: true });
          addedCards.push(card);
          frag.appendChild(card);
        }
        els.feedList.appendChild(frag);
        for (const card of addedCards) observeCardForSeen(card);
        updateSentinel();
      } catch {
        // ignore
      }
    });
    es.addEventListener("posts_seen", (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (Array.isArray(payload.ids)) {
          const idSet = new Set(payload.ids);
          for (const id of idSet) state.seenIds.add(id);
          for (const card of els.feedList.querySelectorAll(".card")) {
            if (idSet.has(card.dataset.postId)) card.classList.add("is-seen");
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener("updated_posts", (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        for (const post of payload.posts || []) {
          patchCardInPlace(post);
        }
      } catch {
        // ignore
      }
    });
  }

  function focusCard(nextIdx) {
    const cards = [...els.feedList.querySelectorAll(".card")];
    if (!cards.length) return;
    cards.forEach((c) => c.classList.remove("focused"));
    state.focusedIndex = Math.max(0, Math.min(cards.length - 1, nextIdx));
    const card = cards[state.focusedIndex];
    card.classList.add("focused");
    queueSeen(card.dataset.postId, card);
    card.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // Controls
  document.querySelectorAll("[data-source]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-source]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.source = btn.dataset.source;
      loadPage({ reset: true });
    });
  });

  document.querySelectorAll("[data-feed]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-feed]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.feed = btn.dataset.feed;
      loadPage({ reset: true });
    });
  });

  let searchTimer = null;
  function syncSearchBoxState() {
    if (els.searchBox) {
      els.searchBox.classList.toggle("has-value", Boolean(els.searchInput.value.trim()));
    }
  }
  function openSearch() {
    if (els.topbarInner) els.topbarInner.classList.add("search-open");
    els.searchInput.focus();
  }
  function closeSearch({ clear = false } = {}) {
    if (clear && els.searchInput.value) {
      els.searchInput.value = "";
      state.q = "";
      loadPage({ reset: true });
    }
    syncSearchBoxState();
    if (els.topbarInner) els.topbarInner.classList.remove("search-open");
  }

  if (els.brandLink) {
    els.brandLink.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (state.pendingNewPosts.length) {
        flushPendingNewPosts({ scrollTop: true });
      } else {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    });
  }

  if (els.searchToggleBtn) {
    els.searchToggleBtn.addEventListener("click", openSearch);
  }
  if (els.searchCloseBtn) {
    els.searchCloseBtn.addEventListener("click", () => {
      els.searchInput.blur();
      closeSearch({ clear: true });
    });
  }

  els.searchInput.addEventListener("input", () => {
    syncSearchBoxState();
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.q = els.searchInput.value.trim();
      loadPage({ reset: true });
    }, 160);
  });
  els.searchInput.addEventListener("blur", () => {
    if (!els.searchInput.value.trim()) {
      window.setTimeout(() => {
        if (document.activeElement !== els.searchInput && !els.searchInput.value.trim()) {
          closeSearch();
        }
      }, 120);
    }
  });

  els.refreshBtn.addEventListener("click", () => {
    triggerRefresh(state.source === "all" ? "both" : state.source, { reload: true });
  });
  els.newPostsPill.addEventListener("click", () => flushPendingNewPosts({ scrollTop: true }));
  els.loadOlderBtn.addEventListener("click", loadOlder);
  if (els.showSeenToggle) {
    els.showSeenToggle.addEventListener("change", () => setShowSeen(els.showSeenToggle.checked));
  }
  if (els.markAllSeenBtn) {
    els.markAllSeenBtn.addEventListener("click", () => void markAllSeen());
  }

  const SCROLL_TOP_SHOW_Y = 320;
  function updateScrollTopBtn() {
    if (!els.scrollTopBtn) return;
    const visible = window.scrollY > SCROLL_TOP_SHOW_Y;
    els.scrollTopBtn.classList.toggle("visible", visible);
    els.scrollTopBtn.setAttribute("aria-hidden", visible ? "false" : "true");
    els.scrollTopBtn.tabIndex = visible ? 0 : -1;
  }
  if (els.scrollTopBtn) {
    els.scrollTopBtn.addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushSeenNow({ beacon: true });
  });
  window.addEventListener("pagehide", () => {
    void flushSeenNow({ beacon: true });
  });

  // Overscroll top -> pull / refresh (touch drag & desktop wheel/trackpad overscroll)
  const PULL_THRESHOLD = 64;
  const PULL_MAX = 96;
  const PULL_HOLD = 44;
  const PULL_COOLDOWN_MS = 2_500;
  const WHEEL_TRIGGER = 105;
  const TOP_SETTLE_MS = 160;

  const pull = {
    touchActive: false,
    touchDragging: false,
    startX: 0,
    startY: 0,
    dist: 0,
    wheelAcc: 0,
    wheelDecayTimer: null,
    activeRefresh: false,
    lastTriggeredAt: 0,
    atTopSince: window.scrollY <= 0 ? Date.now() : 0,
  };

  function renderPullIndicator(height, { dragging = false, ready = false, refreshing = false, label = "Pull to refresh" } = {}) {
    if (!els.pullIndicator) return;
    els.pullIndicator.classList.toggle("dragging", dragging);
    els.pullIndicator.classList.toggle("ready", ready);
    els.pullIndicator.classList.toggle("refreshing", refreshing);
    els.pullIndicator.style.height = `${Math.round(height)}px`;
    els.pullIndicator.style.opacity = height > 4 ? String(Math.min(1, height / 36)) : "0";
    if (els.pullLabel) els.pullLabel.textContent = label;
    if (els.pullIcon && !refreshing) {
      const deg = Math.min(360, (height / PULL_THRESHOLD) * 240);
      els.pullIcon.style.transform = `rotate(${deg}deg)`;
    } else if (els.pullIcon) {
      els.pullIcon.style.transform = "";
    }
  }

  function resetPullVisual() {
    pull.dist = 0;
    pull.wheelAcc = 0;
    if (pull.wheelDecayTimer) {
      window.clearTimeout(pull.wheelDecayTimer);
      pull.wheelDecayTimer = null;
    }
    if (!pull.activeRefresh) {
      renderPullIndicator(0);
    }
  }

  function finishPullRefresh() {
    if (!pull.activeRefresh) return;
    pull.activeRefresh = false;
    resetPullVisual();
  }

  function startPullRefresh() {
    const now = Date.now();
    if (state.refreshing || pull.activeRefresh || now - pull.lastTriggeredAt < PULL_COOLDOWN_MS) {
      resetPullVisual();
      return;
    }
    pull.lastTriggeredAt = now;
    pull.activeRefresh = true;
    pull.dist = 0;
    pull.wheelAcc = 0;
    if (pull.wheelDecayTimer) {
      window.clearTimeout(pull.wheelDecayTimer);
      pull.wheelDecayTimer = null;
    }
    renderPullIndicator(PULL_HOLD, { refreshing: true, label: "Refreshing…" });
    void triggerRefresh(state.source === "all" ? "both" : state.source, { reload: true });
  }

  window.addEventListener(
    "scroll",
    () => {
      updateScrollTopBtn();
      if (window.scrollY > 0) {
        pull.atTopSince = 0;
        if (!pull.activeRefresh && (pull.dist > 0 || pull.wheelAcc > 0)) {
          pull.touchActive = false;
          pull.touchDragging = false;
          resetPullVisual();
        }
      } else if (pull.atTopSince === 0) {
        pull.atTopSince = Date.now();
      }
    },
    { passive: true }
  );

  // Touch pull-to-refresh
  window.addEventListener(
    "touchstart",
    (ev) => {
      if (pull.activeRefresh || state.refreshing) return;
      if (ev.touches.length !== 1 || window.scrollY > 0) return;
      const t = ev.target;
      if (t && t.closest && t.closest("input, textarea, select")) return;
      pull.touchActive = true;
      pull.touchDragging = false;
      pull.startX = ev.touches[0].clientX;
      pull.startY = ev.touches[0].clientY;
      pull.dist = 0;
    },
    { passive: true }
  );

  window.addEventListener(
    "touchmove",
    (ev) => {
      if (!pull.touchActive || ev.touches.length !== 1) return;
      if (window.scrollY > 0) {
        pull.touchActive = false;
        pull.touchDragging = false;
        resetPullVisual();
        return;
      }
      const dx = Math.abs(ev.touches[0].clientX - pull.startX);
      const dy = ev.touches[0].clientY - pull.startY;
      if (!pull.touchDragging) {
        if (dy <= 6 || dx > dy) {
          if (dx > 10 || dy < -6) pull.touchActive = false;
          return;
        }
        pull.touchDragging = true;
      }
      if (dy <= 0) {
        pull.dist = 0;
        renderPullIndicator(0, { dragging: true });
        return;
      }
      ev.preventDefault();
      pull.dist = PULL_MAX * (1 - Math.exp(-dy / 145));
      const ready = pull.dist >= PULL_THRESHOLD;
      renderPullIndicator(pull.dist, {
        dragging: true,
        ready,
        label: ready ? "Release to refresh" : "Pull to refresh",
      });
    },
    { passive: false }
  );

  function endTouchPull() {
    if (!pull.touchActive) return;
    const triggered = pull.touchDragging && pull.dist >= PULL_THRESHOLD;
    pull.touchActive = false;
    pull.touchDragging = false;
    if (triggered) {
      startPullRefresh();
    } else {
      resetPullVisual();
    }
  }
  window.addEventListener("touchend", endTouchPull, { passive: true });
  window.addEventListener("touchcancel", endTouchPull, { passive: true });

  // Desktop wheel / trackpad top overscroll
  window.addEventListener(
    "wheel",
    (ev) => {
      if (pull.activeRefresh || state.refreshing || ev.ctrlKey) return;
      if (window.scrollY > 0 || ev.deltaY >= 0 || Math.abs(ev.deltaX) >= Math.abs(ev.deltaY)) {
        if (pull.wheelAcc > 0) resetPullVisual();
        return;
      }
      // Ignore inertial scroll right after arriving at the top
      if (!pull.atTopSince || Date.now() - pull.atTopSince < TOP_SETTLE_MS) return;
      if (Date.now() - pull.lastTriggeredAt < PULL_COOLDOWN_MS) return;
      const target = ev.target;
      if (target && target.closest && target.closest("input, textarea, select")) return;

      pull.wheelAcc = Math.min(WHEEL_TRIGGER, pull.wheelAcc + Math.min(38, -ev.deltaY * 0.4));
      const height = (pull.wheelAcc / WHEEL_TRIGGER) * PULL_THRESHOLD;
      const ready = pull.wheelAcc >= WHEEL_TRIGGER;
      renderPullIndicator(height, {
        dragging: true,
        ready,
        label: ready ? "Refreshing…" : "Scroll up again to refresh",
      });

      if (ready) {
        startPullRefresh();
        return;
      }
      if (pull.wheelDecayTimer) window.clearTimeout(pull.wheelDecayTimer);
      pull.wheelDecayTimer = window.setTimeout(() => {
        pull.wheelDecayTimer = null;
        resetPullVisual();
      }, 320);
    },
    { passive: true }
  );

  // Keyboard shortcuts
  document.addEventListener("keydown", (ev) => {
    const tag = (ev.target && ev.target.tagName) || "";
    const inInput = tag === "INPUT" || tag === "TEXTAREA";
    if (ev.key === "Escape") {
      if (inInput) {
        els.searchInput.blur();
        closeSearch({ clear: Boolean(els.searchInput.value) });
      } else if (els.topbarInner && els.topbarInner.classList.contains("search-open")) {
        closeSearch({ clear: false });
      }
      return;
    }
    if (inInput) return;
    if (ev.key === "/") {
      ev.preventDefault();
      openSearch();
    } else if (ev.key === "j") {
      focusCard(state.focusedIndex + 1);
    } else if (ev.key === "k") {
      focusCard(state.focusedIndex - 1);
    } else if (ev.key === "r") {
      triggerRefresh(state.source === "all" ? "both" : state.source, { reload: true });
    }
  });

  // Infinite scroll sentinel
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      if (state.hasMore && !state.loadingPage) {
        loadPage({ reset: false });
      } else if (
        !state.hasMore &&
        !state.loadingOlder &&
        state.renderedIds.size > 0 &&
        els.autoOlderToggle.checked &&
        Date.now() - state.lastAutoOlder > AUTO_OLDER_COOLDOWN_MS
      ) {
        state.lastAutoOlder = Date.now();
        loadOlder();
      }
    },
    { rootMargin: "260px 0px" }
  );
  observer.observe(els.sentinel);

  // Boot
  updateScrollTopBtn();
  loadPage({ reset: true });
  connectSSE();
})();
