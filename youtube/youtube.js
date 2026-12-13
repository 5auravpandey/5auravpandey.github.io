/**
 * YouTube Hub Controller for sauravpandey.me/youtube
 * Supports parsing any YouTube video/shorts/live/playlist URL, official YouTube IFrame API
 * playback with iframe fallback, Up Next queue, Saved Library, Watch History, and JSON backup.
 */

(function () {
  "use strict";

  const STORAGE_KEY = "sp_youtube_hub_v1";
  const THEME_STORAGE_KEY = "portfolio_theme";
  const MAX_HISTORY = 60;

  const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const PLAYLIST_ID_RE = /^[a-zA-Z0-9_-]{10,64}$/;
  const RAW_PLAYLIST_RE = /^(PL|UU|FL|RD|OLAK5uy_|LL)[a-zA-Z0-9_-]{8,64}$/;

  const state = {
    current: null,
    queue: [],
    saved: [],
    history: [],
    activeSideTab: "queue",
    activeBrowseTab: "all",
    filterQuery: "",
    embedMode: "standard", // 'standard' | 'nocookie'
    autoNext: true,
    theater: false,
    ytPlayer: null,
    ytApiPromise: null,
    loadToken: 0
  };

  let toastTimer = null;

  function escapeHTML(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(message) {
    const el = document.getElementById("yt-toast");
    if (!el) return;
    el.textContent = message;
    el.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-visible"), 2600);
  }

  function parseTimestamp(raw) {
    if (!raw) return 0;
    const str = String(raw).trim();
    if (/^\d+$/.test(str)) {
      return Math.max(0, parseInt(str, 10));
    }
    const match = str.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i);
    if (!match) return 0;
    const hours = parseInt(match[1] || "0", 10);
    const mins = parseInt(match[2] || "0", 10);
    const secs = parseInt(match[3] || "0", 10);
    return Math.max(0, hours * 3600 + mins * 60 + secs);
  }

  /**
   * Parses any YouTube URL, short link, Shorts URL, Live URL, Embed URL, Playlist URL,
   * or raw Video/Playlist ID into a normalized descriptor.
   */
  function parseYouTubeInput(input) {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    // 1. Raw Video ID
    if (VIDEO_ID_RE.test(trimmed)) {
      return buildItem({ kind: "video", videoId: trimmed });
    }

    // 2. Raw Playlist ID
    if (RAW_PLAYLIST_RE.test(trimmed)) {
      return buildItem({ kind: "playlist", listId: trimmed });
    }

    // 3. URL parsing
    let candidate = trimmed;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
      if (/^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\//i.test(candidate)) {
        candidate = "https://" + candidate;
      } else {
        return null;
      }
    }

    let url;
    try {
      url = new URL(candidate);
    } catch (e) {
      return null;
    }

    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const allowedHosts = new Set([
      "youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtube-nocookie.com",
      "youtu.be"
    ]);
    if (!allowedHosts.has(host)) return null;

    const segments = url.pathname.split("/").filter(Boolean);
    const rawList = url.searchParams.get("list") || "";
    const listId = PLAYLIST_ID_RE.test(rawList) ? rawList : "";
    const startSeconds = parseTimestamp(url.searchParams.get("t") || url.searchParams.get("start"));

    let videoId = "";

    if (host === "youtu.be") {
      const candidateId = segments[0] || "";
      if (VIDEO_ID_RE.test(candidateId)) videoId = candidateId;
    } else {
      const vParam = url.searchParams.get("v") || "";
      if (VIDEO_ID_RE.test(vParam)) {
        videoId = vParam;
      } else if (segments.length >= 2 && ["shorts", "live", "embed", "v"].includes(segments[0])) {
        if (VIDEO_ID_RE.test(segments[1])) {
          videoId = segments[1];
        }
      }
    }

    if (videoId) {
      return buildItem({ kind: "video", videoId, listId, startSeconds });
    }

    if (listId) {
      return buildItem({ kind: "playlist", listId, startSeconds });
    }

    return null;
  }

  function buildItem({ kind, videoId = "", listId = "", startSeconds = 0, title = "", channel = "" }) {
    const cleanKind = kind === "playlist" && !videoId ? "playlist" : "video";
    const key = cleanKind === "playlist" ? `list:${listId}` : `vid:${videoId}`;
    const defaultTitle = cleanKind === "playlist"
      ? `YouTube Playlist (${listId})`
      : `YouTube Video (${videoId})`;
    return {
      key,
      kind: cleanKind,
      videoId: VIDEO_ID_RE.test(videoId) ? videoId : "",
      listId: PLAYLIST_ID_RE.test(listId) ? listId : "",
      startSeconds: Number.isFinite(startSeconds) && startSeconds > 0 ? Math.floor(startSeconds) : 0,
      title: (title || "").trim() || defaultTitle,
      channel: (channel || "").trim() || "YouTube",
      addedAt: Date.now()
    };
  }

  function getThumbnailUrl(item) {
    if (item && item.videoId && VIDEO_ID_RE.test(item.videoId)) {
      return `https://i.ytimg.com/vi/${item.videoId}/mqdefault.jpg`;
    }
    return "";
  }

  function getWatchUrl(item) {
    if (!item) return "https://www.youtube.com";
    if (item.kind === "playlist" && item.listId) {
      return `https://www.youtube.com/playlist?list=${encodeURIComponent(item.listId)}`;
    }
    if (item.videoId) {
      let url = `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`;
      if (item.listId) url += `&list=${encodeURIComponent(item.listId)}`;
      if (item.startSeconds > 0) url += `&t=${item.startSeconds}s`;
      return url;
    }
    return "https://www.youtube.com";
  }

  function getShareUrl(item) {
    const origin = window.location.protocol.startsWith("http")
      ? window.location.origin
      : "https://sauravpandey.me";
    const base = `${origin}/youtube/`;
    if (!item) return base;
    const params = new URLSearchParams();
    if (item.videoId) params.set("v", item.videoId);
    if (item.listId) params.set("list", item.listId);
    if (item.startSeconds > 0) params.set("t", String(item.startSeconds));
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  function getEmbedOrigin() {
    return state.embedMode === "nocookie"
      ? "https://www.youtube-nocookie.com"
      : "https://www.youtube.com";
  }

  function buildEmbedIframeSrc(item, autoplay = true) {
    const origin = getEmbedOrigin();
    const params = new URLSearchParams({
      rel: "0",
      modestbranding: "1",
      playsinline: "1"
    });
    if (autoplay) params.set("autoplay", "1");

    if (item.kind === "playlist" && item.listId) {
      params.set("list", item.listId);
      return `${origin}/embed/videoseries?${params.toString()}`;
    }

    if (item.listId) params.set("list", item.listId);
    if (item.startSeconds > 0) params.set("start", String(item.startSeconds));
    return `${origin}/embed/${encodeURIComponent(item.videoId)}?${params.toString()}`;
  }

  function loadStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      if (Array.isArray(parsed.queue)) state.queue = parsed.queue.map(sanitizeStoredItem).filter(Boolean);
      if (Array.isArray(parsed.saved)) state.saved = parsed.saved.map(sanitizeStoredItem).filter(Boolean);
      if (Array.isArray(parsed.history)) state.history = parsed.history.map(sanitizeStoredItem).filter(Boolean).slice(0, MAX_HISTORY);
      if (parsed.embedMode === "nocookie" || parsed.embedMode === "standard") state.embedMode = parsed.embedMode;
      if (typeof parsed.autoNext === "boolean") state.autoNext = parsed.autoNext;
      if (typeof parsed.theater === "boolean") state.theater = parsed.theater;
    } catch (e) {
      console.warn("Could not read YouTube hub storage:", e);
    }
  }

  function sanitizeStoredItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    const vid = VIDEO_ID_RE.test(raw.videoId || "") ? raw.videoId : "";
    const list = PLAYLIST_ID_RE.test(raw.listId || "") ? raw.listId : "";
    if (!vid && !list) return null;
    return {
      key: raw.kind === "playlist" && !vid ? `list:${list}` : `vid:${vid}`,
      kind: raw.kind === "playlist" && !vid ? "playlist" : "video",
      videoId: vid,
      listId: list,
      startSeconds: Number.isFinite(Number(raw.startSeconds)) ? Math.max(0, Math.floor(Number(raw.startSeconds))) : 0,
      title: String(raw.title || (vid ? `YouTube Video (${vid})` : `YouTube Playlist (${list})`)).slice(0, 160),
      channel: String(raw.channel || "YouTube").slice(0, 80),
      addedAt: Number(raw.addedAt) || Date.now()
    };
  }

  function saveStorage() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        queue: state.queue,
        saved: state.saved,
        history: state.history.slice(0, MAX_HISTORY),
        embedMode: state.embedMode,
        autoNext: state.autoNext,
        theater: state.theater
      }));
    } catch (e) {
      console.warn("Could not save YouTube hub storage:", e);
    }
  }

  function loadYouTubeIframeAPI() {
    if (window.YT && typeof window.YT.Player === "function") {
      return Promise.resolve(window.YT);
    }
    if (state.ytApiPromise) return state.ytApiPromise;

    state.ytApiPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("YouTube IFrame API timeout"));
        }
      }, 2800);

      const prevReady = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = function () {
        if (typeof prevReady === "function") {
          try { prevReady(); } catch (e) {}
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(window.YT);
        }
      };

      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.async = true;
      script.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("YouTube IFrame API failed to load"));
        }
      };
      document.head.appendChild(script);
    });

    return state.ytApiPromise;
  }

  function destroyPlayer() {
    if (state.ytPlayer && typeof state.ytPlayer.destroy === "function") {
      try {
        state.ytPlayer.destroy();
      } catch (e) {}
    }
    state.ytPlayer = null;
    const mount = document.getElementById("yt-player-mount");
    if (mount) mount.innerHTML = "";
  }

  function hideErrorOverlay() {
    const overlay = document.getElementById("yt-error-overlay");
    if (overlay) overlay.hidden = true;
  }

  function showErrorOverlay(code, item) {
    const overlay = document.getElementById("yt-error-overlay");
    const titleEl = document.getElementById("yt-error-title");
    const descEl = document.getElementById("yt-error-desc");
    const linkEl = document.getElementById("yt-error-external-link");
    if (!overlay) return;

    let msg = "This video could not be played in the embedded player.";
    if (code === 2) msg = "The video or playlist ID appears invalid.";
    if (code === 100) msg = "This video is private or has been removed from YouTube.";
    if (code === 101 || code === 150) {
      msg = "The video owner disabled playback on external websites (YouTube embed restriction).";
    }

    if (titleEl) titleEl.textContent = `Playback Error (${code})`;
    if (descEl) descEl.textContent = msg;
    if (linkEl) linkEl.href = getWatchUrl(item);
    overlay.hidden = false;
  }

  function syncItemMetadata(key, title, channel) {
    if (!title && !channel) return;
    let changed = false;

    const applyUpdate = (obj) => {
      if (!obj || obj.key !== key) return;
      if (title && (obj.title.startsWith("YouTube Video (") || obj.title.startsWith("YouTube Playlist ("))) {
        obj.title = title.slice(0, 160);
        changed = true;
      }
      if (channel && obj.channel === "YouTube") {
        obj.channel = channel.slice(0, 80);
        changed = true;
      }
    };

    applyUpdate(state.current);
    state.saved.forEach(applyUpdate);
    state.queue.forEach(applyUpdate);
    state.history.forEach(applyUpdate);

    if (changed) {
      saveStorage();
      renderNowPlayingMeta();
      renderAllLists();
    }
  }

  function capturePlayerMetadata(player, item) {
    if (!player || typeof player.getVideoData !== "function") return;
    try {
      const data = player.getVideoData();
      if (data && (data.title || data.author)) {
        syncItemMetadata(item.key, data.title || "", data.author || "");
      }
    } catch (e) {}
  }

  function mountFallbackIframe(item, autoplay) {
    const mount = document.getElementById("yt-player-mount");
    if (!mount) return;
    mount.innerHTML = "";
    const iframe = document.createElement("iframe");
    iframe.src = buildEmbedIframeSrc(item, autoplay);
    iframe.title = item.title;
    iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
    iframe.referrerPolicy = "strict-origin-when-cross-origin";
    iframe.allowFullscreen = true;
    mount.appendChild(iframe);
  }

  async function playItem(rawItem, options = {}) {
    const item = sanitizeStoredItem(rawItem);
    if (!item) return;

    const { autoplay = true, recordHistory = true, updateUrl = true } = options;
    const token = ++state.loadToken;

    state.current = item;
    hideErrorOverlay();

    const emptyStage = document.getElementById("yt-empty-stage");
    if (emptyStage) emptyStage.hidden = true;

    if (recordHistory) {
      addToHistory(item);
    }

    if (updateUrl && window.location.protocol.startsWith("http")) {
      try {
        const nextUrl = getShareUrl(item);
        window.history.replaceState(null, "", nextUrl);
      } catch (e) {}
    }

    renderNowPlayingMeta();
    renderAllLists();

    destroyPlayer();
    const mount = document.getElementById("yt-player-mount");
    if (!mount) return;

    const target = document.createElement("div");
    target.id = "yt-player-inner";
    mount.appendChild(target);

    try {
      const YT = await loadYouTubeIframeAPI();
      if (token !== state.loadToken) return;

      const playerVars = {
        autoplay: autoplay ? 1 : 0,
        rel: 0,
        modestbranding: 1,
        playsinline: 1
      };
      if (item.startSeconds > 0) playerVars.start = item.startSeconds;
      if (item.listId) {
        playerVars.listType = "playlist";
        playerVars.list = item.listId;
      }

      const config = {
        width: "100%",
        height: "100%",
        host: getEmbedOrigin(),
        playerVars,
        events: {
          onReady(event) {
            if (token !== state.loadToken) return;
            capturePlayerMetadata(event.target, item);
          },
          onStateChange(event) {
            if (token !== state.loadToken) return;
            if (event.data === YT.PlayerState.PLAYING) {
              capturePlayerMetadata(event.target, item);
            } else if (event.data === YT.PlayerState.ENDED && state.autoNext) {
              playNextInQueue();
            }
          },
          onError(event) {
            if (token !== state.loadToken) return;
            showErrorOverlay(event.data, item);
          }
        }
      };

      if (item.kind === "video" && item.videoId) {
        config.videoId = item.videoId;
      }

      state.ytPlayer = new YT.Player(target, config);
    } catch (err) {
      if (token !== state.loadToken) return;
      mountFallbackIframe(item, autoplay);
    }
  }

  function addToHistory(item) {
    state.history = state.history.filter(h => h.key !== item.key);
    state.history.unshift({ ...item, addedAt: Date.now() });
    if (state.history.length > MAX_HISTORY) {
      state.history = state.history.slice(0, MAX_HISTORY);
    }
    saveStorage();
  }

  function toggleSaveItem(item) {
    if (!item) return;
    const exists = state.saved.some(s => s.key === item.key);
    if (exists) {
      state.saved = state.saved.filter(s => s.key !== item.key);
      showToast("Removed from Saved Library.");
    } else {
      state.saved.unshift({ ...item, addedAt: Date.now() });
      showToast("Saved to your Library!");
    }
    saveStorage();
    renderNowPlayingMeta();
    renderAllLists();
  }

  function enqueueItem(item) {
    if (!item) return;
    if (state.queue.some(q => q.key === item.key)) {
      showToast("Already in Up Next Queue.");
      return;
    }
    state.queue.push({ ...item, addedAt: Date.now() });
    saveStorage();
    renderNowPlayingMeta();
    renderAllLists();
    showToast("Added to Up Next Queue.");
  }

  function playNextInQueue() {
    if (!state.queue.length) return;
    const idx = state.current ? state.queue.findIndex(q => q.key === state.current.key) : -1;
    const nextIdx = idx >= 0 ? idx + 1 : 0;
    if (nextIdx < state.queue.length) {
      playItem(state.queue[nextIdx], { autoplay: true });
    }
  }

  function playPrevInQueue() {
    if (!state.queue.length) return;
    const idx = state.current ? state.queue.findIndex(q => q.key === state.current.key) : -1;
    if (idx > 0) {
      playItem(state.queue[idx - 1], { autoplay: true });
    }
  }

  function renderNowPlayingMeta() {
    const metaBox = document.getElementById("yt-watch-meta");
    if (!metaBox) return;

    if (!state.current) {
      metaBox.hidden = true;
      return;
    }

    metaBox.hidden = false;
    const item = state.current;
    const kindEl = document.getElementById("yt-now-kind");
    const idEl = document.getElementById("yt-now-id");
    const titleEl = document.getElementById("yt-now-title");
    const channelEl = document.getElementById("yt-now-channel");
    const saveBtn = document.getElementById("yt-btn-save");
    const prevBtn = document.getElementById("yt-btn-prev");
    const nextBtn = document.getElementById("yt-btn-next");
    const openYtLink = document.getElementById("yt-btn-open-yt");

    if (kindEl) kindEl.textContent = item.kind === "playlist" ? "PLAYLIST" : (item.listId ? "VIDEO + PLAYLIST" : "VIDEO");
    if (idEl) idEl.textContent = item.videoId || item.listId || "";
    if (titleEl) titleEl.textContent = item.title;
    if (channelEl) channelEl.textContent = item.channel || "YouTube";
    if (openYtLink) openYtLink.href = getWatchUrl(item);

    const isSaved = state.saved.some(s => s.key === item.key);
    if (saveBtn) {
      saveBtn.textContent = isSaved ? "★ Saved" : "☆ Save";
      saveBtn.classList.toggle("is-active", isSaved);
    }

    const qIdx = state.queue.findIndex(q => q.key === item.key);
    if (prevBtn) prevBtn.disabled = !(qIdx > 0);
    if (nextBtn) nextBtn.disabled = !(state.queue.length > 0 && (qIdx === -1 || qIdx < state.queue.length - 1));
  }

  function renderThumbHTML(item) {
    const thumb = getThumbnailUrl(item);
    const badgeText = item.kind === "playlist" ? "PLAYLIST" : (item.listId ? "MIX" : "VIDEO");
    if (thumb) {
      return `
        <img src="${escapeHTML(thumb)}" alt="${escapeHTML(item.title)}" loading="lazy" class="yt-thumb-img">
        <span class="yt-thumb-badge">${badgeText}</span>
      `;
    }
    return `
      <div class="yt-thumb-fallback">
        <span>▶</span>
        <span>${badgeText}</span>
      </div>
    `;
  }

  function renderSidebar() {
    const listEl = document.getElementById("yt-sidebar-list");
    const statusEl = document.getElementById("yt-sidebar-status");
    const clearBtn = document.getElementById("yt-btn-clear-side");

    const qCount = document.getElementById("yt-queue-count");
    const sCount = document.getElementById("yt-saved-count");
    const hCount = document.getElementById("yt-history-count");
    if (qCount) qCount.textContent = String(state.queue.length);
    if (sCount) sCount.textContent = String(state.saved.length);
    if (hCount) hCount.textContent = String(state.history.length);

    if (!listEl) return;

    const items = state[state.activeSideTab] || [];
    if (statusEl) {
      if (state.activeSideTab === "queue") {
        statusEl.textContent = items.length ? `${items.length} queued` : "Queue is empty";
      } else if (state.activeSideTab === "saved") {
        statusEl.textContent = items.length ? `${items.length} saved` : "No saved items";
      } else {
        statusEl.textContent = items.length ? `${items.length} watched` : "No watch history";
      }
    }
    if (clearBtn) {
      clearBtn.hidden = items.length === 0;
    }

    if (!items.length) {
      const emptyMsg = state.activeSideTab === "queue"
        ? "Add videos with + Queue or + Add URL to build an Up Next playlist."
        : state.activeSideTab === "saved"
          ? "Click ☆ Save under the player to bookmark videos or playlists here."
          : "Videos and playlists you watch will appear here.";
      listEl.innerHTML = `<div class="yt-side-empty">${escapeHTML(emptyMsg)}</div>`;
      return;
    }

    listEl.innerHTML = items.map((item, idx) => {
      const isActive = state.current && state.current.key === item.key;
      return `
        <div class="yt-side-item ${isActive ? "is-active" : ""}" data-key="${escapeHTML(item.key)}" data-index="${idx}">
          <button type="button" class="yt-side-thumb" data-action="play" title="Play ${escapeHTML(item.title)}">
            ${renderThumbHTML(item)}
          </button>
          <div class="yt-side-info">
            <div class="yt-side-title" data-action="play" title="${escapeHTML(item.title)}">${escapeHTML(item.title)}</div>
            <div class="yt-side-sub">${escapeHTML(item.channel || "YouTube")}</div>
            <div class="yt-side-actions">
              ${state.activeSideTab === "queue" ? `
                <button type="button" class="yt-side-icon-btn" data-action="move-up" title="Move up" ${idx === 0 ? "disabled" : ""}>↑</button>
                <button type="button" class="yt-side-icon-btn" data-action="move-down" title="Move down" ${idx === items.length - 1 ? "disabled" : ""}>↓</button>
              ` : `
                <button type="button" class="yt-side-icon-btn" data-action="enqueue" title="Add to Up Next Queue">+ Queue</button>
              `}
              <button type="button" class="yt-side-icon-btn" data-action="remove" title="Remove">&times;</button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  }

  function getBrowseItems() {
    const mergedMap = new Map();
    const pushItem = (item, source) => {
      if (!mergedMap.has(item.key)) {
        mergedMap.set(item.key, { ...item, isSaved: source === "saved" });
      } else if (source === "saved") {
        mergedMap.get(item.key).isSaved = true;
      }
    };

    state.saved.forEach(item => pushItem(item, "saved"));
    state.history.forEach(item => pushItem(item, "history"));

    let list = Array.from(mergedMap.values());

    if (state.activeBrowseTab === "saved") {
      list = list.filter(i => i.isSaved);
    } else if (state.activeBrowseTab === "videos") {
      list = list.filter(i => i.kind === "video");
    } else if (state.activeBrowseTab === "playlists") {
      list = list.filter(i => i.kind === "playlist" || Boolean(i.listId));
    } else if (state.activeBrowseTab === "history") {
      list = state.history.map(h => ({
        ...h,
        isSaved: state.saved.some(s => s.key === h.key)
      }));
    }

    if (state.filterQuery) {
      const q = state.filterQuery.toLowerCase();
      list = list.filter(item =>
        item.title.toLowerCase().includes(q) ||
        (item.channel || "").toLowerCase().includes(q) ||
        (item.videoId || "").toLowerCase().includes(q) ||
        (item.listId || "").toLowerCase().includes(q)
      );
    }

    return list;
  }

  function renderBrowseGrid() {
    const grid = document.getElementById("yt-video-grid");
    if (!grid) return;

    const items = getBrowseItems();
    if (!items.length) {
      const msg = state.filterQuery
        ? `No saved or watched items match "${state.filterQuery}". Use "Search on YouTube ↗" above or paste a video URL.`
        : "Your library is empty right now. Paste any YouTube video or playlist URL above to start watching and building your collection.";
      grid.innerHTML = `<div class="yt-grid-empty">${escapeHTML(msg)}</div>`;
      return;
    }

    grid.innerHTML = items.map(item => {
      const isPlaying = state.current && state.current.key === item.key;
      return `
        <article class="yt-video-card ${isPlaying ? "is-playing" : ""}" data-key="${escapeHTML(item.key)}">
          <button type="button" class="yt-thumb-btn" data-action="play" title="Watch ${escapeHTML(item.title)}">
            ${renderThumbHTML(item)}
          </button>
          <div class="yt-card-body">
            <h3 class="yt-card-title" data-action="play" title="${escapeHTML(item.title)}">${escapeHTML(item.title)}</h3>
            <div class="yt-card-meta">${escapeHTML(item.channel || "YouTube")}</div>
            <div class="yt-card-actions">
              <div style="display: flex; gap: 6px;">
                <button type="button" class="yt-mini-btn" data-action="enqueue">+ Queue</button>
                <button type="button" class="yt-mini-btn" data-action="toggle-save">${item.isSaved ? "★ Saved" : "☆ Save"}</button>
              </div>
              <button type="button" class="yt-mini-btn" data-action="delete" title="Remove">&times;</button>
            </div>
          </div>
        </article>
      `;
    }).join("");
  }

  function renderAllLists() {
    renderSidebar();
    renderBrowseGrid();
  }

  function updateSearchHelper(query) {
    const helper = document.getElementById("yt-search-helper");
    const label = document.getElementById("yt-search-query-label");
    const link = document.getElementById("yt-external-search-link");
    if (!helper) return;

    const clean = (query || "").trim();
    const looksLikeUrl = Boolean(parseYouTubeInput(clean));
    if (!clean || looksLikeUrl) {
      helper.hidden = true;
      return;
    }

    if (label) label.textContent = `"${clean}"`;
    if (link) link.href = `https://www.youtube.com/results?search_query=${encodeURIComponent(clean)}`;
    helper.hidden = false;
  }

  function applyTheme(theme) {
    const isLight = theme === "light";
    document.documentElement.setAttribute("data-theme", isLight ? "light" : "dark");
    const icon = document.getElementById("yt-theme-icon");
    const metaTheme = document.getElementById("yt-meta-theme-color");
    if (icon) icon.textContent = isLight ? "🌙" : "☀️";
    if (metaTheme) metaTheme.setAttribute("content", isLight ? "#ffffff" : "#0f0f0f");
    try {
      localStorage.setItem(THEME_STORAGE_KEY, isLight ? "light" : "dark");
    } catch (e) {}
  }

  function syncModeButtons() {
    const layout = document.getElementById("yt-layout");
    const theaterBtn = document.getElementById("yt-btn-theater");
    const autoBtn = document.getElementById("yt-btn-autoplay");
    const embedBtn = document.getElementById("yt-btn-embed-mode");
    const embedLabel = document.getElementById("yt-embed-mode-label");

    if (layout) layout.classList.toggle("is-theater", state.theater);
    if (theaterBtn) {
      theaterBtn.setAttribute("aria-pressed", String(state.theater));
      theaterBtn.classList.toggle("is-active", state.theater);
    }
    if (autoBtn) {
      autoBtn.setAttribute("aria-pressed", String(state.autoNext));
      autoBtn.classList.toggle("is-active", state.autoNext);
      autoBtn.textContent = `🔁 Auto-Next: ${state.autoNext ? "On" : "Off"}`;
    }
    if (embedBtn && embedLabel) {
      const isNoCookie = state.embedMode === "nocookie";
      embedBtn.setAttribute("aria-pressed", String(isNoCookie));
      embedLabel.textContent = isNoCookie ? "No-Cookie" : "Standard";
    }
  }

  function findItemByKey(key) {
    return (
      (state.current && state.current.key === key ? state.current : null) ||
      state.queue.find(i => i.key === key) ||
      state.saved.find(i => i.key === key) ||
      state.history.find(i => i.key === key) ||
      null
    );
  }

  function handleThumbErrorCapture(container) {
    if (!container) return;
    container.addEventListener("error", (event) => {
      const img = event.target;
      if (!img || img.tagName !== "IMG" || !img.classList.contains("yt-thumb-img")) return;
      const fallback = document.createElement("div");
      fallback.className = "yt-thumb-fallback";
      fallback.innerHTML = "<span>▶</span><span>YOUTUBE</span>";
      img.replaceWith(fallback);
    }, true);
  }

  function handleUrlInputSubmission(rawInput) {
    const parsed = parseYouTubeInput(rawInput);
    if (parsed) {
      state.filterQuery = "";
      updateSearchHelper("");
      playItem(parsed, { autoplay: true });
      return true;
    }
    return false;
  }

  function bindEvents() {
    const omniForm = document.getElementById("yt-omni-form");
    const omniInput = document.getElementById("yt-omni-input");
    const omniClear = document.getElementById("yt-omni-clear");
    const stageForm = document.getElementById("yt-stage-form");
    const stageInput = document.getElementById("yt-stage-input");

    if (omniInput) {
      omniInput.addEventListener("input", () => {
        const val = omniInput.value;
        if (omniClear) omniClear.hidden = !val;
        const parsed = parseYouTubeInput(val);
        if (parsed) {
          state.filterQuery = "";
          updateSearchHelper("");
        } else {
          state.filterQuery = val.trim();
          updateSearchHelper(state.filterQuery);
        }
        renderBrowseGrid();
      });
    }

    if (omniClear && omniInput) {
      omniClear.addEventListener("click", () => {
        omniInput.value = "";
        omniClear.hidden = true;
        state.filterQuery = "";
        updateSearchHelper("");
        renderBrowseGrid();
        omniInput.focus();
      });
    }

    if (omniForm && omniInput) {
      omniForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const val = omniInput.value.trim();
        if (!val) return;
        if (!handleUrlInputSubmission(val)) {
          state.filterQuery = val;
          updateSearchHelper(val);
          renderBrowseGrid();
          showToast("Filtered local library — click 'Search on YouTube ↗' for live YouTube results.");
        }
      });
    }

    if (stageForm && stageInput) {
      stageForm.addEventListener("submit", (e) => {
        e.preventDefault();
        if (!handleUrlInputSubmission(stageInput.value)) {
          showToast("Please enter a valid YouTube video or playlist URL / ID.");
        }
      });
    }

    // Header actions
    const themeBtn = document.getElementById("yt-btn-theme");
    if (themeBtn) {
      themeBtn.addEventListener("click", () => {
        const current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
        applyTheme(current === "light" ? "dark" : "light");
      });
    }

    const embedBtn = document.getElementById("yt-btn-embed-mode");
    if (embedBtn) {
      embedBtn.addEventListener("click", () => {
        state.embedMode = state.embedMode === "standard" ? "nocookie" : "standard";
        saveStorage();
        syncModeButtons();
        showToast(state.embedMode === "nocookie" ? "Switched to Privacy-Enhanced (nocookie) embed." : "Switched to Standard YouTube embed.");
        if (state.current) {
          playItem(state.current, { autoplay: true, recordHistory: false });
        }
      });
    }

    // Watch controls
    const prevBtn = document.getElementById("yt-btn-prev");
    const nextBtn = document.getElementById("yt-btn-next");
    const autoBtn = document.getElementById("yt-btn-autoplay");
    const theaterBtn = document.getElementById("yt-btn-theater");
    const saveBtn = document.getElementById("yt-btn-save");
    const enqueueBtn = document.getElementById("yt-btn-enqueue-current");
    const renameBtn = document.getElementById("yt-btn-rename");
    const copyLinkBtn = document.getElementById("yt-btn-copy-link");

    if (prevBtn) prevBtn.addEventListener("click", playPrevInQueue);
    if (nextBtn) nextBtn.addEventListener("click", playNextInQueue);

    if (autoBtn) {
      autoBtn.addEventListener("click", () => {
        state.autoNext = !state.autoNext;
        saveStorage();
        syncModeButtons();
      });
    }

    if (theaterBtn) {
      theaterBtn.addEventListener("click", () => {
        state.theater = !state.theater;
        saveStorage();
        syncModeButtons();
      });
    }

    if (saveBtn) {
      saveBtn.addEventListener("click", () => toggleSaveItem(state.current));
    }

    if (enqueueBtn) {
      enqueueBtn.addEventListener("click", () => enqueueItem(state.current));
    }

    if (renameBtn) {
      renameBtn.addEventListener("click", () => {
        if (!state.current) return;
        const nextTitle = window.prompt("Enter custom title for this item:", state.current.title);
        if (nextTitle && nextTitle.trim()) {
          const clean = nextTitle.trim().slice(0, 160);
          state.current.title = clean;
          [state.saved, state.queue, state.history].forEach(arr => {
            arr.forEach(i => {
              if (i.key === state.current.key) i.title = clean;
            });
          });
          saveStorage();
          renderNowPlayingMeta();
          renderAllLists();
          showToast("Title updated.");
        }
      });
    }

    if (copyLinkBtn) {
      copyLinkBtn.addEventListener("click", () => {
        if (!state.current) return;
        const url = getShareUrl(state.current);
        if (navigator.clipboard) {
          navigator.clipboard.writeText(url).then(() => {
            showToast("Shareable link copied!");
          }).catch(() => showToast(url));
        } else {
          showToast(url);
        }
      });
    }

    const dismissError = document.getElementById("yt-error-dismiss");
    if (dismissError) dismissError.addEventListener("click", hideErrorOverlay);

    // Sidebar tabs & actions
    const sideTabs = document.querySelectorAll(".yt-side-tab");
    sideTabs.forEach(tab => {
      tab.addEventListener("click", () => {
        state.activeSideTab = tab.dataset.side || "queue";
        sideTabs.forEach(t => {
          const active = t === tab;
          t.classList.toggle("is-active", active);
          t.setAttribute("aria-selected", String(active));
        });
        renderSidebar();
      });
    });

    const clearSideBtn = document.getElementById("yt-btn-clear-side");
    if (clearSideBtn) {
      clearSideBtn.addEventListener("click", () => {
        const label = state.activeSideTab === "queue" ? "Up Next Queue" : state.activeSideTab === "saved" ? "Saved Library" : "Watch History";
        if (!window.confirm(`Clear all items in ${label}?`)) return;
        state[state.activeSideTab] = [];
        saveStorage();
        renderNowPlayingMeta();
        renderAllLists();
      });
    }

    const sideList = document.getElementById("yt-sidebar-list");
    if (sideList) {
      handleThumbErrorCapture(sideList);
      sideList.addEventListener("click", (e) => {
        const actionEl = e.target.closest("[data-action]");
        const row = e.target.closest(".yt-side-item");
        if (!actionEl || !row) return;
        const action = actionEl.dataset.action;
        const key = row.dataset.key;
        const idx = parseInt(row.dataset.index || "-1", 10);
        const item = findItemByKey(key);

        if (action === "play" && item) {
          playItem(item, { autoplay: true });
        } else if (action === "enqueue" && item) {
          enqueueItem(item);
        } else if (action === "move-up" && idx > 0) {
          const [moved] = state.queue.splice(idx, 1);
          state.queue.splice(idx - 1, 0, moved);
          saveStorage();
          renderNowPlayingMeta();
          renderSidebar();
        } else if (action === "move-down" && idx >= 0 && idx < state.queue.length - 1) {
          const [moved] = state.queue.splice(idx, 1);
          state.queue.splice(idx + 1, 0, moved);
          saveStorage();
          renderNowPlayingMeta();
          renderSidebar();
        } else if (action === "remove") {
          state[state.activeSideTab] = state[state.activeSideTab].filter((_, i) => i !== idx);
          saveStorage();
          renderNowPlayingMeta();
          renderAllLists();
        }
      });
    }

    // Browse tabs & grid actions
    const browseTabs = document.querySelectorAll("#yt-browse-tabs .yt-pill");
    browseTabs.forEach(tab => {
      tab.addEventListener("click", () => {
        state.activeBrowseTab = tab.dataset.tab || "all";
        browseTabs.forEach(t => {
          const active = t === tab;
          t.classList.toggle("is-active", active);
          t.setAttribute("aria-selected", String(active));
        });
        renderBrowseGrid();
      });
    });

    const grid = document.getElementById("yt-video-grid");
    if (grid) {
      handleThumbErrorCapture(grid);
      grid.addEventListener("click", (e) => {
        const actionEl = e.target.closest("[data-action]");
        const card = e.target.closest(".yt-video-card");
        if (!actionEl || !card) return;
        const action = actionEl.dataset.action;
        const key = card.dataset.key;
        const item = findItemByKey(key);
        if (!item) return;

        if (action === "play") {
          playItem(item, { autoplay: true });
          window.scrollTo({ top: 0, behavior: "smooth" });
        } else if (action === "enqueue") {
          enqueueItem(item);
        } else if (action === "toggle-save") {
          toggleSaveItem(item);
        } else if (action === "delete") {
          state.saved = state.saved.filter(i => i.key !== key);
          state.history = state.history.filter(i => i.key !== key);
          saveStorage();
          renderNowPlayingMeta();
          renderAllLists();
        }
      });
    }

    // Add URL Modal
    const addDialog = document.getElementById("yt-add-dialog");
    const addOpenBtn = document.getElementById("yt-btn-quick-add");
    const addCloseBtn = document.getElementById("yt-add-close");
    const addCancelBtn = document.getElementById("yt-add-cancel");
    const addForm = document.getElementById("yt-add-form");
    const addUrlInput = document.getElementById("yt-add-url");
    const addTitleInput = document.getElementById("yt-add-title");

    const closeAddDialog = () => {
      if (addDialog && addDialog.open) addDialog.close();
    };

    if (addOpenBtn && addDialog) {
      addOpenBtn.addEventListener("click", () => {
        if (addUrlInput) addUrlInput.value = "";
        if (addTitleInput) addTitleInput.value = "";
        addDialog.showModal();
        if (addUrlInput) addUrlInput.focus();
      });
    }
    if (addCloseBtn) addCloseBtn.addEventListener("click", closeAddDialog);
    if (addCancelBtn) addCancelBtn.addEventListener("click", closeAddDialog);

    if (addDialog) {
      addDialog.addEventListener("click", (e) => {
        if (e.target === addDialog) closeAddDialog();
      });
    }

    if (addForm) {
      addForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const parsed = parseYouTubeInput(addUrlInput ? addUrlInput.value : "");
        if (!parsed) {
          showToast("Invalid YouTube video or playlist URL / ID.");
          return;
        }
        const customTitle = addTitleInput ? addTitleInput.value.trim() : "";
        if (customTitle) parsed.title = customTitle.slice(0, 160);

        const dest = (addForm.querySelector('input[name="yt-add-dest"]:checked') || {}).value || "play";
        closeAddDialog();

        if (dest === "queue") {
          enqueueItem(parsed);
        } else if (dest === "saved") {
          if (!state.saved.some(s => s.key === parsed.key)) {
            state.saved.unshift(parsed);
            saveStorage();
            renderAllLists();
          }
          showToast("Saved to your Library!");
        } else {
          playItem(parsed, { autoplay: true });
        }
      });
    }

    // Export / Import JSON Backup
    const exportBtn = document.getElementById("yt-btn-export");
    const importBtn = document.getElementById("yt-btn-import");
    const importInput = document.getElementById("yt-import-file");

    if (exportBtn) {
      exportBtn.addEventListener("click", () => {
        const payload = JSON.stringify({
          exportedAt: new Date().toISOString(),
          saved: state.saved,
          queue: state.queue,
          history: state.history
        }, null, 2);
        const blob = new Blob([payload], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "sauravpandey-youtube-library.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    }

    if (importBtn && importInput) {
      importBtn.addEventListener("click", () => importInput.click());
      importInput.addEventListener("change", async () => {
        const file = importInput.files && importInput.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          const parsed = JSON.parse(text);
          if (Array.isArray(parsed.saved)) {
            const incoming = parsed.saved.map(sanitizeStoredItem).filter(Boolean);
            const seen = new Set(state.saved.map(s => s.key));
            incoming.forEach(i => { if (!seen.has(i.key)) state.saved.push(i); });
          }
          if (Array.isArray(parsed.queue)) {
            const incomingQ = parsed.queue.map(sanitizeStoredItem).filter(Boolean);
            const seenQ = new Set(state.queue.map(q => q.key));
            incomingQ.forEach(i => { if (!seenQ.has(i.key)) state.queue.push(i); });
          }
          saveStorage();
          renderNowPlayingMeta();
          renderAllLists();
          showToast("Library imported successfully!");
        } catch (err) {
          showToast("Could not import JSON file.");
        } finally {
          importInput.value = "";
        }
      });
    }
  }

  function initFromQueryParams() {
    const params = new URLSearchParams(window.location.search);
    const v = params.get("v") || "";
    const list = params.get("list") || "";
    const t = params.get("t") || params.get("start") || "";
    const q = params.get("q") || "";

    if (q) {
      const omniInput = document.getElementById("yt-omni-input");
      const omniClear = document.getElementById("yt-omni-clear");
      if (omniInput) omniInput.value = q;
      if (omniClear) omniClear.hidden = false;
      state.filterQuery = q.trim();
      updateSearchHelper(state.filterQuery);
    }

    const startSeconds = parseTimestamp(t);
    if (VIDEO_ID_RE.test(v)) {
      const item = buildItem({
        kind: "video",
        videoId: v,
        listId: PLAYLIST_ID_RE.test(list) ? list : "",
        startSeconds
      });
      playItem(item, { autoplay: false, updateUrl: false });
    } else if (PLAYLIST_ID_RE.test(list)) {
      const item = buildItem({
        kind: "playlist",
        listId: list,
        startSeconds
      });
      playItem(item, { autoplay: false, updateUrl: false });
    }
  }

  function init() {
    if (window.location.protocol === "file:") {
      const warn = document.getElementById("yt-file-warning");
      if (warn) warn.hidden = false;
    }

    let initialTheme = "dark";
    try {
      const storedTheme = localStorage.getItem(THEME_STORAGE_KEY);
      if (storedTheme === "light" || storedTheme === "dark") {
        initialTheme = storedTheme;
      }
    } catch (e) {}
    applyTheme(initialTheme);

    loadStorage();
    syncModeButtons();
    bindEvents();
    renderAllLists();
    initFromQueryParams();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
