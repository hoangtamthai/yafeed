(() => {
  const PAGE_SIZE = 20;
  const AUTO_OLDER_COOLDOWN_MS = 8_000;

  const state = {
    source: "all",
    feed: "all",
    q: "",
    nextCursor: null,
    total: 0,
    hasMore: false,
    loadingPage: false,
    loadingOlder: false,
    refreshing: false,
    lastAutoOlder: 0,
    renderedIds: new Set(),
    pendingNewPosts: [],
    focusedIndex: -1,
    evtSource: null,
  };

  const els = {
    livePill: document.getElementById("live-pill"),
    liveLabel: document.getElementById("live-label"),
    statusLine: document.getElementById("status-line"),
    refreshBtn: document.getElementById("refresh-btn"),
    searchInput: document.getElementById("search-input"),
    countAll: document.getElementById("count-all"),
    countX: document.getElementById("count-x"),
    countThreads: document.getElementById("count-threads"),
    newPostsPill: document.getElementById("new-posts-pill"),
    alertBanner: document.getElementById("alert-banner"),
    feedList: document.getElementById("feed-list"),
    sentinel: document.getElementById("sentinel"),
    sentinelText: document.getElementById("sentinel-text"),
    loadOlderBtn: document.getElementById("load-older-btn"),
    sourcesPanel: document.getElementById("sources-panel"),
    newsPanel: document.getElementById("news-panel"),
    newsList: document.getElementById("news-list"),
    autoOlderToggle: document.getElementById("auto-older-toggle"),
  };

  function safeUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
    } catch {
      return null;
    }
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
    const counts = status.counts || {};
    els.countAll.textContent = counts.all ?? 0;
    els.countX.textContent = counts.x ?? 0;
    els.countThreads.textContent = counts.threads ?? 0;

    state.refreshing = Boolean(status.refreshing);
    els.refreshBtn.disabled = state.refreshing;
    els.refreshBtn.textContent = state.refreshing ? "Pulling…" : "Refresh";

    if (state.refreshing) {
      els.statusLine.textContent = `Pulling ${status.refreshSource || "both"} via sq…`;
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
          if (info.durationMs !== undefined) detailText += ` · ${info.durationMs}ms`;
          if (info.account) detailText += ` · ${info.account}`;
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
        els.newsList.appendChild(el("li", null, headline));
      }
    } else {
      els.newsPanel.classList.add("hidden");
    }
  }

  function renderStats(stats, source) {
    const wrap = el("div", "stats");
    if (!stats || typeof stats !== "object") return wrap;
    if (source === "x") {
      if (stats.replies !== undefined) wrap.appendChild(el("span", null, `↩ ${stats.replies}`));
      if (stats.reposts !== undefined) wrap.appendChild(el("span", null, `↻ ${stats.reposts}`));
      if (stats.likes !== undefined) wrap.appendChild(el("span", null, `♥ ${stats.likes}`));
      if (Array.isArray(stats.raw)) wrap.appendChild(el("span", null, stats.raw.join(" · ")));
    } else {
      if (stats.likes !== undefined) wrap.appendChild(el("span", null, `♥ ${stats.likes}`));
      if (stats.replies !== undefined) wrap.appendChild(el("span", null, `↩ ${stats.replies}`));
      if (stats.reposts !== undefined) wrap.appendChild(el("span", null, `↻ ${stats.reposts}`));
      if (Array.isArray(stats.counts)) wrap.appendChild(el("span", null, stats.counts.join(" · ")));
    }
    return wrap;
  }

  function buildCard(post, { fresh = false } = {}) {
    const card = el("article", fresh ? "card fresh" : "card");
    card.dataset.postId = post.id;

    if (post.reposted) {
      card.appendChild(el("div", "card-meta-top", post.reposted));
    }

    const header = el("div", "card-header");
    const authorWrap = el("div", "author-wrap");

    const avatarUrl = safeUrl(post.avatar);
    if (avatarUrl) {
      const img = document.createElement("img");
      img.className = "avatar";
      img.src = avatarUrl;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      authorWrap.appendChild(img);
    } else {
      const initial = String(post.author || post.handle || "?").replace(/^@/, "").charAt(0).toUpperCase() || "?";
      authorWrap.appendChild(el("div", "avatar-fallback", initial));
    }

    const authorGroup = el("div", "author-group");
    authorGroup.appendChild(el("span", "author-name", post.author || post.handle || "Unknown"));
    if (post.handle && post.author !== post.handle) {
      authorGroup.appendChild(el("span", "handle", post.handle));
    }
    const ageEl = el("span", "age", post.age ? `· ${post.age}` : "");
    if (post.createdAt) ageEl.title = post.createdAt;
    authorGroup.appendChild(ageEl);
    authorWrap.appendChild(authorGroup);

    const pills = el("div", "pills");
    if (post.tag) pills.appendChild(el("span", "pill pill-subtle", post.tag));
    if (post.threadPart) pills.appendChild(el("span", "pill pill-subtle", post.threadPart));
    if (post.feed === "following") pills.appendChild(el("span", "pill pill-subtle", "Following"));
    const isX = post.source === "x";
    pills.appendChild(el("span", `pill ${isX ? "pill-x" : "pill-threads"}`, isX ? "X" : "Threads"));

    header.append(authorWrap, pills);
    card.appendChild(header);

    if (post.text) {
      card.appendChild(el("p", "card-text", post.text));
    }

    if (Array.isArray(post.images) && post.images.length) {
      const grid = el("div", "image-grid");
      for (const imgObj of post.images.slice(0, 4)) {
        const src = safeUrl(imgObj && imgObj.src);
        if (!src) continue;
        const img = document.createElement("img");
        img.src = src;
        img.alt = (imgObj && imgObj.alt) || "";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        grid.appendChild(img);
      }
      if (grid.children.length) card.appendChild(grid);
    }

    if (Array.isArray(post.media) && post.media.length) {
      card.appendChild(el("div", "card-meta-top", `Media: ${post.media.join(" · ")}`));
    }

    if (post.quoted && typeof post.quoted === "object") {
      const q = el("div", "quoted");
      const qh = el("div", "quoted-header");
      qh.appendChild(el("strong", null, post.quoted.author || post.quoted.handle || ""));
      if (post.quoted.handle) qh.appendChild(el("span", "handle", post.quoted.handle));
      if (post.quoted.age) qh.appendChild(el("span", "age", `· ${post.quoted.age}`));
      q.append(qh, el("p", "quoted-text", post.quoted.text || ""));
      card.appendChild(q);
    }

    const footer = el("div", "card-footer");
    footer.appendChild(renderStats(post.stats, post.source));

    const url = safeUrl(post.url);
    if (url) {
      const link = el("a", "card-link", "Open post ↗");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      footer.appendChild(link);
    }
    card.appendChild(footer);
    return card;
  }

  function patchCardInPlace(post) {
    const cards = els.feedList.querySelectorAll(".card");
    for (const card of cards) {
      if (card.dataset.postId !== post.id) continue;
      const oldStats = card.querySelector(".stats");
      if (oldStats) {
        const nextStats = renderStats(post.stats, post.source);
        nextStats.classList.add("stats-flash");
        oldStats.replaceWith(nextStats);
        window.setTimeout(() => nextStats.classList.remove("stats-flash"), 900);
      }
      const ageEl = card.querySelector(".age");
      if (ageEl && post.age) ageEl.textContent = `· ${post.age}`;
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

  function flushPendingNewPosts({ scrollTop = true } = {}) {
    if (!state.pendingNewPosts.length) return;
    const empty = els.feedList.querySelector(".empty");
    if (empty) empty.remove();

    const frag = document.createDocumentFragment();
    for (const post of state.pendingNewPosts) {
      if (state.renderedIds.has(post.id) || !matchesFilter(post)) continue;
      state.renderedIds.add(post.id);
      frag.appendChild(buildCard(post, { fresh: true }));
    }
    els.feedList.prepend(frag);
    state.total += state.pendingNewPosts.length;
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
      els.sentinelText.textContent = "Scrolling warm headless Threads tab for older posts…";
      els.loadOlderBtn.disabled = true;
      els.loadOlderBtn.classList.remove("hidden");
      return;
    }
    els.loadOlderBtn.disabled = false;
    if (state.hasMore) {
      els.sentinelText.textContent = `Loaded ${state.renderedIds.size} of ${state.total} — scroll for more`;
      els.loadOlderBtn.classList.add("hidden");
      return;
    }
    els.sentinelText.textContent =
      state.total > 0 ? `Showing all ${state.total} cached posts.` : "No matching posts.";
    if (state.source !== "x") {
      els.loadOlderBtn.classList.remove("hidden");
    } else {
      els.loadOlderBtn.classList.add("hidden");
    }
  }

  async function loadPage({ reset = false } = {}) {
    if (state.loadingPage) return;
    state.loadingPage = true;
    if (reset) {
      state.nextCursor = null;
      state.renderedIds.clear();
      state.pendingNewPosts = [];
      state.focusedIndex = -1;
      els.feedList.textContent = "";
      updateNewPostsPill();
    }
    updateSentinel();

    try {
      const params = new URLSearchParams({
        source: state.source,
        feed: state.feed,
        q: state.q,
        limit: String(PAGE_SIZE),
      });
      if (!reset && state.nextCursor) params.set("before", state.nextCursor);
      const res = await fetch(`/api/feed?${params}`);
      const data = await res.json();
      renderStatus(data.status);

      const items = Array.isArray(data.items) ? data.items : [];
      if (reset && items.length === 0) {
        els.feedList.appendChild(
          el("div", "empty", "No posts match this filter yet. Try clearing search or clicking Refresh.")
        );
      } else {
        const frag = document.createDocumentFragment();
        for (const post of items) {
          if (state.renderedIds.has(post.id)) continue;
          state.renderedIds.add(post.id);
          frag.appendChild(buildCard(post));
        }
        els.feedList.appendChild(frag);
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

  async function triggerRefresh(source = "both", { reload = true } = {}) {
    try {
      const res = await fetch("/api/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, reload }),
      });
      const data = await res.json();
      renderStatus(data.status);
    } catch (err) {
      els.alertBanner.textContent = `Refresh failed: ${err.message}`;
      els.alertBanner.classList.remove("hidden");
    }
  }

  async function loadOlderThreads() {
    if (state.loadingOlder || state.source === "x") return;
    state.loadingOlder = true;
    updateSentinel();
    try {
      const res = await fetch("/api/more", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "threads" }),
      });
      const data = await res.json();
      if (data.status) renderStatus(data.status);
      if (!data.ok && data.error) {
        els.sentinelText.textContent = `Could not scroll older Threads: ${data.error}`;
      } else if (Array.isArray(data.posts) && data.posts.length) {
        const frag = document.createDocumentFragment();
        for (const post of data.posts) {
          if (state.renderedIds.has(post.id) || !matchesFilter(post)) continue;
          state.renderedIds.add(post.id);
          frag.appendChild(buildCard(post, { fresh: true }));
        }
        els.feedList.appendChild(frag);
        state.total += data.posts.length;
      } else {
        els.sentinelText.textContent = "No additional older Threads posts loaded on that scroll.";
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
          (p) => !state.renderedIds.has(p.id) && !state.pendingNewPosts.some((x) => x.id === p.id) && matchesFilter(p)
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
        const incoming = (payload.posts || []).filter((p) => !state.renderedIds.has(p.id) && matchesFilter(p));
        if (!incoming.length) return;
        const frag = document.createDocumentFragment();
        for (const p of incoming) {
          state.renderedIds.add(p.id);
          frag.appendChild(buildCard(p, { fresh: true }));
        }
        els.feedList.appendChild(frag);
        updateSentinel();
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
  els.searchInput.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.q = els.searchInput.value.trim();
      loadPage({ reset: true });
    }, 160);
  });

  els.refreshBtn.addEventListener("click", () => {
    triggerRefresh(state.source === "all" ? "both" : state.source, { reload: true });
  });
  els.newPostsPill.addEventListener("click", () => flushPendingNewPosts({ scrollTop: true }));
  els.loadOlderBtn.addEventListener("click", loadOlderThreads);

  // Keyboard shortcuts
  document.addEventListener("keydown", (ev) => {
    const tag = (ev.target && ev.target.tagName) || "";
    const inInput = tag === "INPUT" || tag === "TEXTAREA";
    if (ev.key === "Escape") {
      if (inInput) {
        els.searchInput.blur();
        if (els.searchInput.value) {
          els.searchInput.value = "";
          state.q = "";
          loadPage({ reset: true });
        }
      }
      return;
    }
    if (inInput) return;
    if (ev.key === "/") {
      ev.preventDefault();
      els.searchInput.focus();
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
        state.source !== "x" &&
        els.autoOlderToggle.checked &&
        Date.now() - state.lastAutoOlder > AUTO_OLDER_COOLDOWN_MS
      ) {
        state.lastAutoOlder = Date.now();
        loadOlderThreads();
      }
    },
    { rootMargin: "260px 0px" }
  );
  observer.observe(els.sentinel);

  // Boot
  loadPage({ reset: true });
  connectSSE();
})();
