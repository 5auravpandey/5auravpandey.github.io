/**
 * YouTube Hub Controller for sauravpandey.me/youtube
 * Features:
 * - Parses YouTube video/shorts/live/playlist URLs (single or batch)
 * - Official YouTube IFrame API playback with iframe fallback, speed & loop controls
 * - Custom Named Playlists (create, rename, delete, reorder, play all, share link)
 * - Cross-device Cloud Sync via Public GitHub Gist (auto-discovery + pull/push + auto-sync)
 * - Timestamped Video Notes, Up Next Queue with shuffle, Saved Library, Watch History
 * - Optional client-side YouTube Data API v3 Search & Keyboard Shortcuts
 */

(function () {
  "use strict";

  const STORAGE_KEY = "sp_youtube_hub_v1";
  const API_KEY_STORAGE = "sp_youtube_api_key_v1";
  const CLOUD_CONFIG_STORAGE = "sp_youtube_cloud_config_v1";
  const CLOUD_TOKEN_STORAGE = "sp_youtube_gh_token_v1";
  const CLOUD_CACHE_STORAGE = "sp_youtube_cloud_cache_v1";
  const THEME_STORAGE_KEY = "portfolio_theme";

  const GIST_FILENAME = "sauravpandey-youtube-library.json";
  const DEFAULT_CLOUD_USERNAME = "5auravpandey";
  const DEFAULT_CLOUD_GIST_ID = "";
  const CLOUD_CACHE_TTL_MS = 3 * 60 * 1000;
  const MAX_HISTORY = 60;

  const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const PLAYLIST_ID_RE = /^[a-zA-Z0-9_-]{10,64}$/;
  const RAW_PLAYLIST_RE = /^(PL|UU|FL|RD|OLAK5uy_|LL)[a-zA-Z0-9_-]{8,64}$/;
  const GIST_ID_RE = /^[a-f0-9]{16,40}$/i;
  const TIMESTAMP_RE = /\b(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\b/g;

  const state = {
    current: null,
    queue: [],
    saved: [],
    playlists: [],
    history: [],
    notes: {},
    activeSideTab: "queue",
    activeBrowseTab: "all",
    activePlaylistId: null,
    editingPlaylistId: null,
    saveToPlItem: null,
    filterQuery: "",
    embedMode: "standard",
    autoNext: true,
    loop: false,
    playbackRate: 1,
    theater: false,
    notesOpen: false,
    localDirty: false,
    ytPlayer: null,
    ytApiPromise: null,
    loadToken: 0,
    searchCache: new Map(),
    cloud: {
      username: DEFAULT_CLOUD_USERNAME,
      gistId: DEFAULT_CLOUD_GIST_ID,
      autoSync: true,
      syncNotes: false,
      lastSyncedAt: null,
      status: "local", // 'local' | 'syncing' | 'synced' | 'error'
      statusMessage: ""
    }
  };

  let toastTimer = null;
  let autoPushTimer = null;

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
    toastTimer = setTimeout(() => el.classList.remove("is-visible"), 2700);
  }

  function encodeBase64Url(obj) {
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = "";
    bytes.forEach(b => { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function decodeBase64Url(str) {
    const norm = str.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm + "=".repeat((4 - (norm.length % 4)) % 4);
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return JSON.parse(new TextDecoder().decode(bytes));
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

  function formatSeconds(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function getApiKey() {
    try { return (localStorage.getItem(API_KEY_STORAGE) || "").trim(); } catch (e) { return ""; }
  }

  function setApiKey(key) {
    try {
      const clean = (key || "").trim();
      if (clean) localStorage.setItem(API_KEY_STORAGE, clean);
      else localStorage.removeItem(API_KEY_STORAGE);
    } catch (e) {}
  }

  function getCloudToken() {
    try { return (localStorage.getItem(CLOUD_TOKEN_STORAGE) || "").trim(); } catch (e) { return ""; }
  }

  function setCloudToken(token) {
    try {
      const clean = (token || "").trim();
      if (clean) localStorage.setItem(CLOUD_TOKEN_STORAGE, clean);
      else localStorage.removeItem(CLOUD_TOKEN_STORAGE);
    } catch (e) {}
  }

  function loadCloudConfig() {
    try {
      const raw = localStorage.getItem(CLOUD_CONFIG_STORAGE);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      if (typeof parsed.username === "string" && parsed.username.trim()) {
        state.cloud.username = parsed.username.trim().replace(/^@/, "");
      }
      if (typeof parsed.gistId === "string" && GIST_ID_RE.test(parsed.gistId.trim())) {
        state.cloud.gistId = parsed.gistId.trim();
      }
      if (typeof parsed.autoSync === "boolean") state.cloud.autoSync = parsed.autoSync;
      if (typeof parsed.syncNotes === "boolean") state.cloud.syncNotes = parsed.syncNotes;
      if (parsed.lastSyncedAt) state.cloud.lastSyncedAt = parsed.lastSyncedAt;
    } catch (e) {}
  }

  function saveCloudConfig() {
    try {
      localStorage.setItem(CLOUD_CONFIG_STORAGE, JSON.stringify({
        username: state.cloud.username,
        gistId: state.cloud.gistId,
        autoSync: state.cloud.autoSync,
        syncNotes: state.cloud.syncNotes,
        lastSyncedAt: state.cloud.lastSyncedAt
      }));
    } catch (e) {}
  }

  function parseYouTubeInput(input) {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    if (VIDEO_ID_RE.test(trimmed)) {
      return buildItem({ kind: "video", videoId: trimmed });
    }
    if (RAW_PLAYLIST_RE.test(trimmed)) {
      return buildItem({ kind: "playlist", listId: trimmed });
    }

    let candidate = trimmed;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
      if (/^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\//i.test(candidate)) {
        candidate = "https://" + candidate;
      } else {
        return null;
      }
    }

    let url;
    try { url = new URL(candidate); } catch (e) { return null; }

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
      if (VIDEO_ID_RE.test(segments[0] || "")) videoId = segments[0];
    } else {
      const vParam = url.searchParams.get("v") || "";
      if (VIDEO_ID_RE.test(vParam)) {
        videoId = vParam;
      } else if (segments.length >= 2 && ["shorts", "live", "embed", "v"].includes(segments[0])) {
        if (VIDEO_ID_RE.test(segments[1])) videoId = segments[1];
      }
    }

    if (videoId) return buildItem({ kind: "video", videoId, listId, startSeconds });
    if (listId) return buildItem({ kind: "playlist", listId, startSeconds });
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

  function sanitizePlaylist(raw) {
    if (!raw || typeof raw !== "object" || !raw.name) return null;
    const id = String(raw.id || `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 48);
    if (!id) return null;
    const items = Array.isArray(raw.items) ? raw.items.map(sanitizeStoredItem).filter(Boolean) : [];
    return {
      id,
      name: String(raw.name).trim().slice(0, 80) || "Untitled Playlist",
      description: String(raw.description || "").trim().slice(0, 240),
      items,
      createdAt: Number(raw.createdAt) || Date.now(),
      updatedAt: Number(raw.updatedAt) || Date.now()
    };
  }

  function getThumbnailUrl(item) {
    if (item && item.videoId && VIDEO_ID_RE.test(item.videoId)) {
      return `https://i.ytimg.com/vi/${item.videoId}/mqdefault.jpg`;
    }
    return "";
  }

  function getPlaylistCoverUrl(pl) {
    if (!pl || !Array.isArray(pl.items)) return "";
    for (const item of pl.items) {
      const thumb = getThumbnailUrl(item);
      if (thumb) return thumb;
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

  function getBaseHubUrl() {
    const origin = window.location.protocol.startsWith("http")
      ? window.location.origin
      : "https://sauravpandey.me";
    return `${origin}/youtube/`;
  }

  function getShareUrl(item, overrideStart = null) {
    const base = getBaseHubUrl();
    if (!item) return base;
    const params = new URLSearchParams();
    if (item.videoId) params.set("v", item.videoId);
    if (item.listId) params.set("list", item.listId);
    const startSec = overrideStart !== null ? overrideStart : item.startSeconds;
    if (startSec > 0) params.set("t", String(Math.floor(startSec)));
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  function getPlaylistShareUrl(pl) {
    const base = getBaseHubUrl();
    if (!pl) return base;
    const params = new URLSearchParams();
    if (state.cloud.gistId && GIST_ID_RE.test(state.cloud.gistId)) {
      params.set("gist", state.cloud.gistId);
      params.set("pl", pl.id);
      return `${base}?${params.toString()}`;
    }
    const compact = {
      name: pl.name,
      description: pl.description,
      items: pl.items.map(i => ({
        kind: i.kind,
        videoId: i.videoId,
        listId: i.listId,
        title: i.title,
        channel: i.channel
      }))
    };
    params.set("pldata", encodeBase64Url(compact));
    return `${base}?${params.toString()}`;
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
      if (!raw) {
        state.playlists = [createDefaultWatchLater()];
        return;
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      if (Array.isArray(parsed.queue)) state.queue = parsed.queue.map(sanitizeStoredItem).filter(Boolean);
      if (Array.isArray(parsed.saved)) state.saved = parsed.saved.map(sanitizeStoredItem).filter(Boolean);
      if (Array.isArray(parsed.playlists)) {
        state.playlists = parsed.playlists.map(sanitizePlaylist).filter(Boolean);
      } else {
        state.playlists = [createDefaultWatchLater()];
      }
      if (Array.isArray(parsed.history)) state.history = parsed.history.map(sanitizeStoredItem).filter(Boolean).slice(0, MAX_HISTORY);
      if (parsed.notes && typeof parsed.notes === "object") {
        const cleanNotes = {};
        Object.keys(parsed.notes).forEach(k => {
          if (typeof parsed.notes[k] === "string" && parsed.notes[k].trim()) {
            cleanNotes[k] = parsed.notes[k].slice(0, 12000);
          }
        });
        state.notes = cleanNotes;
      }
      if (parsed.embedMode === "nocookie" || parsed.embedMode === "standard") state.embedMode = parsed.embedMode;
      if (typeof parsed.autoNext === "boolean") state.autoNext = parsed.autoNext;
      if (typeof parsed.loop === "boolean") state.loop = parsed.loop;
      if (typeof parsed.theater === "boolean") state.theater = parsed.theater;
      if (typeof parsed.localDirty === "boolean") state.localDirty = parsed.localDirty;
      if ([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].includes(Number(parsed.playbackRate))) {
        state.playbackRate = Number(parsed.playbackRate);
      }
    } catch (e) {
      console.warn("Could not read YouTube hub storage:", e);
    }
  }

  function saveStorage({ markCloudDirty = false } = {}) {
    if (markCloudDirty) {
      state.localDirty = true;
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        queue: state.queue,
        saved: state.saved,
        playlists: state.playlists,
        history: state.history.slice(0, MAX_HISTORY),
        notes: state.notes,
        embedMode: state.embedMode,
        autoNext: state.autoNext,
        loop: state.loop,
        playbackRate: state.playbackRate,
        theater: state.theater,
        localDirty: state.localDirty
      }));
    } catch (e) {
      console.warn("Could not save YouTube hub storage:", e);
    }

    if (markCloudDirty && state.cloud.autoSync && getCloudToken()) {
      scheduleAutoPush();
    }
  }

  function scheduleAutoPush() {
    clearTimeout(autoPushTimer);
    autoPushTimer = setTimeout(() => {
      pushToCloud({ silent: true });
    }, 1500);
  }

  /* ========================================================================
   * GitHub Gist Cloud Sync Engine
   * ======================================================================== */

  function updateCloudUI() {
    const btn = document.getElementById("yt-btn-cloud");
    const label = document.getElementById("yt-cloud-label");
    const badge = document.getElementById("yt-cloud-banner-badge");
    const statusBox = document.getElementById("yt-cloud-status-box");

    const status = state.cloud.status;
    if (btn) {
      btn.classList.toggle("is-synced", status === "synced");
      btn.classList.toggle("is-syncing", status === "syncing");
      btn.classList.toggle("is-error", status === "error");
    }

    let shortText = "Cloud Sync";
    let badgeText = "Local Browser";
    if (status === "syncing") {
      shortText = "Syncing...";
      badgeText = "Syncing with GitHub...";
    } else if (status === "synced") {
      shortText = state.localDirty ? "Unsynced Edits" : "Synced";
      badgeText = state.cloud.gistId
        ? `Public Gist • @${state.cloud.username}`
        : `Cloud Synced`;
    } else if (status === "error") {
      shortText = "Sync Error";
      badgeText = "Cloud Sync Unavailable";
    }

    if (label) label.textContent = shortText;
    if (badge) {
      badge.textContent = badgeText;
      badge.classList.toggle("is-synced", status === "synced" && !state.localDirty);
    }

    if (statusBox) {
      const hasToken = Boolean(getCloudToken());
      const gistLink = state.cloud.gistId
        ? `<a href="https://gist.github.com/${encodeURIComponent(state.cloud.gistId)}" target="_blank" rel="noopener noreferrer">${escapeHTML(state.cloud.gistId)} &#8599;</a>`
        : "Not linked yet";
      const lastTime = state.cloud.lastSyncedAt
        ? new Date(state.cloud.lastSyncedAt).toLocaleString()
        : "Never";
      statusBox.innerHTML = `
        <div><strong>Status:</strong> ${escapeHTML(state.cloud.statusMessage || badgeText)}</div>
        <div><strong>Public Gist:</strong> ${gistLink} &bull; <strong>Mode:</strong> ${hasToken ? "Read &amp; Write (Token Active)" : "Public Read-Only"}</div>
        <div><strong>Last Synced:</strong> ${escapeHTML(lastTime)}${state.localDirty ? " &bull; <em>Unsaved local changes</em>" : ""}</div>
      `;
    }
  }

  function buildCloudPayload() {
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      owner: state.cloud.username || DEFAULT_CLOUD_USERNAME,
      playlists: state.playlists,
      saved: state.saved
    };
    if (state.cloud.syncNotes) {
      payload.notes = state.notes;
    }
    return payload;
  }

  async function discoverPublicGistId(username, token) {
    const cleanUser = (username || "").trim().replace(/^@/, "");
    if (!cleanUser) return "";
    const headers = { Accept: "application/vnd.github+json" };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(cleanUser)}/gists?per_page=30`, { headers });
    if (!res.ok) {
      if (res.status === 404) throw new Error(`GitHub user "${cleanUser}" not found`);
      throw new Error(`GitHub API HTTP ${res.status}`);
    }
    const list = await res.json();
    if (!Array.isArray(list)) return "";
    const match = list.find(g => g && g.files && g.files[GIST_FILENAME]);
    return match ? match.id : "";
  }

  function readCachedCloudPayload(gistId) {
    try {
      const raw = localStorage.getItem(CLOUD_CACHE_STORAGE);
      if (!raw) return null;
      const cached = JSON.parse(raw);
      if (!cached || !cached.payload) return null;
      if (gistId && cached.gistId !== gistId) return null;
      if ((Date.now() - (cached.fetchedAt || 0)) > CLOUD_CACHE_TTL_MS) return null;
      return cached;
    } catch (e) {
      return null;
    }
  }

  function writeCachedCloudPayload(gistId, payload) {
    try {
      localStorage.setItem(CLOUD_CACHE_STORAGE, JSON.stringify({
        gistId,
        fetchedAt: Date.now(),
        payload
      }));
    } catch (e) {}
  }

  function applyCloudPayload(payload, { forceReplace = false } = {}) {
    if (!payload || typeof payload !== "object") return;
    const incomingPlaylists = Array.isArray(payload.playlists)
      ? payload.playlists.map(sanitizePlaylist).filter(Boolean)
      : [];
    const incomingSaved = Array.isArray(payload.saved)
      ? payload.saved.map(sanitizeStoredItem).filter(Boolean)
      : [];

    if (forceReplace || !state.localDirty) {
      state.playlists = incomingPlaylists;
      state.saved = incomingSaved;
      state.localDirty = false;
    } else {
      const plMap = new Map(state.playlists.map(p => [p.id, p]));
      incomingPlaylists.forEach(p => {
        const existing = plMap.get(p.id);
        if (!existing || p.updatedAt > existing.updatedAt) {
          plMap.set(p.id, p);
        }
      });
      state.playlists = Array.from(plMap.values());

      const savedMap = new Map(state.saved.map(s => [s.key, s]));
      incomingSaved.forEach(s => {
        if (!savedMap.has(s.key)) savedMap.set(s.key, s);
      });
      state.saved = Array.from(savedMap.values());
    }

    if (payload.notes && typeof payload.notes === "object") {
      Object.keys(payload.notes).forEach(k => {
        if (typeof payload.notes[k] === "string" && payload.notes[k].trim()) {
          state.notes[k] = payload.notes[k].slice(0, 12000);
        }
      });
    }

    if (state.activePlaylistId && !state.playlists.some(p => p.id === state.activePlaylistId)) {
      state.activePlaylistId = null;
    }

    saveStorage({ markCloudDirty: false });
    renderPlaylistViews();
    renderNowPlayingMeta();
    renderNotesSection();
    renderAllLists();
  }

  async function pullFromCloud({ force = false, silent = false, replace = false } = {}) {
    const token = getCloudToken();
    const username = state.cloud.username || DEFAULT_CLOUD_USERNAME;
    let gistId = state.cloud.gistId || DEFAULT_CLOUD_GIST_ID;

    if (!force && !token) {
      const cached = readCachedCloudPayload(gistId);
      if (cached) {
        if (cached.gistId) state.cloud.gistId = cached.gistId;
        state.cloud.status = "synced";
        state.cloud.statusMessage = `Loaded cached public library (${state.playlists.length} playlists)`;
        applyCloudPayload(cached.payload, { forceReplace: false });
        updateCloudUI();
        return true;
      }
    }

    state.cloud.status = "syncing";
    state.cloud.statusMessage = "Fetching from GitHub Gist...";
    updateCloudUI();

    try {
      if (!gistId) {
        gistId = await discoverPublicGistId(username, token);
        if (!gistId) {
          state.cloud.status = "local";
          state.cloud.statusMessage = `No public Gist found yet for @${username}. Create one in Cloud Sync.`;
          updateCloudUI();
          if (!silent) showToast(`No public Gist named ${GIST_FILENAME} found yet for @${username}.`);
          return false;
        }
        state.cloud.gistId = gistId;
        saveCloudConfig();
      }

      const headers = { Accept: "application/vnd.github+json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, { headers });
      let gist = null;
      let rawContent = "";

      if (res.ok) {
        gist = await res.json();
        const files = gist.files || {};
        const targetFile = files[GIST_FILENAME] || Object.values(files).find(f => f && f.filename && f.filename.endsWith(".json"));
        if (!targetFile) {
          throw new Error(`File ${GIST_FILENAME} not found in Gist`);
        }
        rawContent = targetFile.content || "";
        if (targetFile.truncated && targetFile.raw_url) {
          const rawRes = await fetch(targetFile.raw_url);
          if (rawRes.ok) rawContent = await rawRes.text();
        }
      } else if ((res.status === 403 || res.status === 429) && username) {
        // Fallback to unthrottled raw gist URL if GitHub API rate-limits unauthenticated visitors
        const rawFallback = await fetch(`https://gist.githubusercontent.com/${encodeURIComponent(username)}/${encodeURIComponent(gistId)}/raw/${GIST_FILENAME}`);
        if (!rawFallback.ok) {
          throw new Error(`GitHub Gist HTTP ${res.status}`);
        }
        rawContent = await rawFallback.text();
      } else {
        throw new Error(`GitHub Gist HTTP ${res.status}`);
      }

      const payload = JSON.parse(rawContent);
      state.cloud.gistId = (gist && gist.id) ? gist.id : gistId;
      if (gist && gist.owner && gist.owner.login) {
        state.cloud.username = gist.owner.login;
      }
      state.cloud.lastSyncedAt = payload.updatedAt || (gist && gist.updated_at) || new Date().toISOString();
      state.cloud.status = "synced";
      state.cloud.statusMessage = `Synced from @${state.cloud.username}`;
      saveCloudConfig();
      writeCachedCloudPayload(state.cloud.gistId, payload);
      applyCloudPayload(payload, { forceReplace: replace });
      updateCloudUI();
      if (!silent) showToast(`Synced ${state.playlists.length} playlist(s) & ${state.saved.length} saved item(s)!`);
      return true;
    } catch (err) {
      state.cloud.status = "error";
      state.cloud.statusMessage = err.message || "Could not pull from GitHub Gist";
      updateCloudUI();
      if (!silent) showToast(`Cloud Sync error: ${err.message}`);
      return false;
    }
  }

  async function pushToCloud({ silent = false } = {}) {
    const token = getCloudToken();
    if (!token) {
      if (!silent) showToast("Enter a GitHub Gist token in Cloud Sync to push changes.");
      return false;
    }

    state.cloud.status = "syncing";
    state.cloud.statusMessage = "Pushing to GitHub Gist...";
    updateCloudUI();

    try {
      let gistId = state.cloud.gistId;
      if (!gistId && state.cloud.username) {
        gistId = await discoverPublicGistId(state.cloud.username, token);
      }

      // Pre-push conflict check: merge remote changes if another device pushed newer edits
      if (gistId) {
        try {
          const checkRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
            headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` }
          });
          if (checkRes.ok) {
            const remoteGist = await checkRes.json();
            const remoteFile = (remoteGist.files || {})[GIST_FILENAME];
            if (remoteFile && remoteFile.content) {
              const remotePayload = JSON.parse(remoteFile.content);
              const remoteTime = Date.parse(remotePayload.updatedAt || remoteGist.updated_at || 0);
              const localSyncTime = Date.parse(state.cloud.lastSyncedAt || 0);
              if (remoteTime > localSyncTime && localSyncTime > 0) {
                applyCloudPayload(remotePayload, { forceReplace: false });
              }
            }
          }
        } catch (mergeErr) {
          console.warn("Pre-push merge check skipped:", mergeErr);
        }
      }

      const payload = buildCloudPayload();
      const body = {
        description: "Saurav Pandey YouTube Hub — Public Playlists & Library (sauravpandey.me/youtube)",
        files: {
          [GIST_FILENAME]: {
            content: JSON.stringify(payload, null, 2)
          }
        }
      };

      const headers = {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      };

      let res;
      if (gistId) {
        res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify(body)
        });
      } else {
        body.public = true;
        res = await fetch("https://api.github.com/gists", {
          method: "POST",
          headers,
          body: JSON.stringify(body)
        });
      }

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || `GitHub HTTP ${res.status}`);
      }

      state.cloud.gistId = data.id;
      if (data.owner && data.owner.login) {
        state.cloud.username = data.owner.login;
      }
      state.cloud.lastSyncedAt = payload.updatedAt;
      state.cloud.status = "synced";
      state.cloud.statusMessage = `Published to public Gist (${data.id.slice(0, 8)}...)`;
      state.localDirty = false;
      saveCloudConfig();
      saveStorage({ markCloudDirty: false });
      writeCachedCloudPayload(data.id, payload);
      updateCloudUI();

      if (!silent) showToast("Playlists & library synced to public GitHub Gist!");
      return true;
    } catch (err) {
      state.cloud.status = "error";
      state.cloud.statusMessage = err.message || "Could not push to GitHub Gist";
      updateCloudUI();
      if (!silent) showToast(`Push failed: ${err.message}`);
      return false;
    }
  }

  /* ========================================================================
   * YouTube Player Engine
   * ======================================================================== */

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
      try { state.ytPlayer.destroy(); } catch (e) {}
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
    state.playlists.forEach(pl => pl.items.forEach(applyUpdate));

    if (changed) {
      saveStorage({ markCloudDirty: false });
      renderNowPlayingMeta();
      renderPlaylistViews();
      renderAllLists();
    }
  }

  function updatePlaylistPosition(player) {
    const posEl = document.getElementById("yt-now-playlist-pos");
    if (!posEl || !player) return;
    try {
      if (typeof player.getPlaylist === "function" && typeof player.getPlaylistIndex === "function") {
        const list = player.getPlaylist();
        const idx = player.getPlaylistIndex();
        if (Array.isArray(list) && list.length > 1 && idx >= 0) {
          posEl.textContent = `Track ${idx + 1} / ${list.length}`;
          posEl.hidden = false;
          return;
        }
      }
    } catch (e) {}
    posEl.hidden = true;
  }

  function capturePlayerMetadata(player, item) {
    if (!player || typeof player.getVideoData !== "function") return;
    try {
      const data = player.getVideoData();
      if (data && (data.title || data.author)) {
        if (item.kind === "playlist" && data.title) {
          if (state.current && state.current.key === item.key) {
            const titleEl = document.getElementById("yt-now-title");
            const channelEl = document.getElementById("yt-now-channel");
            if (titleEl) titleEl.textContent = data.title;
            if (channelEl && data.author) channelEl.textContent = data.author;
            document.title = `${data.title} — YouTube • sauravpandey.me`;
          }
        } else {
          syncItemMetadata(item.key, data.title || "", data.author || "");
        }
      }
      updatePlaylistPosition(player);
    } catch (e) {}
  }

  function applyPlaybackRate(player) {
    if (!player || typeof player.setPlaybackRate !== "function") return;
    try { player.setPlaybackRate(state.playbackRate); } catch (e) {}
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

    if (recordHistory) addToHistory(item);

    if (updateUrl && window.location.protocol.startsWith("http")) {
      try {
        window.history.replaceState(null, "", getShareUrl(item));
      } catch (e) {}
    }

    renderNowPlayingMeta();
    renderNotesSection();
    renderPlaylistViews();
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
            applyPlaybackRate(event.target);
            capturePlayerMetadata(event.target, item);
          },
          onStateChange(event) {
            if (token !== state.loadToken) return;
            if (event.data === YT.PlayerState.PLAYING || event.data === YT.PlayerState.CUED) {
              applyPlaybackRate(event.target);
              capturePlayerMetadata(event.target, item);
            } else if (event.data === YT.PlayerState.ENDED) {
              if (state.loop && typeof event.target.seekTo === "function") {
                event.target.seekTo(0, true);
                event.target.playVideo();
              } else if (state.autoNext) {
                playNextInQueue();
              }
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
    saveStorage({ markCloudDirty: false });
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
    saveStorage({ markCloudDirty: true });
    updateCloudUI();
    renderNowPlayingMeta();
    renderAllLists();
  }

  function enqueueItem(item, silent = false) {
    if (!item) return false;
    if (state.queue.some(q => q.key === item.key)) {
      if (!silent) showToast("Already in Up Next Queue.");
      return false;
    }
    state.queue.push({ ...item, addedAt: Date.now() });
    saveStorage({ markCloudDirty: false });
    renderNowPlayingMeta();
    renderAllLists();
    if (!silent) showToast("Added to Up Next Queue.");
    return true;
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

  function seekToSeconds(seconds) {
    const target = Math.max(0, Math.floor(Number(seconds) || 0));
    if (state.ytPlayer && typeof state.ytPlayer.seekTo === "function") {
      try {
        state.ytPlayer.seekTo(target, true);
        if (typeof state.ytPlayer.playVideo === "function") {
          state.ytPlayer.playVideo();
        }
        return;
      } catch (e) {}
    }
    if (state.current) {
      playItem({ ...state.current, startSeconds: target }, { autoplay: true, recordHistory: false });
    }
  }

  /* ========================================================================
   * Custom Playlists Management
   * ======================================================================== */

  function createDefaultWatchLater() {
    return {
      id: "pl-watch-later",
      name: "Watch Later",
      description: "Quickly add any video you want to watch or save",
      items: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
  }

  function createPlaylist(name, description = "", initialItem = null) {
    const cleanName = (name || "").trim().slice(0, 80);
    if (!cleanName) return null;
    const pl = {
      id: `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      description: (description || "").trim().slice(0, 240),
      items: initialItem ? [sanitizeStoredItem(initialItem)].filter(Boolean) : [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    state.playlists.unshift(pl);
    state.activePlaylistId = pl.id;
    saveStorage({ markCloudDirty: true });
    updateCloudUI();
    renderPlaylistViews();
    renderAllLists();
    return pl;
  }

  function updatePlaylistInfo(id, name, description) {
    const pl = state.playlists.find(p => p.id === id);
    if (!pl) return false;
    pl.name = (name || "").trim().slice(0, 80) || pl.name;
    pl.description = (description || "").trim().slice(0, 240);
    pl.updatedAt = Date.now();
    saveStorage({ markCloudDirty: true });
    updateCloudUI();
    renderPlaylistViews();
    renderAllLists();
    return true;
  }

  function deletePlaylist(id) {
    state.playlists = state.playlists.filter(p => p.id !== id);
    if (state.activePlaylistId === id) state.activePlaylistId = null;
    saveStorage({ markCloudDirty: true });
    updateCloudUI();
    renderPlaylistViews();
    renderAllLists();
  }

  function toggleTrackInPlaylist(playlistId, item) {
    const pl = state.playlists.find(p => p.id === playlistId);
    const clean = sanitizeStoredItem(item);
    if (!pl || !clean) return false;
    const idx = pl.items.findIndex(i => i.key === clean.key);
    let added = false;
    if (idx >= 0) {
      pl.items.splice(idx, 1);
    } else {
      pl.items.push(clean);
      added = true;
    }
    pl.updatedAt = Date.now();
    saveStorage({ markCloudDirty: true });
    updateCloudUI();
    renderPlaylistViews();
    renderAllLists();
    return added;
  }

  function playCustomPlaylist(playlistId, startIndex = 0) {
    const pl = state.playlists.find(p => p.id === playlistId);
    if (!pl || !pl.items.length) {
      showToast("This playlist has no tracks yet.");
      return;
    }
    const safeIdx = Math.max(0, Math.min(startIndex, pl.items.length - 1));
    state.queue = pl.items.map(i => ({ ...i }));
    saveStorage({ markCloudDirty: false });
    playItem(state.queue[safeIdx], { autoplay: true });
    showToast(`Playing "${pl.name}" (${pl.items.length} tracks)`);
  }

  function queueCustomPlaylist(playlistId) {
    const pl = state.playlists.find(p => p.id === playlistId);
    if (!pl || !pl.items.length) {
      showToast("This playlist is empty.");
      return;
    }
    let added = 0;
    pl.items.forEach(i => { if (enqueueItem(i, true)) added++; });
    showToast(`Added ${added} track(s) from "${pl.name}" to Queue.`);
  }

  function openPlaylistModal(editId = null) {
    const dialog = document.getElementById("yt-playlist-dialog");
    const titleEl = document.getElementById("yt-playlist-dialog-title");
    const submitBtn = document.getElementById("yt-playlist-submit");
    const nameInput = document.getElementById("yt-playlist-name");
    const descInput = document.getElementById("yt-playlist-desc");
    if (!dialog) return;

    state.editingPlaylistId = editId;
    const existing = editId ? state.playlists.find(p => p.id === editId) : null;
    if (titleEl) titleEl.textContent = existing ? "Edit Playlist" : "Create Playlist";
    if (submitBtn) submitBtn.textContent = existing ? "Save Changes" : "Create Playlist";
    if (nameInput) nameInput.value = existing ? existing.name : "";
    if (descInput) descInput.value = existing ? existing.description : "";

    dialog.showModal();
    if (nameInput) nameInput.focus();
  }

  function openSaveToPlaylistModal(rawItem) {
    const item = sanitizeStoredItem(rawItem);
    const dialog = document.getElementById("yt-save-to-pl-dialog");
    if (!item || !dialog) return;
    state.saveToPlItem = item;
    renderSaveToPlaylistModal();
    dialog.showModal();
  }

  function renderSaveToPlaylistModal() {
    const titleEl = document.getElementById("yt-save-to-pl-video-title");
    const listEl = document.getElementById("yt-save-to-pl-list");
    const item = state.saveToPlItem;
    if (!item || !listEl) return;

    if (titleEl) titleEl.textContent = item.title;
    if (!state.playlists.length) {
      listEl.innerHTML = `<div class="yt-muted" style="font-size: 13px; padding: 8px 0;">No playlists yet. Create your first playlist below!</div>`;
      return;
    }

    listEl.innerHTML = state.playlists.map(pl => {
      const checked = pl.items.some(i => i.key === item.key);
      return `
        <label class="yt-check-item">
          <span class="yt-check-item-left">
            <input type="checkbox" data-playlist-id="${escapeHTML(pl.id)}" ${checked ? "checked" : ""}>
            <span>${escapeHTML(pl.name)}</span>
          </span>
          <span class="yt-count-badge">${pl.items.length}</span>
        </label>
      `;
    }).join("");
  }

  /* ========================================================================
   * Rendering
   * ======================================================================== */

  function renderResumeCard() {
    const card = document.getElementById("yt-resume-card");
    const thumb = document.getElementById("yt-resume-thumb");
    const title = document.getElementById("yt-resume-title");
    if (!card) return;

    const latest = state.history[0];
    if (!latest || state.current) {
      card.hidden = true;
      return;
    }

    const thumbUrl = getThumbnailUrl(latest);
    if (thumb) {
      if (thumbUrl) {
        thumb.src = thumbUrl;
        thumb.alt = latest.title;
        thumb.hidden = false;
      } else {
        thumb.hidden = true;
      }
    }
    if (title) title.textContent = latest.title;
    card.hidden = false;
  }

  function renderNowPlayingMeta() {
    const metaBox = document.getElementById("yt-watch-meta");
    if (!metaBox) return;

    if (!state.current) {
      metaBox.hidden = true;
      document.title = "YouTube — sauravpandey.me";
      return;
    }

    metaBox.hidden = false;
    const item = state.current;
    document.title = `${item.title} — YouTube • sauravpandey.me`;

    const kindEl = document.getElementById("yt-now-kind");
    const idEl = document.getElementById("yt-now-id");
    const titleEl = document.getElementById("yt-now-title");
    const channelEl = document.getElementById("yt-now-channel");
    const saveBtn = document.getElementById("yt-btn-save");
    const prevBtn = document.getElementById("yt-btn-prev");
    const nextBtn = document.getElementById("yt-btn-next");
    const openYtLink = document.getElementById("yt-btn-open-yt");
    const posEl = document.getElementById("yt-now-playlist-pos");

    if (kindEl) kindEl.textContent = item.kind === "playlist" ? "PLAYLIST" : (item.listId ? "VIDEO + PLAYLIST" : "VIDEO");
    if (idEl) idEl.textContent = item.videoId || item.listId || "";
    if (posEl && item.kind !== "playlist" && !item.listId) posEl.hidden = true;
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

    renderQuickPlaylistBar();
  }

  function renderQuickPlaylistBar() {
    const chipsEl = document.getElementById("yt-quick-pl-chips");
    if (!chipsEl || !state.current) return;

    if (!state.playlists.length) {
      chipsEl.innerHTML = `<span class="yt-muted" style="font-size: 12px;">Create a playlist &rarr;</span>`;
      return;
    }

    chipsEl.innerHTML = state.playlists.map(pl => {
      const isIn = pl.items.some(i => i.key === state.current.key);
      return `
        <button
          type="button"
          class="yt-quick-pl-pill ${isIn ? "is-in" : ""}"
          data-quick-pl-id="${escapeHTML(pl.id)}"
          aria-pressed="${String(isIn)}"
          title="${isIn ? `Remove from ${escapeHTML(pl.name)}` : `Add to ${escapeHTML(pl.name)}`}">
          <span>${isIn ? "&#10003;" : "+"}</span>
          <span>${escapeHTML(pl.name)}</span>
        </button>
      `;
    }).join("");
  }

  function renderNotesSection() {
    const input = document.getElementById("yt-notes-input");
    const preview = document.getElementById("yt-notes-preview");
    const chipsBox = document.getElementById("yt-timestamp-chips");
    const toggleBtn = document.getElementById("yt-notes-toggle");
    const body = document.getElementById("yt-notes-body");
    if (!state.current || !input) return;

    const noteText = state.notes[state.current.key] || "";
    if (input.value !== noteText) input.value = noteText;

    if (preview) {
      const firstLine = noteText.trim().split(/\r?\n/)[0] || "";
      preview.textContent = firstLine
        ? firstLine.slice(0, 90)
        : "Add personal study notes or clickable timestamps (e.g. 04:15)";
    }

    if (body && toggleBtn) {
      const shouldOpen = state.notesOpen || Boolean(noteText.trim());
      body.hidden = !shouldOpen;
      toggleBtn.setAttribute("aria-expanded", String(shouldOpen));
    }

    if (chipsBox) {
      const seen = new Set();
      const stamps = [];
      let match;
      TIMESTAMP_RE.lastIndex = 0;
      while ((match = TIMESTAMP_RE.exec(noteText)) !== null) {
        const label = match[0];
        if (seen.has(label)) continue;
        seen.add(label);
        const h = match[1] ? parseInt(match[1], 10) : 0;
        const m = parseInt(match[2], 10);
        const s = parseInt(match[3], 10);
        if (m < 60 && s < 60) stamps.push({ label, seconds: h * 3600 + m * 60 + s });
      }
      chipsBox.innerHTML = stamps.map(st => (
        `<button type="button" class="yt-ts-chip" data-seconds="${st.seconds}" title="Jump to ${escapeHTML(st.label)}">${escapeHTML(st.label)}</button>`
      )).join("");
    }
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
        <span>&#9654;</span>
        <span>${badgeText}</span>
      </div>
    `;
  }

  function renderVideoCardHTML(item, options = {}) {
    const { allowDelete = true, playlistMode = false, index = 0, total = 0 } = options;
    const isPlaying = state.current && state.current.key === item.key;
    const isSaved = state.saved.some(s => s.key === item.key);
    return `
      <article class="yt-video-card ${isPlaying ? "is-playing" : ""}" data-key="${escapeHTML(item.key)}" data-index="${index}">
        <button type="button" class="yt-thumb-btn" data-action="play" title="Watch ${escapeHTML(item.title)}">
          ${renderThumbHTML(item)}
        </button>
        <div class="yt-card-body">
          <h3 class="yt-card-title" data-action="play" title="${escapeHTML(item.title)}">${escapeHTML(item.title)}</h3>
          <div class="yt-card-meta">${escapeHTML(item.channel || "YouTube")}</div>
          <div class="yt-card-actions">
            <div style="display: flex; gap: 6px; flex-wrap: wrap;">
              <button type="button" class="yt-mini-btn" data-action="enqueue">+ Queue</button>
              <button type="button" class="yt-mini-btn" data-action="add-playlist">+ Playlist</button>
              ${!playlistMode ? `<button type="button" class="yt-mini-btn" data-action="toggle-save">${isSaved ? "★" : "☆"}</button>` : ""}
            </div>
            <div style="display: flex; gap: 4px;">
              ${playlistMode ? `
                <button type="button" class="yt-mini-btn" data-action="move-up" title="Move left/up" ${index === 0 ? "disabled" : ""}>&#8592;</button>
                <button type="button" class="yt-mini-btn" data-action="move-down" title="Move right/down" ${index === total - 1 ? "disabled" : ""}>&#8594;</button>
              ` : ""}
              ${allowDelete ? `<button type="button" class="yt-mini-btn" data-action="delete" title="Remove">&times;</button>` : ""}
            </div>
          </div>
        </div>
      </article>
    `;
  }

  function renderPlaylistViews() {
    const grid = document.getElementById("yt-playlists-grid");
    const detailSection = document.getElementById("yt-playlist-detail");
    const selectEl = document.getElementById("yt-add-playlist-select");

    if (selectEl) {
      selectEl.innerHTML = state.playlists.length
        ? state.playlists.map(pl => `<option value="${escapeHTML(pl.id)}">${escapeHTML(pl.name)} (${pl.items.length})</option>`).join("")
        : `<option value="">No playlists yet</option>`;
    }

    renderQuickPlaylistBar();

    if (grid) {
      let filteredPlaylists = state.playlists;
      if (state.filterQuery) {
        const q = state.filterQuery.toLowerCase();
        filteredPlaylists = state.playlists.filter(pl =>
          pl.name.toLowerCase().includes(q) ||
          (pl.description || "").toLowerCase().includes(q) ||
          pl.items.some(i => i.title.toLowerCase().includes(q))
        );
      }

      if (!filteredPlaylists.length) {
        grid.innerHTML = `
          <div class="yt-grid-empty">
            ${state.filterQuery ? "No playlists match your search." : "No custom playlists yet. Click \"+ New Playlist\" to organize videos you can access from anywhere."}
          </div>
        `;
      } else {
        grid.innerHTML = filteredPlaylists.map(pl => {
          const cover = getPlaylistCoverUrl(pl);
          const isSelected = state.activePlaylistId === pl.id;
          return `
            <article class="yt-playlist-card ${isSelected ? "is-selected" : ""}" data-playlist-id="${escapeHTML(pl.id)}">
              <button type="button" class="yt-playlist-cover" data-pl-action="open" title="Open ${escapeHTML(pl.name)}">
                ${cover ? `<img src="${escapeHTML(cover)}" alt="${escapeHTML(pl.name)}" loading="lazy" class="yt-thumb-img">` : `<div class="yt-thumb-fallback"><span>&#9776;</span><span>PLAYLIST</span></div>`}
                <div class="yt-playlist-overlay">
                  <span>&#9654;</span>
                  <span>${pl.items.length} ${pl.items.length === 1 ? "video" : "videos"}</span>
                </div>
              </button>
              <div class="yt-playlist-card-body">
                <h3 class="yt-card-title" data-pl-action="open">${escapeHTML(pl.name)}</h3>
                <div class="yt-card-meta">${escapeHTML(pl.description || `${pl.items.length} track(s)`)}</div>
                <div class="yt-card-actions">
                  <div style="display: flex; gap: 6px;">
                    <button type="button" class="yt-mini-btn" data-pl-action="play-all">&#9654; Play All</button>
                    <button type="button" class="yt-mini-btn" data-pl-action="open">Manage</button>
                  </div>
                  <button type="button" class="yt-mini-btn" data-pl-action="share" title="Copy shareable link">Share</button>
                </div>
              </div>
            </article>
          `;
        }).join("");
      }
    }

    if (detailSection) {
      const activePl = state.activePlaylistId
        ? state.playlists.find(p => p.id === state.activePlaylistId)
        : null;
      if (!activePl) {
        detailSection.hidden = true;
      } else {
        detailSection.hidden = false;
        const countEl = document.getElementById("yt-detail-count");
        const titleEl = document.getElementById("yt-detail-title");
        const descEl = document.getElementById("yt-detail-desc");
        const tracksGrid = document.getElementById("yt-detail-tracks-grid");

        if (countEl) countEl.textContent = `${activePl.items.length} ${activePl.items.length === 1 ? "video" : "videos"}`;
        if (titleEl) titleEl.textContent = activePl.name;
        if (descEl) descEl.textContent = activePl.description || "Use \"+ Playlist\" on any video to add tracks here.";

        if (tracksGrid) {
          if (!activePl.items.length) {
            tracksGrid.innerHTML = `<div class="yt-grid-empty">This playlist is empty. Play any video or click "+ Playlist" on any card below to add tracks.</div>`;
          } else {
            tracksGrid.innerHTML = activePl.items.map((item, idx) =>
              renderVideoCardHTML(item, { allowDelete: true, playlistMode: true, index: idx, total: activePl.items.length })
            ).join("");
          }
        }
      }
    }
  }

  function renderSidebar() {
    const listEl = document.getElementById("yt-sidebar-list");
    const statusEl = document.getElementById("yt-sidebar-status");
    const clearBtn = document.getElementById("yt-btn-clear-side");
    const shuffleBtn = document.getElementById("yt-btn-shuffle-queue");
    const newPlBtn = document.getElementById("yt-btn-new-playlist-side");

    const qCount = document.getElementById("yt-queue-count");
    const pCount = document.getElementById("yt-playlists-count");
    const sCount = document.getElementById("yt-saved-count");
    const hCount = document.getElementById("yt-history-count");
    if (qCount) qCount.textContent = String(state.queue.length);
    if (pCount) pCount.textContent = String(state.playlists.length);
    if (sCount) sCount.textContent = String(state.saved.length);
    if (hCount) hCount.textContent = String(state.history.length);

    if (!listEl) return;

    const tab = state.activeSideTab;
    if (newPlBtn) newPlBtn.hidden = tab !== "playlists";

    if (tab === "playlists") {
      if (statusEl) statusEl.textContent = state.playlists.length ? `${state.playlists.length} playlist(s)` : "No playlists yet";
      if (clearBtn) clearBtn.hidden = true;
      if (shuffleBtn) shuffleBtn.hidden = true;

      if (!state.playlists.length) {
        listEl.innerHTML = `<div class="yt-side-empty">Click "+ New" above to create a playlist synced across your devices via GitHub Gist.</div>`;
        return;
      }

      listEl.innerHTML = state.playlists.map(pl => {
        const cover = getPlaylistCoverUrl(pl);
        const isSelected = state.activePlaylistId === pl.id;
        return `
          <div class="yt-side-item ${isSelected ? "is-active" : ""}" data-playlist-id="${escapeHTML(pl.id)}">
            <button type="button" class="yt-side-thumb" data-pl-action="play-all" title="Play ${escapeHTML(pl.name)}">
              ${cover ? `<img src="${escapeHTML(cover)}" alt="${escapeHTML(pl.name)}" loading="lazy" class="yt-thumb-img">` : `<div class="yt-thumb-fallback"><span>&#9776;</span></div>`}
              <span class="yt-thumb-badge">${pl.items.length}</span>
            </button>
            <div class="yt-side-info">
              <div class="yt-side-title" data-pl-action="open" title="${escapeHTML(pl.name)}">${escapeHTML(pl.name)}</div>
              <div class="yt-side-sub">${escapeHTML(pl.description || `${pl.items.length} video(s)`)}</div>
              <div class="yt-side-actions">
                <button type="button" class="yt-side-icon-btn" data-pl-action="play-all">&#9654; Play</button>
                <button type="button" class="yt-side-icon-btn" data-pl-action="open">Open</button>
                <button type="button" class="yt-side-icon-btn" data-pl-action="delete" title="Delete playlist">&times;</button>
              </div>
            </div>
          </div>
        `;
      }).join("");
      return;
    }

    const items = state[tab] || [];
    if (statusEl) {
      if (tab === "queue") statusEl.textContent = items.length ? `${items.length} queued` : "Queue is empty";
      else if (tab === "saved") statusEl.textContent = items.length ? `${items.length} saved` : "No saved items";
      else statusEl.textContent = items.length ? `${items.length} watched` : "No watch history";
    }
    if (clearBtn) clearBtn.hidden = items.length === 0;
    if (shuffleBtn) shuffleBtn.hidden = !(tab === "queue" && items.length > 1);

    if (!items.length) {
      const emptyMsg = tab === "queue"
        ? "Add videos with + Queue or Play All from a playlist."
        : tab === "saved"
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
              ${tab === "queue" ? `
                <button type="button" class="yt-side-icon-btn" data-action="move-up" title="Move up" ${idx === 0 ? "disabled" : ""}>&#8593;</button>
                <button type="button" class="yt-side-icon-btn" data-action="move-down" title="Move down" ${idx === items.length - 1 ? "disabled" : ""}>&#8595;</button>
              ` : `
                <button type="button" class="yt-side-icon-btn" data-action="enqueue" title="Add to Up Next Queue">+ Queue</button>
                <button type="button" class="yt-side-icon-btn" data-action="add-playlist" title="Add to Playlist">+ Pl</button>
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
        (item.listId || "").toLowerCase().includes(q) ||
        (state.notes[item.key] || "").toLowerCase().includes(q)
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
        ? `No saved or watched items match "${state.filterQuery}".`
        : "Your library is empty right now. Paste any YouTube video or playlist URL above to start watching and building your collection.";
      grid.innerHTML = `<div class="yt-grid-empty">${escapeHTML(msg)}</div>`;
      return;
    }

    grid.innerHTML = items.map(item => renderVideoCardHTML(item, { allowDelete: true })).join("");
  }

  function renderAllLists() {
    renderResumeCard();
    renderPlaylistViews();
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
    const hasApiKey = Boolean(getApiKey());
    if (!clean || looksLikeUrl || hasApiKey) {
      helper.hidden = true;
      return;
    }

    if (label) label.textContent = `"${clean}"`;
    if (link) link.href = `https://www.youtube.com/results?search_query=${encodeURIComponent(clean)}`;
    helper.hidden = false;
  }

  async function runApiSearch(query) {
    const apiKey = getApiKey();
    if (!apiKey) return;

    const section = document.getElementById("yt-search-results-section");
    const grid = document.getElementById("yt-search-results-grid");
    const label = document.getElementById("yt-api-query-label");
    const openYt = document.getElementById("yt-api-open-yt");
    if (!section || !grid) return;

    const clean = query.trim();
    if (!clean) return;

    section.hidden = false;
    if (label) label.textContent = `for "${clean}"`;
    if (openYt) openYt.href = `https://www.youtube.com/results?search_query=${encodeURIComponent(clean)}`;

    const cacheKey = clean.toLowerCase();
    if (state.searchCache.has(cacheKey)) {
      renderSearchResults(state.searchCache.get(cacheKey));
      return;
    }

    grid.innerHTML = `<div class="yt-grid-empty">Searching YouTube for "${escapeHTML(clean)}"...</div>`;

    try {
      const endpoint = new URL("https://www.googleapis.com/youtube/v3/search");
      endpoint.searchParams.set("part", "snippet");
      endpoint.searchParams.set("type", "video,playlist");
      endpoint.searchParams.set("maxResults", "12");
      endpoint.searchParams.set("q", clean);
      endpoint.searchParams.set("key", apiKey);

      const res = await fetch(endpoint.toString());
      const data = await res.json();
      if (!res.ok) {
        const errMsg = data?.error?.message || `HTTP ${res.status}`;
        throw new Error(errMsg);
      }

      const mapped = (data.items || []).map(entry => {
        const idObj = entry.id || {};
        const snippet = entry.snippet || {};
        if (idObj.kind === "youtube#playlist" && PLAYLIST_ID_RE.test(idObj.playlistId || "")) {
          return buildItem({
            kind: "playlist",
            listId: idObj.playlistId,
            title: snippet.title || "",
            channel: snippet.channelTitle || "YouTube"
          });
        }
        if (VIDEO_ID_RE.test(idObj.videoId || "")) {
          return buildItem({
            kind: "video",
            videoId: idObj.videoId,
            title: snippet.title || "",
            channel: snippet.channelTitle || "YouTube"
          });
        }
        return null;
      }).filter(Boolean);

      state.searchCache.set(cacheKey, mapped);
      renderSearchResults(mapped);
    } catch (err) {
      grid.innerHTML = `
        <div class="yt-grid-empty">
          Could not search via YouTube API (${escapeHTML(err.message)}).
          Check your API key in &#9881; Settings or use "Open on YouTube &#8599;".
        </div>
      `;
    }
  }

  function renderSearchResults(results) {
    const grid = document.getElementById("yt-search-results-grid");
    if (!grid) return;
    if (!results.length) {
      grid.innerHTML = `<div class="yt-grid-empty">No YouTube results found for this search.</div>`;
      return;
    }
    grid.innerHTML = results.map(item => renderVideoCardHTML(item, { allowDelete: false })).join("");
  }

  function findItemInSearchResults(key) {
    for (const list of state.searchCache.values()) {
      const hit = list.find(i => i.key === key);
      if (hit) return hit;
    }
    return null;
  }

  function applyTheme(theme) {
    const isLight = theme === "light";
    document.documentElement.setAttribute("data-theme", isLight ? "light" : "dark");
    const icon = document.getElementById("yt-theme-icon");
    const metaTheme = document.getElementById("yt-meta-theme-color");
    if (icon) icon.textContent = isLight ? "🌙" : "☀️";
    if (metaTheme) metaTheme.setAttribute("content", isLight ? "#ffffff" : "#0f0f0f");
    try { localStorage.setItem(THEME_STORAGE_KEY, isLight ? "light" : "dark"); } catch (e) {}
  }

  function syncModeButtons() {
    const layout = document.getElementById("yt-layout");
    const theaterBtn = document.getElementById("yt-btn-theater");
    const autoBtn = document.getElementById("yt-btn-autoplay");
    const loopBtn = document.getElementById("yt-btn-loop");
    const speedSelect = document.getElementById("yt-speed-select");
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
      autoBtn.textContent = `Auto-Next: ${state.autoNext ? "On" : "Off"}`;
    }
    if (loopBtn) {
      loopBtn.setAttribute("aria-pressed", String(state.loop));
      loopBtn.classList.toggle("is-active", state.loop);
      loopBtn.textContent = `Loop: ${state.loop ? "On" : "Off"}`;
    }
    if (speedSelect) speedSelect.value = String(state.playbackRate);
    if (embedBtn && embedLabel) {
      const isNoCookie = state.embedMode === "nocookie";
      embedBtn.setAttribute("aria-pressed", String(isNoCookie));
      embedLabel.textContent = isNoCookie ? "No-Cookie" : "Standard";
    }
  }

  function findItemByKey(key) {
    if (state.current && state.current.key === key) return state.current;
    const direct =
      state.queue.find(i => i.key === key) ||
      state.saved.find(i => i.key === key) ||
      state.history.find(i => i.key === key) ||
      findItemInSearchResults(key);
    if (direct) return direct;
    for (const pl of state.playlists) {
      const hit = pl.items.find(i => i.key === key);
      if (hit) return hit;
    }
    return null;
  }

  function handleThumbErrorCapture(container) {
    if (!container) return;
    container.addEventListener("error", (event) => {
      const img = event.target;
      if (!img || img.tagName !== "IMG" || !img.classList.contains("yt-thumb-img")) return;
      const fallback = document.createElement("div");
      fallback.className = "yt-thumb-fallback";
      fallback.innerHTML = "<span>&#9654;</span><span>YOUTUBE</span>";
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

  function toggleFullscreenPlayer() {
    const frame = document.getElementById("yt-player-frame");
    if (!frame) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (frame.requestFullscreen) {
      frame.requestFullscreen().catch(() => {});
    }
  }

  function bindCardGridDelegation(container, { scrollOnPlay = false, playlistMode = false } = {}) {
    if (!container) return;
    handleThumbErrorCapture(container);
    container.addEventListener("click", (e) => {
      const actionEl = e.target.closest("[data-action]");
      const card = e.target.closest(".yt-video-card");
      if (!actionEl || !card) return;
      const action = actionEl.dataset.action;
      const key = card.dataset.key;
      const idx = parseInt(card.dataset.index || "-1", 10);
      const item = findItemByKey(key);
      if (!item) return;

      if (action === "play") {
        if (playlistMode && state.activePlaylistId) {
          playCustomPlaylist(state.activePlaylistId, Math.max(0, idx));
        } else {
          playItem(item, { autoplay: true });
        }
        if (scrollOnPlay) window.scrollTo({ top: 0, behavior: "smooth" });
      } else if (action === "enqueue") {
        enqueueItem(item);
      } else if (action === "add-playlist") {
        openSaveToPlaylistModal(item);
      } else if (action === "toggle-save") {
        toggleSaveItem(item);
      } else if (action === "move-up" && playlistMode && state.activePlaylistId && idx > 0) {
        const pl = state.playlists.find(p => p.id === state.activePlaylistId);
        if (pl) {
          const [moved] = pl.items.splice(idx, 1);
          pl.items.splice(idx - 1, 0, moved);
          pl.updatedAt = Date.now();
          saveStorage({ markCloudDirty: true });
          updateCloudUI();
          renderPlaylistViews();
        }
      } else if (action === "move-down" && playlistMode && state.activePlaylistId) {
        const pl = state.playlists.find(p => p.id === state.activePlaylistId);
        if (pl && idx >= 0 && idx < pl.items.length - 1) {
          const [moved] = pl.items.splice(idx, 1);
          pl.items.splice(idx + 1, 0, moved);
          pl.updatedAt = Date.now();
          saveStorage({ markCloudDirty: true });
          updateCloudUI();
          renderPlaylistViews();
        }
      } else if (action === "delete") {
        if (playlistMode && state.activePlaylistId) {
          const pl = state.playlists.find(p => p.id === state.activePlaylistId);
          if (pl && idx >= 0) {
            pl.items.splice(idx, 1);
            pl.updatedAt = Date.now();
            saveStorage({ markCloudDirty: true });
            updateCloudUI();
            renderPlaylistViews();
            renderSidebar();
          }
        } else {
          state.saved = state.saved.filter(i => i.key !== key);
          state.history = state.history.filter(i => i.key !== key);
          saveStorage({ markCloudDirty: true });
          updateCloudUI();
          renderNowPlayingMeta();
          renderAllLists();
        }
      }
    });
  }

  function bindPlaylistActionDelegation(container) {
    if (!container) return;
    handleThumbErrorCapture(container);
    container.addEventListener("click", (e) => {
      const actionEl = e.target.closest("[data-pl-action]");
      const card = e.target.closest("[data-playlist-id]");
      if (!actionEl || !card) return;
      const action = actionEl.dataset.plAction;
      const id = card.dataset.playlistId;
      const pl = state.playlists.find(p => p.id === id);
      if (!pl) return;

      if (action === "open") {
        state.activePlaylistId = state.activePlaylistId === id ? null : id;
        renderPlaylistViews();
        renderSidebar();
        const detail = document.getElementById("yt-playlist-detail");
        if (detail && !detail.hidden) {
          detail.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      } else if (action === "play-all") {
        state.activePlaylistId = id;
        playCustomPlaylist(id, 0);
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else if (action === "share") {
        const shareUrl = getPlaylistShareUrl(pl);
        if (navigator.clipboard) {
          navigator.clipboard.writeText(shareUrl).then(() => {
            showToast("Playlist link copied! Anyone can open it anywhere.");
          }).catch(() => showToast(shareUrl));
        } else {
          showToast(shareUrl);
        }
      } else if (action === "delete") {
        if (window.confirm(`Delete playlist "${pl.name}"?`)) {
          deletePlaylist(id);
          showToast("Playlist deleted.");
        }
      }
    });
  }

  function bindEvents() {
    const omniForm = document.getElementById("yt-omni-form");
    const omniInput = document.getElementById("yt-omni-input");
    const omniClear = document.getElementById("yt-omni-clear");
    const omniPaste = document.getElementById("yt-omni-paste");
    const stageForm = document.getElementById("yt-stage-form");
    const stageInput = document.getElementById("yt-stage-input");
    const resumeBtn = document.getElementById("yt-btn-resume");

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
        renderPlaylistViews();
        renderBrowseGrid();
      });

      omniInput.addEventListener("paste", (e) => {
        const pasted = (e.clipboardData && e.clipboardData.getData("text")) || "";
        const parsed = parseYouTubeInput(pasted);
        if (parsed) {
          e.preventDefault();
          omniInput.value = pasted.trim();
          if (omniClear) omniClear.hidden = false;
          state.filterQuery = "";
          updateSearchHelper("");
          playItem(parsed, { autoplay: true });
          showToast("Playing pasted link! Pick a playlist below to save it.");
        }
      });
    }

    if (omniClear && omniInput) {
      omniClear.addEventListener("click", () => {
        omniInput.value = "";
        omniClear.hidden = true;
        state.filterQuery = "";
        updateSearchHelper("");
        renderPlaylistViews();
        renderBrowseGrid();
        omniInput.focus();
      });
    }

    if (omniPaste && omniInput) {
      omniPaste.addEventListener("click", async () => {
        if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
          showToast("Clipboard paste unavailable — use Ctrl+V / Cmd+V in the bar.");
          omniInput.focus();
          return;
        }
        try {
          const text = (await navigator.clipboard.readText()).trim();
          if (!text) {
            showToast("Clipboard is empty.");
            return;
          }
          omniInput.value = text;
          if (omniClear) omniClear.hidden = false;
          if (!handleUrlInputSubmission(text)) {
            state.filterQuery = text;
            updateSearchHelper(text);
            renderPlaylistViews();
            renderBrowseGrid();
          }
        } catch (err) {
          showToast("Allow clipboard access or press Ctrl+V / Cmd+V in the bar.");
          omniInput.focus();
        }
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
          renderPlaylistViews();
          renderBrowseGrid();
          if (getApiKey()) {
            runApiSearch(val);
          } else {
            showToast("Filtered local library — click 'Search on YouTube' or add an API key in Settings.");
          }
        }
      });
    }

    if (stageForm && stageInput) {
      stageInput.addEventListener("paste", (e) => {
        const pasted = (e.clipboardData && e.clipboardData.getData("text")) || "";
        const parsed = parseYouTubeInput(pasted);
        if (parsed) {
          e.preventDefault();
          stageInput.value = pasted.trim();
          playItem(parsed, { autoplay: true });
          showToast("Playing pasted link! Pick a playlist below to save it.");
        }
      });

      stageForm.addEventListener("submit", (e) => {
        e.preventDefault();
        if (!handleUrlInputSubmission(stageInput.value)) {
          showToast("Please enter a valid YouTube video or playlist URL / ID.");
        }
      });
    }

    const stageAddPlBtn = document.getElementById("yt-stage-add-pl");
    if (stageAddPlBtn && stageInput) {
      stageAddPlBtn.addEventListener("click", () => {
        const parsed = parseYouTubeInput(stageInput.value);
        if (!parsed) {
          showToast("Paste a YouTube link first, then click + Playlist.");
          stageInput.focus();
          return;
        }
        playItem(parsed, { autoplay: true });
        openSaveToPlaylistModal(parsed);
      });
    }

    if (resumeBtn) {
      resumeBtn.addEventListener("click", () => {
        if (state.history[0]) playItem(state.history[0], { autoplay: true });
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
        saveStorage({ markCloudDirty: false });
        syncModeButtons();
        showToast(state.embedMode === "nocookie" ? "Switched to Privacy-Enhanced (nocookie) embed." : "Switched to Standard YouTube embed.");
        if (state.current) playItem(state.current, { autoplay: true, recordHistory: false });
      });
    }

    // Watch controls
    const prevBtn = document.getElementById("yt-btn-prev");
    const nextBtn = document.getElementById("yt-btn-next");
    const autoBtn = document.getElementById("yt-btn-autoplay");
    const loopBtn = document.getElementById("yt-btn-loop");
    const speedSelect = document.getElementById("yt-speed-select");
    const theaterBtn = document.getElementById("yt-btn-theater");
    const fullscreenBtn = document.getElementById("yt-btn-fullscreen");
    const saveBtn = document.getElementById("yt-btn-save");
    const addToPlBtn = document.getElementById("yt-btn-add-to-playlist");
    const enqueueBtn = document.getElementById("yt-btn-enqueue-current");
    const renameBtn = document.getElementById("yt-btn-rename");
    const copyLinkBtn = document.getElementById("yt-btn-copy-link");
    const copyTimeBtn = document.getElementById("yt-btn-copy-time");

    if (prevBtn) prevBtn.addEventListener("click", playPrevInQueue);
    if (nextBtn) nextBtn.addEventListener("click", playNextInQueue);

    if (autoBtn) {
      autoBtn.addEventListener("click", () => {
        state.autoNext = !state.autoNext;
        saveStorage({ markCloudDirty: false });
        syncModeButtons();
      });
    }

    if (loopBtn) {
      loopBtn.addEventListener("click", () => {
        state.loop = !state.loop;
        saveStorage({ markCloudDirty: false });
        syncModeButtons();
      });
    }

    if (speedSelect) {
      speedSelect.addEventListener("change", () => {
        const rate = Number(speedSelect.value) || 1;
        state.playbackRate = rate;
        saveStorage({ markCloudDirty: false });
        applyPlaybackRate(state.ytPlayer);
        showToast(`Playback speed: ${rate}x`);
      });
    }

    if (theaterBtn) {
      theaterBtn.addEventListener("click", () => {
        state.theater = !state.theater;
        saveStorage({ markCloudDirty: false });
        syncModeButtons();
      });
    }

    if (fullscreenBtn) fullscreenBtn.addEventListener("click", toggleFullscreenPlayer);
    if (saveBtn) saveBtn.addEventListener("click", () => toggleSaveItem(state.current));
    if (addToPlBtn) addToPlBtn.addEventListener("click", () => openSaveToPlaylistModal(state.current));

    const quickPlChips = document.getElementById("yt-quick-pl-chips");
    const quickPlInlineForm = document.getElementById("yt-quick-pl-inline-form");
    const quickPlInlineInput = document.getElementById("yt-quick-pl-inline-input");

    if (quickPlChips) {
      quickPlChips.addEventListener("click", (e) => {
        const pill = e.target.closest("[data-quick-pl-id]");
        if (!pill || !state.current) return;
        const plId = pill.dataset.quickPlId;
        const pl = state.playlists.find(p => p.id === plId);
        if (!pl) return;
        const added = toggleTrackInPlaylist(plId, state.current);
        renderQuickPlaylistBar();
        showToast(added ? `Added to "${pl.name}"!` : `Removed from "${pl.name}".`);
      });
    }

    if (quickPlInlineForm && quickPlInlineInput) {
      quickPlInlineForm.addEventListener("submit", (e) => {
        e.preventDefault();
        if (!state.current) return;
        const name = quickPlInlineInput.value.trim();
        if (!name) return;
        const created = createPlaylist(name, "", state.current);
        quickPlInlineInput.value = "";
        if (created) {
          renderQuickPlaylistBar();
          showToast(`Created "${created.name}" and added video!`);
        }
      });
    }
    if (enqueueBtn) enqueueBtn.addEventListener("click", () => enqueueItem(state.current));

    if (renameBtn) {
      renameBtn.addEventListener("click", () => {
        if (!state.current) return;
        const nextTitle = window.prompt("Enter custom title for this item:", state.current.title);
        if (nextTitle && nextTitle.trim()) {
          const clean = nextTitle.trim().slice(0, 160);
          state.current.title = clean;
          [state.saved, state.queue, state.history].forEach(arr => {
            arr.forEach(i => { if (i.key === state.current.key) i.title = clean; });
          });
          state.playlists.forEach(pl => {
            pl.items.forEach(i => { if (i.key === state.current.key) i.title = clean; });
          });
          saveStorage({ markCloudDirty: true });
          updateCloudUI();
          renderNowPlayingMeta();
          renderAllLists();
          showToast("Title updated.");
        }
      });
    }

    const copyShare = (withTimestamp) => {
      if (!state.current) return;
      let sec = null;
      if (withTimestamp && state.ytPlayer && typeof state.ytPlayer.getCurrentTime === "function") {
        try { sec = Math.floor(state.ytPlayer.getCurrentTime()); } catch (e) {}
      }
      const url = getShareUrl(state.current, sec);
      if (navigator.clipboard) {
        navigator.clipboard.writeText(url).then(() => {
          showToast(withTimestamp && sec ? `Copied link at ${formatSeconds(sec)}!` : "Shareable link copied!");
        }).catch(() => showToast(url));
      } else {
        showToast(url);
      }
    };

    if (copyLinkBtn) copyLinkBtn.addEventListener("click", () => copyShare(false));
    if (copyTimeBtn) copyTimeBtn.addEventListener("click", () => copyShare(true));

    const dismissError = document.getElementById("yt-error-dismiss");
    if (dismissError) dismissError.addEventListener("click", hideErrorOverlay);

    // Video Notes & Timestamps
    const notesToggle = document.getElementById("yt-notes-toggle");
    const notesBody = document.getElementById("yt-notes-body");
    const notesInput = document.getElementById("yt-notes-input");
    const stampBtn = document.getElementById("yt-btn-stamp-time");
    const chipsBox = document.getElementById("yt-timestamp-chips");

    if (notesToggle && notesBody) {
      notesToggle.addEventListener("click", () => {
        state.notesOpen = notesBody.hidden;
        notesBody.hidden = !state.notesOpen;
        notesToggle.setAttribute("aria-expanded", String(state.notesOpen));
      });
    }

    if (notesInput) {
      notesInput.addEventListener("input", () => {
        if (!state.current) return;
        const val = notesInput.value.slice(0, 12000);
        if (val.trim()) state.notes[state.current.key] = val;
        else delete state.notes[state.current.key];
        saveStorage({ markCloudDirty: state.cloud.syncNotes });
        renderNotesSection();
      });
    }

    if (stampBtn && notesInput) {
      stampBtn.addEventListener("click", () => {
        if (!state.current) return;
        let currentSec = 0;
        if (state.ytPlayer && typeof state.ytPlayer.getCurrentTime === "function") {
          try { currentSec = Math.floor(state.ytPlayer.getCurrentTime()); } catch (e) {}
        }
        const stamp = `[${formatSeconds(currentSec)}] `;
        state.notesOpen = true;
        if (notesBody) notesBody.hidden = false;
        if (notesToggle) notesToggle.setAttribute("aria-expanded", "true");
        const prefix = notesInput.value && !notesInput.value.endsWith("\n") ? "\n" : "";
        notesInput.value = `${notesInput.value}${prefix}${stamp}`;
        state.notes[state.current.key] = notesInput.value;
        saveStorage({ markCloudDirty: state.cloud.syncNotes });
        renderNotesSection();
        notesInput.focus();
      });
    }

    if (chipsBox) {
      chipsBox.addEventListener("click", (e) => {
        const btn = e.target.closest(".yt-ts-chip");
        if (!btn) return;
        seekToSeconds(parseInt(btn.dataset.seconds || "0", 10));
      });
    }

    // Search Results section controls
    const closeSearchBtn = document.getElementById("yt-btn-close-search");
    const searchSection = document.getElementById("yt-search-results-section");
    if (closeSearchBtn && searchSection) {
      closeSearchBtn.addEventListener("click", () => { searchSection.hidden = true; });
    }

    // Playlists Strip & Detail Controls
    const newPlMainBtn = document.getElementById("yt-btn-new-playlist-main");
    const newPlSideBtn = document.getElementById("yt-btn-new-playlist-side");
    const refreshCloudBtn = document.getElementById("yt-btn-refresh-cloud");
    const detailPlayAll = document.getElementById("yt-detail-play-all");
    const detailQueueAll = document.getElementById("yt-detail-queue-all");
    const detailShare = document.getElementById("yt-detail-share");
    const detailEdit = document.getElementById("yt-detail-edit");
    const detailDelete = document.getElementById("yt-detail-delete");
    const detailClose = document.getElementById("yt-detail-close");

    if (newPlMainBtn) newPlMainBtn.addEventListener("click", () => openPlaylistModal(null));
    if (newPlSideBtn) newPlSideBtn.addEventListener("click", () => openPlaylistModal(null));
    if (refreshCloudBtn) refreshCloudBtn.addEventListener("click", () => pullFromCloud({ force: true, replace: !state.localDirty }));

    if (detailPlayAll) {
      detailPlayAll.addEventListener("click", () => {
        if (state.activePlaylistId) {
          playCustomPlaylist(state.activePlaylistId, 0);
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      });
    }
    if (detailQueueAll) {
      detailQueueAll.addEventListener("click", () => {
        if (state.activePlaylistId) queueCustomPlaylist(state.activePlaylistId);
      });
    }
    if (detailShare) {
      detailShare.addEventListener("click", () => {
        const pl = state.playlists.find(p => p.id === state.activePlaylistId);
        if (!pl) return;
        const shareUrl = getPlaylistShareUrl(pl);
        if (navigator.clipboard) {
          navigator.clipboard.writeText(shareUrl).then(() => {
            showToast("Shareable playlist link copied!");
          }).catch(() => showToast(shareUrl));
        } else {
          showToast(shareUrl);
        }
      });
    }
    if (detailEdit) {
      detailEdit.addEventListener("click", () => {
        if (state.activePlaylistId) openPlaylistModal(state.activePlaylistId);
      });
    }
    if (detailDelete) {
      detailDelete.addEventListener("click", () => {
        const pl = state.playlists.find(p => p.id === state.activePlaylistId);
        if (pl && window.confirm(`Delete playlist "${pl.name}"?`)) {
          deletePlaylist(pl.id);
          showToast("Playlist deleted.");
        }
      });
    }
    if (detailClose) {
      detailClose.addEventListener("click", () => {
        state.activePlaylistId = null;
        renderPlaylistViews();
        renderSidebar();
      });
    }

    bindPlaylistActionDelegation(document.getElementById("yt-playlists-grid"));
    bindCardGridDelegation(document.getElementById("yt-detail-tracks-grid"), { scrollOnPlay: true, playlistMode: true });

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

    const shuffleBtn = document.getElementById("yt-btn-shuffle-queue");
    if (shuffleBtn) {
      shuffleBtn.addEventListener("click", () => {
        for (let i = state.queue.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [state.queue[i], state.queue[j]] = [state.queue[j], state.queue[i]];
        }
        saveStorage({ markCloudDirty: false });
        renderNowPlayingMeta();
        renderSidebar();
        showToast("Up Next Queue shuffled.");
      });
    }

    const clearSideBtn = document.getElementById("yt-btn-clear-side");
    if (clearSideBtn) {
      clearSideBtn.addEventListener("click", () => {
        const label = state.activeSideTab === "queue" ? "Up Next Queue" : state.activeSideTab === "saved" ? "Saved Library" : "Watch History";
        if (!window.confirm(`Clear all items in ${label}?`)) return;
        state[state.activeSideTab] = [];
        saveStorage({ markCloudDirty: state.activeSideTab === "saved" });
        updateCloudUI();
        renderNowPlayingMeta();
        renderAllLists();
      });
    }

    const sideList = document.getElementById("yt-sidebar-list");
    if (sideList) {
      bindPlaylistActionDelegation(sideList);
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
        } else if (action === "add-playlist" && item) {
          openSaveToPlaylistModal(item);
        } else if (action === "move-up" && idx > 0) {
          const [moved] = state.queue.splice(idx, 1);
          state.queue.splice(idx - 1, 0, moved);
          saveStorage({ markCloudDirty: false });
          renderNowPlayingMeta();
          renderSidebar();
        } else if (action === "move-down" && idx >= 0 && idx < state.queue.length - 1) {
          const [moved] = state.queue.splice(idx, 1);
          state.queue.splice(idx + 1, 0, moved);
          saveStorage({ markCloudDirty: false });
          renderNowPlayingMeta();
          renderSidebar();
        } else if (action === "remove") {
          state[state.activeSideTab] = state[state.activeSideTab].filter((_, i) => i !== idx);
          saveStorage({ markCloudDirty: state.activeSideTab === "saved" });
          updateCloudUI();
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

    bindCardGridDelegation(document.getElementById("yt-video-grid"), { scrollOnPlay: true });
    bindCardGridDelegation(document.getElementById("yt-search-results-grid"), { scrollOnPlay: true });

    // Add URL Modal
    const addDialog = document.getElementById("yt-add-dialog");
    const addOpenBtn = document.getElementById("yt-btn-quick-add");
    const addCloseBtn = document.getElementById("yt-add-close");
    const addCancelBtn = document.getElementById("yt-add-cancel");
    const addForm = document.getElementById("yt-add-form");
    const addUrlInput = document.getElementById("yt-add-url");
    const addTitleInput = document.getElementById("yt-add-title");
    const addPlaylistWrap = document.getElementById("yt-add-playlist-select-wrap");
    const addPlaylistSelect = document.getElementById("yt-add-playlist-select");

    const closeAddDialog = () => {
      if (addDialog && addDialog.open) addDialog.close();
    };

    if (addForm && addPlaylistWrap) {
      addForm.addEventListener("change", (e) => {
        if (e.target && e.target.name === "yt-add-dest") {
          addPlaylistWrap.hidden = e.target.value !== "playlist";
        }
      });
    }

    if (addOpenBtn && addDialog) {
      addOpenBtn.addEventListener("click", () => {
        if (addUrlInput) addUrlInput.value = "";
        if (addTitleInput) addTitleInput.value = "";
        renderPlaylistViews();
        const checked = addForm ? addForm.querySelector('input[name="yt-add-dest"]:checked') : null;
        if (addPlaylistWrap) addPlaylistWrap.hidden = !(checked && checked.value === "playlist");
        addDialog.showModal();
        if (addUrlInput) addUrlInput.focus();
      });
    }
    if (addCloseBtn) addCloseBtn.addEventListener("click", closeAddDialog);
    if (addCancelBtn) addCancelBtn.addEventListener("click", closeAddDialog);
    if (addDialog) {
      addDialog.addEventListener("click", (e) => { if (e.target === addDialog) closeAddDialog(); });
    }

    if (addForm) {
      addForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const lines = (addUrlInput ? addUrlInput.value : "")
          .split(/\r?\n/)
          .map(l => l.trim())
          .filter(Boolean);
        const parsedItems = lines.map(parseYouTubeInput).filter(Boolean);

        if (!parsedItems.length) {
          showToast("No valid YouTube video or playlist URLs found.");
          return;
        }

        const customTitle = addTitleInput ? addTitleInput.value.trim() : "";
        if (customTitle && parsedItems.length === 1) {
          parsedItems[0].title = customTitle.slice(0, 160);
        }

        const dest = (addForm.querySelector('input[name="yt-add-dest"]:checked') || {}).value || "play";
        closeAddDialog();

        if (dest === "queue") {
          let added = 0;
          parsedItems.forEach(item => { if (enqueueItem(item, true)) added++; });
          showToast(`Added ${added} item(s) to Up Next Queue.`);
        } else if (dest === "saved") {
          let added = 0;
          parsedItems.forEach(item => {
            if (!state.saved.some(s => s.key === item.key)) {
              state.saved.unshift(item);
              added++;
            }
          });
          saveStorage({ markCloudDirty: true });
          updateCloudUI();
          renderAllLists();
          showToast(`Saved ${added} item(s) to Library.`);
        } else if (dest === "playlist") {
          let targetPl = addPlaylistSelect && addPlaylistSelect.value
            ? state.playlists.find(p => p.id === addPlaylistSelect.value)
            : null;
          if (!targetPl) {
            targetPl = createPlaylist("My Playlist");
          }
          let added = 0;
          parsedItems.forEach(item => {
            if (!targetPl.items.some(i => i.key === item.key)) {
              targetPl.items.push(item);
              added++;
            }
          });
          targetPl.updatedAt = Date.now();
          state.activePlaylistId = targetPl.id;
          saveStorage({ markCloudDirty: true });
          updateCloudUI();
          renderPlaylistViews();
          renderAllLists();
          showToast(`Added ${added} track(s) to "${targetPl.name}".`);
        } else {
          playItem(parsedItems[0], { autoplay: true });
          if (parsedItems.length > 1) {
            parsedItems.slice(1).forEach(item => enqueueItem(item, true));
            showToast(`Playing first item & queued ${parsedItems.length - 1} more.`);
          }
        }
      });
    }

    // Create / Edit Playlist Modal
    const plDialog = document.getElementById("yt-playlist-dialog");
    const plClose = document.getElementById("yt-playlist-close");
    const plCancel = document.getElementById("yt-playlist-cancel");
    const plForm = document.getElementById("yt-playlist-form");
    const plNameInput = document.getElementById("yt-playlist-name");
    const plDescInput = document.getElementById("yt-playlist-desc");

    if (plClose && plDialog) plClose.addEventListener("click", () => plDialog.close());
    if (plCancel && plDialog) plCancel.addEventListener("click", () => plDialog.close());
    if (plDialog) {
      plDialog.addEventListener("click", (e) => { if (e.target === plDialog) plDialog.close(); });
    }
    if (plForm) {
      plForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const name = plNameInput ? plNameInput.value.trim() : "";
        const desc = plDescInput ? plDescInput.value.trim() : "";
        if (!name) return;
        if (state.editingPlaylistId) {
          updatePlaylistInfo(state.editingPlaylistId, name, desc);
          showToast("Playlist updated!");
        } else {
          const created = createPlaylist(name, desc);
          if (created) showToast(`Playlist "${created.name}" created!`);
        }
        if (plDialog && plDialog.open) plDialog.close();
      });
    }

    // Save to Playlist Modal
    const savePlDialog = document.getElementById("yt-save-to-pl-dialog");
    const savePlClose = document.getElementById("yt-save-to-pl-close");
    const savePlDone = document.getElementById("yt-save-to-pl-done");
    const savePlList = document.getElementById("yt-save-to-pl-list");
    const quickCreateForm = document.getElementById("yt-quick-create-pl-form");
    const quickPlName = document.getElementById("yt-quick-pl-name");

    if (savePlClose && savePlDialog) savePlClose.addEventListener("click", () => savePlDialog.close());
    if (savePlDone && savePlDialog) savePlDone.addEventListener("click", () => savePlDialog.close());
    if (savePlDialog) {
      savePlDialog.addEventListener("click", (e) => { if (e.target === savePlDialog) savePlDialog.close(); });
    }
    if (savePlList) {
      savePlList.addEventListener("change", (e) => {
        const cb = e.target;
        if (!cb || cb.tagName !== "INPUT" || !state.saveToPlItem) return;
        const plId = cb.dataset.playlistId;
        if (plId) {
          toggleTrackInPlaylist(plId, state.saveToPlItem);
          renderSaveToPlaylistModal();
        }
      });
    }
    if (quickCreateForm && quickPlName) {
      quickCreateForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const name = quickPlName.value.trim();
        if (!name) return;
        const created = createPlaylist(name, "", state.saveToPlItem);
        quickPlName.value = "";
        if (created) {
          renderSaveToPlaylistModal();
          showToast(`Created "${created.name}" and added video!`);
        }
      });
    }

    // Cloud Sync Modal
    const cloudDialog = document.getElementById("yt-cloud-dialog");
    const cloudBtn = document.getElementById("yt-btn-cloud");
    const cloudClose = document.getElementById("yt-cloud-close");
    const cloudCancel = document.getElementById("yt-cloud-cancel");
    const cloudForm = document.getElementById("yt-cloud-form");
    const cloudUserInput = document.getElementById("yt-cloud-username");
    const cloudGistInput = document.getElementById("yt-cloud-gist-id");
    const cloudTokenInput = document.getElementById("yt-cloud-token");
    const cloudAutoInput = document.getElementById("yt-cloud-autosync");
    const cloudSyncNotesInput = document.getElementById("yt-cloud-sync-notes");
    const cloudPullBtn = document.getElementById("yt-btn-cloud-pull");
    const cloudPushBtn = document.getElementById("yt-btn-cloud-push");
    const cloudCopyLinkBtn = document.getElementById("yt-btn-cloud-copy-link");
    const cloudClearTokenBtn = document.getElementById("yt-btn-cloud-clear-token");

    const saveCloudFormFields = () => {
      if (cloudUserInput) {
        state.cloud.username = cloudUserInput.value.trim().replace(/^@/, "") || DEFAULT_CLOUD_USERNAME;
      }
      if (cloudGistInput) {
        const rawGist = cloudGistInput.value.trim();
        const gistMatch = rawGist.match(/([a-f0-9]{16,40})/i);
        state.cloud.gistId = gistMatch ? gistMatch[1] : "";
      }
      if (cloudTokenInput) {
        setCloudToken(cloudTokenInput.value);
      }
      if (cloudAutoInput) state.cloud.autoSync = cloudAutoInput.checked;
      if (cloudSyncNotesInput) state.cloud.syncNotes = cloudSyncNotesInput.checked;
      saveCloudConfig();
      updateCloudUI();
    };

    if (cloudBtn && cloudDialog) {
      cloudBtn.addEventListener("click", () => {
        if (cloudUserInput) cloudUserInput.value = state.cloud.username;
        if (cloudGistInput) cloudGistInput.value = state.cloud.gistId;
        if (cloudTokenInput) cloudTokenInput.value = getCloudToken();
        if (cloudAutoInput) cloudAutoInput.checked = state.cloud.autoSync;
        if (cloudSyncNotesInput) cloudSyncNotesInput.checked = state.cloud.syncNotes;
        updateCloudUI();
        cloudDialog.showModal();
      });
    }
    if (cloudClose && cloudDialog) cloudClose.addEventListener("click", () => cloudDialog.close());
    if (cloudCancel && cloudDialog) cloudCancel.addEventListener("click", () => cloudDialog.close());
    if (cloudDialog) {
      cloudDialog.addEventListener("click", (e) => { if (e.target === cloudDialog) cloudDialog.close(); });
    }
    if (cloudForm) {
      cloudForm.addEventListener("submit", (e) => {
        e.preventDefault();
        saveCloudFormFields();
        if (cloudDialog && cloudDialog.open) cloudDialog.close();
        showToast("Cloud sync configuration saved.");
      });
    }
    if (cloudPullBtn) {
      cloudPullBtn.addEventListener("click", async () => {
        saveCloudFormFields();
        await pullFromCloud({ force: true, replace: !state.localDirty });
      });
    }
    if (cloudPushBtn) {
      cloudPushBtn.addEventListener("click", async () => {
        saveCloudFormFields();
        await pushToCloud({ silent: false });
        if (cloudGistInput && state.cloud.gistId) cloudGistInput.value = state.cloud.gistId;
      });
    }
    if (cloudCopyLinkBtn) {
      cloudCopyLinkBtn.addEventListener("click", () => {
        saveCloudFormFields();
        const link = state.cloud.gistId
          ? `${getBaseHubUrl()}?gist=${encodeURIComponent(state.cloud.gistId)}`
          : getBaseHubUrl();
        if (navigator.clipboard) {
          navigator.clipboard.writeText(link).then(() => {
            showToast("Copied cross-device link!");
          }).catch(() => showToast(link));
        } else {
          showToast(link);
        }
      });
    }
    if (cloudClearTokenBtn) {
      cloudClearTokenBtn.addEventListener("click", () => {
        setCloudToken("");
        if (cloudTokenInput) cloudTokenInput.value = "";
        updateCloudUI();
        showToast("Removed GitHub token from this browser.");
      });
    }

    // Settings Modal (Optional API Key)
    const settingsDialog = document.getElementById("yt-settings-dialog");
    const settingsBtn = document.getElementById("yt-btn-settings");
    const inlineSettingsBtn = document.getElementById("yt-btn-open-settings-inline");
    const settingsClose = document.getElementById("yt-settings-close");
    const settingsForm = document.getElementById("yt-settings-form");
    const apiKeyInput = document.getElementById("yt-api-key-input");
    const clearKeyBtn = document.getElementById("yt-btn-clear-api-key");

    const openSettings = () => {
      if (!settingsDialog) return;
      if (apiKeyInput) apiKeyInput.value = getApiKey();
      settingsDialog.showModal();
      if (apiKeyInput) apiKeyInput.focus();
    };

    if (settingsBtn) settingsBtn.addEventListener("click", openSettings);
    if (inlineSettingsBtn) inlineSettingsBtn.addEventListener("click", openSettings);
    if (settingsClose && settingsDialog) settingsClose.addEventListener("click", () => settingsDialog.close());
    if (settingsDialog) {
      settingsDialog.addEventListener("click", (e) => { if (e.target === settingsDialog) settingsDialog.close(); });
    }
    if (settingsForm) {
      settingsForm.addEventListener("submit", (e) => {
        e.preventDefault();
        setApiKey(apiKeyInput ? apiKeyInput.value : "");
        if (settingsDialog && settingsDialog.open) settingsDialog.close();
        updateSearchHelper(state.filterQuery);
        showToast(getApiKey() ? "YouTube API search enabled in this browser!" : "API key removed.");
        if (getApiKey() && state.filterQuery) runApiSearch(state.filterQuery);
      });
    }
    if (clearKeyBtn) {
      clearKeyBtn.addEventListener("click", () => {
        setApiKey("");
        if (apiKeyInput) apiKeyInput.value = "";
        if (searchSection) searchSection.hidden = true;
        updateSearchHelper(state.filterQuery);
        if (settingsDialog && settingsDialog.open) settingsDialog.close();
        showToast("API key removed.");
      });
    }

    // Shortcuts Modal
    const shortcutsDialog = document.getElementById("yt-shortcuts-dialog");
    const shortcutsBtn = document.getElementById("yt-btn-shortcuts");
    const shortcutsClose = document.getElementById("yt-shortcuts-close");
    if (shortcutsBtn && shortcutsDialog) shortcutsBtn.addEventListener("click", () => shortcutsDialog.showModal());
    if (shortcutsClose && shortcutsDialog) shortcutsClose.addEventListener("click", () => shortcutsDialog.close());
    if (shortcutsDialog) {
      shortcutsDialog.addEventListener("click", (e) => { if (e.target === shortcutsDialog) shortcutsDialog.close(); });
    }

    // Export / Import JSON Backup
    const exportBtn = document.getElementById("yt-btn-export");
    const importBtn = document.getElementById("yt-btn-import");
    const importInput = document.getElementById("yt-import-file");

    if (exportBtn) {
      exportBtn.addEventListener("click", () => {
        const payload = JSON.stringify({
          exportedAt: new Date().toISOString(),
          playlists: state.playlists,
          saved: state.saved,
          queue: state.queue,
          history: state.history,
          notes: state.notes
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
          if (Array.isArray(parsed.playlists)) {
            const incomingPl = parsed.playlists.map(sanitizePlaylist).filter(Boolean);
            const seenPl = new Set(state.playlists.map(p => p.id));
            incomingPl.forEach(p => { if (!seenPl.has(p.id)) state.playlists.push(p); });
          }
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
          if (parsed.notes && typeof parsed.notes === "object") {
            Object.keys(parsed.notes).forEach(k => {
              if (!state.notes[k] && typeof parsed.notes[k] === "string" && parsed.notes[k].trim()) {
                state.notes[k] = parsed.notes[k].slice(0, 12000);
              }
            });
          }
          saveStorage({ markCloudDirty: true });
          updateCloudUI();
          renderNowPlayingMeta();
          renderNotesSection();
          renderAllLists();
          showToast("Library, playlists & notes imported successfully!");
        } catch (err) {
          showToast("Could not import JSON file.");
        } finally {
          importInput.value = "";
        }
      });
    }

    // Global YouTube-Style Keyboard Shortcuts
    document.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const active = document.activeElement;
      const isTyping = active && (
        active.tagName === "INPUT" ||
        active.tagName === "TEXTAREA" ||
        active.tagName === "SELECT" ||
        active.isContentEditable
      );
      if (isTyping || document.querySelector("dialog[open]")) return;

      const key = e.key;
      if (key === "/") {
        e.preventDefault();
        if (omniInput) {
          omniInput.focus();
          omniInput.select();
        }
        return;
      }
      if (key === "?") {
        e.preventDefault();
        if (shortcutsDialog) shortcutsDialog.showModal();
        return;
      }

      if (!state.current) return;

      if (key === "t" || key === "T") {
        e.preventDefault();
        state.theater = !state.theater;
        saveStorage({ markCloudDirty: false });
        syncModeButtons();
      } else if (key === "f" || key === "F") {
        e.preventDefault();
        toggleFullscreenPlayer();
      } else if (e.shiftKey && (key === "N" || key === "n")) {
        e.preventDefault();
        playNextInQueue();
      } else if (e.shiftKey && (key === "P" || key === "p")) {
        e.preventDefault();
        playPrevInQueue();
      } else if (key === "k" || key === "K" || key === " ") {
        if (state.ytPlayer && typeof state.ytPlayer.getPlayerState === "function") {
          e.preventDefault();
          const st = state.ytPlayer.getPlayerState();
          if (window.YT && st === window.YT.PlayerState.PLAYING) state.ytPlayer.pauseVideo();
          else state.ytPlayer.playVideo();
        }
      } else if (key === "m" || key === "M") {
        if (state.ytPlayer && typeof state.ytPlayer.isMuted === "function") {
          e.preventDefault();
          if (state.ytPlayer.isMuted()) {
            state.ytPlayer.unMute();
            showToast("Unmuted");
          } else {
            state.ytPlayer.mute();
            showToast("Muted");
          }
        }
      } else if (key === "j" || key === "J" || key === "ArrowLeft") {
        if (state.ytPlayer && typeof state.ytPlayer.getCurrentTime === "function") {
          e.preventDefault();
          const delta = (key === "ArrowLeft") ? 5 : 10;
          seekToSeconds(state.ytPlayer.getCurrentTime() - delta);
        }
      } else if (key === "l" || key === "L" || key === "ArrowRight") {
        if (state.ytPlayer && typeof state.ytPlayer.getCurrentTime === "function") {
          e.preventDefault();
          const delta = (key === "ArrowRight") ? 5 : 10;
          seekToSeconds(state.ytPlayer.getCurrentTime() + delta);
        }
      }
    });

    // Auto-retry pending sync on reconnect and softly refresh when returning to tab
    window.addEventListener("online", () => {
      if (state.localDirty && state.cloud.autoSync && getCloudToken()) {
        pushToCloud({ silent: true });
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && !state.localDirty) {
        pullFromCloud({ force: false, silent: true, replace: false });
      }
    });
  }

  async function initFromQueryParams() {
    const params = new URLSearchParams(window.location.search);
    const v = params.get("v") || "";
    const list = params.get("list") || "";
    const t = params.get("t") || params.get("start") || "";
    const q = params.get("q") || "";
    const gistParam = params.get("gist") || "";
    const plParam = params.get("pl") || "";
    const pldataParam = params.get("pldata") || "";

    if (gistParam && GIST_ID_RE.test(gistParam.trim())) {
      state.cloud.gistId = gistParam.trim();
      saveCloudConfig();
    }

    if (q) {
      const omniInput = document.getElementById("yt-omni-input");
      const omniClear = document.getElementById("yt-omni-clear");
      if (omniInput) omniInput.value = q;
      if (omniClear) omniClear.hidden = false;
      state.filterQuery = q.trim();
      updateSearchHelper(state.filterQuery);
    }

    if (pldataParam) {
      try {
        const decoded = decodeBase64Url(pldataParam);
        const imported = sanitizePlaylist({
          id: `shared-${Date.now().toString(36)}`,
          name: decoded.name || "Shared Playlist",
          description: decoded.description || "Shared via link",
          items: decoded.items || []
        });
        if (imported) {
          const existing = state.playlists.find(p => p.name === imported.name && p.items.length === imported.items.length);
          if (existing) {
            state.activePlaylistId = existing.id;
          } else {
            state.playlists.unshift(imported);
            state.activePlaylistId = imported.id;
            saveStorage({ markCloudDirty: false });
          }
        }
      } catch (e) {
        console.warn("Could not decode shared playlist parameter:", e);
      }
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

    // Automatically pull public Gist playlists & library on load
    await pullFromCloud({ force: Boolean(gistParam), silent: true, replace: false });

    if (plParam && state.playlists.some(p => p.id === plParam)) {
      state.activePlaylistId = plParam;
      renderPlaylistViews();
      renderSidebar();
      if (!VIDEO_ID_RE.test(v) && !PLAYLIST_ID_RE.test(list)) {
        const targetPl = state.playlists.find(p => p.id === plParam);
        if (targetPl && targetPl.items.length) {
          state.queue = targetPl.items.map(i => ({ ...i }));
          saveStorage({ markCloudDirty: false });
          playItem(state.queue[0], { autoplay: false, updateUrl: false });
        }
      }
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
    loadCloudConfig();
    syncModeButtons();
    updateCloudUI();
    bindEvents();
    renderAllLists();
    initFromQueryParams();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
