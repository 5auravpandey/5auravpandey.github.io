/**
 * YouTube Hub Controller for sauravpandey.me/youtube
 * Password-locked private study hub powered by Supabase Auth & Postgres RLS
 * for cross-device Playlists, Saved Library, Study Notes & Timestamps, and Queue playback.
 */

(function () {
  "use strict";

  const SUPABASE_URL = "https://ralhhxesmqarfjigqcvz.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_8TP1-Nn1VBQ6PYmuPszGWw_9jRXTkfB";
  const AUTH_STORAGE_KEY = "sb-ralhhxesmqarfjigqcvz-auth-token";
  const OWNER_EMAIL = "owner@sauravpandey.me";

  const STORAGE_KEY = "sp_youtube_hub_v2";
  const LEGACY_STORAGE_KEY = "sp_youtube_hub_v1";
  const API_KEY_STORAGE = "sp_youtube_api_key_v1";
  const THEME_STORAGE_KEY = "portfolio_theme";
  const MAX_HISTORY = 60;

  const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const PLAYLIST_ID_RE = /^[a-zA-Z0-9_-]{10,64}$/;
  const RAW_PLAYLIST_RE = /^(PL|UU|FL|RD|OLAK5uy_|LL)[a-zA-Z0-9_-]{8,64}$/;
  const TIMESTAMP_RE = /\b(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\b/g;

  let sbClient = null;
  let toastTimer = null;
  let eventsBound = false;
  let authListenerBound = false;
  let refreshPromise = null;
  const authQueueByKey = new Map();
  const noteSyncTimers = new Map();

  const state = {
    user: null,
    locked: true,
    cloudStatus: "connecting", // 'connecting' | 'synced' | 'offline' | 'error'
    cloudStatusText: "Connecting to Supabase...",
    cloudErrorDetail: "",
    lastSyncedAt: 0,
    syncInFlight: null,
    dirtyNoteKeys: [],
    current: null,
    queue: [],
    cloudPlaylists: [],
    localPlaylists: [],
    playlists: [],
    cloudSaved: [],
    localSaved: [],
    saved: [],
    history: [],
    notes: {},
    activeSideTab: "queue",
    activeBrowseTab: "all",
    activePlaylistId: null,
    editingPlaylistId: null,
    saveToPlItem: null,
    filterQuery: "",
    embedMode: "nocookie",
    autoNext: true,
    loop: false,
    playbackRate: 1,
    theater: false,
    notesOpen: false,
    ytPlayer: null,
    ytApiPromise: null,
    ytApiFailed: false,
    loadToken: 0,
    searchCache: new Map()
  };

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
    if (/^\d+$/.test(str)) return Math.max(0, parseInt(str, 10));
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

  function parseYouTubeInput(input) {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    if (VIDEO_ID_RE.test(trimmed)) return buildItem({ kind: "video", videoId: trimmed });
    if (RAW_PLAYLIST_RE.test(trimmed)) return buildItem({ kind: "playlist", listId: trimmed });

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
    const key = raw.kind === "playlist" && !vid ? `list:${list}` : `vid:${vid}`;
    return {
      id: raw.id || null,
      source: raw.source || "local",
      key,
      kind: raw.kind === "playlist" && !vid ? "playlist" : "video",
      videoId: vid,
      listId: list,
      startSeconds: Number.isFinite(Number(raw.startSeconds)) ? Math.max(0, Math.floor(Number(raw.startSeconds))) : 0,
      title: String(raw.title || (vid ? `YouTube Video (${vid})` : `YouTube Playlist (${list})`)).slice(0, 160),
      channel: String(raw.channel || "YouTube").slice(0, 80),
      isPublic: typeof raw.isPublic === "boolean" ? raw.isPublic : true,
      addedAt: Number(raw.addedAt) || Date.now()
    };
  }

  function sanitizeLocalPlaylist(raw) {
    if (!raw || typeof raw !== "object" || !raw.name) return null;
    const id = String(raw.id || `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 48);
    if (!id) return null;
    const items = Array.isArray(raw.items) ? raw.items.map(sanitizeStoredItem).filter(Boolean) : [];
    return {
      id,
      source: "local",
      isPublic: true,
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
    if (pl.source === "cloud" && pl.isPublic) {
      params.set("pl", String(pl.id));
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

  function rebuildMergedLists() {
    // Cloud playlists come first, followed by any pending/offline local playlists with items
    const hasCloud = state.cloudPlaylists.length > 0;
    const localToShow = state.localPlaylists.filter(p => !hasCloud || p.items.length > 0);
    state.playlists = [...state.cloudPlaylists, ...localToShow];

    const map = new Map();
    state.cloudSaved.forEach(i => map.set(i.key, i));
    state.localSaved.forEach(i => { if (!map.has(i.key)) map.set(i.key, i); });
    state.saved = Array.from(map.values());

    if (state.activePlaylistId && !state.playlists.some(p => String(p.id) === String(state.activePlaylistId))) {
      state.activePlaylistId = null;
    }
  }

  function createDefaultLocalWatchLater() {
    return {
      id: "local-watch-later",
      source: "local",
      isPublic: true,
      name: "Watch Later",
      description: "Saved in this browser (offline fallback)",
      items: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
  }

  function loadLocalStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
      if (!raw) {
        rebuildMergedLists();
        return;
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      if (Array.isArray(parsed.queue)) state.queue = parsed.queue.map(sanitizeStoredItem).filter(Boolean);
      if (Array.isArray(parsed.localSaved || parsed.saved)) {
        state.localSaved = (parsed.localSaved || parsed.saved).map(s => sanitizeStoredItem({ ...s, source: "local" })).filter(Boolean);
      }
      if (Array.isArray(parsed.localPlaylists || parsed.playlists)) {
        state.localPlaylists = (parsed.localPlaylists || parsed.playlists).map(sanitizeLocalPlaylist).filter(Boolean);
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
      if (Array.isArray(parsed.dirtyNoteKeys)) {
        state.dirtyNoteKeys = parsed.dirtyNoteKeys.filter(k => typeof k === "string" && k.trim());
      } else {
        state.dirtyNoteKeys = [];
      }
      if (parsed.embedMode === "nocookie" || parsed.embedMode === "standard") state.embedMode = parsed.embedMode;
      if (typeof parsed.autoNext === "boolean") state.autoNext = parsed.autoNext;
      if (typeof parsed.loop === "boolean") state.loop = parsed.loop;
      if (typeof parsed.theater === "boolean") state.theater = parsed.theater;
      if ([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].includes(Number(parsed.playbackRate))) {
        state.playbackRate = Number(parsed.playbackRate);
      }
    } catch (e) {
      console.warn("Could not read local YouTube hub storage:", e);
    }
    rebuildMergedLists();
  }

  function saveLocalStorage() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        queue: state.queue,
        localSaved: state.localSaved,
        localPlaylists: state.localPlaylists,
        history: state.history.slice(0, MAX_HISTORY),
        notes: state.notes,
        dirtyNoteKeys: state.dirtyNoteKeys,
        embedMode: state.embedMode,
        autoNext: state.autoNext,
        loop: state.loop,
        playbackRate: state.playbackRate,
        theater: state.theater
      }));
    } catch (e) {
      console.warn("Could not save local YouTube hub storage:", e);
    }
  }

  function markDirtyNote(itemKey) {
    if (!itemKey) return;
    if (!state.dirtyNoteKeys.includes(itemKey)) {
      state.dirtyNoteKeys.push(itemKey);
    }
  }

  function clearDirtyNote(itemKey) {
    if (!itemKey) return;
    const idx = state.dirtyNoteKeys.indexOf(itemKey);
    if (idx >= 0) {
      state.dirtyNoteKeys.splice(idx, 1);
      saveLocalStorage();
    }
  }

  /* ========================================================================
   * Supabase Auth Lock & Cloud Sync
   * ======================================================================== */

  function acquireInTabAuthLock(name, _acquireTimeout, fn) {
    const prev = authQueueByKey.get(name) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    const cleanup = run.finally(() => {
      if (authQueueByKey.get(name) === cleanup) authQueueByKey.delete(name);
    });
    authQueueByKey.set(name, cleanup);
    return run;
  }

  function createRestSupabaseFallback() {
    const authListeners = new Set();
    const readSession = () => {
      try {
        const raw = localStorage.getItem(AUTH_STORAGE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (e) { return null; }
    };
    const writeSession = (sess) => {
      try {
        if (sess) localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(sess));
        else localStorage.removeItem(AUTH_STORAGE_KEY);
      } catch (e) {}
    };
    const notify = (event, sess) => {
      authListeners.forEach((cb) => {
        try { cb(event, sess); } catch (e) {}
      });
    };
    const normalizeSession = (raw) => {
      if (!raw || !raw.access_token) return null;
      const expiresIn = Number(raw.expires_in) || 3600;
      return {
        access_token: raw.access_token,
        refresh_token: raw.refresh_token || "",
        token_type: raw.token_type || "bearer",
        expires_in: expiresIn,
        expires_at: raw.expires_at || Math.floor(Date.now() / 1000) + expiresIn,
        user: raw.user || null
      };
    };

    const auth = {
      onAuthStateChange(cb) {
        authListeners.add(cb);
        return { data: { subscription: { unsubscribe: () => authListeners.delete(cb) } } };
      },
      async refreshSession() {
        const current = readSession();
        if (!current || !current.refresh_token) {
          return { data: { session: null, user: null }, error: { message: "Session missing", status: 401 } };
        }
        try {
          const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
            method: "POST",
            headers: { apikey: SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({ refresh_token: current.refresh_token })
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) {
            return { data: { session: null, user: null }, error: { message: body.error_description || body.msg || "Refresh failed", status: res.status } };
          }
          const next = normalizeSession(body);
          writeSession(next);
          notify("TOKEN_REFRESHED", next);
          return { data: { session: next, user: next.user }, error: null };
        } catch (err) {
          return { data: { session: null, user: null }, error: { message: err.message || "Network error", status: 0 } };
        }
      },
      async getSession() {
        const current = readSession();
        if (!current) return { data: { session: null }, error: null };
        if (current.expires_at && current.expires_at * 1000 < Date.now() + 30000) {
          const ref = await auth.refreshSession();
          if (!ref.error && ref.data.session) return { data: { session: ref.data.session }, error: null };
        }
        return { data: { session: current }, error: null };
      },
      async getUser() {
        const sessRes = await auth.getSession();
        const token = sessRes.data.session && sessRes.data.session.access_token;
        if (!token) return { data: { user: null }, error: { message: "No session", status: 401 } };
        try {
          const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
            headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${token}` }
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) {
            return { data: { user: null }, error: { message: body.msg || body.error_description || "Unauthorized", status: res.status } };
          }
          return { data: { user: body }, error: null };
        } catch (err) {
          return { data: { user: null }, error: { message: err.message || "Network error", status: 0 } };
        }
      },
      async signInWithPassword({ email, password }) {
        try {
          const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
            method: "POST",
            headers: { apikey: SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({ email, password })
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) {
            return { data: { user: null, session: null }, error: { message: body.error_description || body.msg || "Invalid login credentials", status: res.status } };
          }
          const sess = normalizeSession(body);
          writeSession(sess);
          notify("SIGNED_IN", sess);
          return { data: { user: sess.user, session: sess }, error: null };
        } catch (err) {
          return { data: { user: null, session: null }, error: { message: err.message || "Network error", status: 0 } };
        }
      },
      async signOut() {
        const current = readSession();
        writeSession(null);
        notify("SIGNED_OUT", null);
        if (current && current.access_token) {
          fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, {
            method: "POST",
            headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${current.access_token}` }
          }).catch(() => {});
        }
        return { error: null };
      }
    };

    function from(table) {
      const q = {
        method: "GET",
        selectCols: "*",
        wantsReturn: false,
        filters: [],
        orders: [],
        body: null,
        upsertOpts: null,
        isSingle: false
      };
      const exec = async () => {
        const { data: sData } = await auth.getSession();
        const token = (sData.session && sData.session.access_token) || SUPABASE_PUBLISHABLE_KEY;
        const params = new URLSearchParams();
        if (q.method === "GET" || q.wantsReturn) params.set("select", q.selectCols.replace(/\s+/g, ""));
        if (q.upsertOpts && q.upsertOpts.onConflict) params.set("on_conflict", q.upsertOpts.onConflict);
        q.filters.forEach(([c, v]) => params.append(c, `eq.${v}`));
        q.orders.forEach(([c, asc]) => params.append("order", `${c}.${asc ? "asc" : "desc"}`));
        const headers = {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: `Bearer ${token}`
        };
        const prefers = [];
        if (q.upsertOpts) prefers.push("resolution=merge-duplicates");
        if (q.wantsReturn) prefers.push("return=representation");
        if (prefers.length) headers.Prefer = prefers.join(",");
        if (q.body !== null) headers["Content-Type"] = "application/json";
        const qs = params.toString();
        try {
          const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${qs ? `?${qs}` : ""}`, {
            method: q.method,
            headers,
            body: q.body !== null ? JSON.stringify(q.body) : undefined
          });
          const text = await res.text();
          let parsed = null;
          if (text) {
            try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
          }
          if (!res.ok) {
            const msg = (parsed && (parsed.message || parsed.hint || parsed.details)) || `HTTP ${res.status}`;
            return { data: null, error: { message: msg, code: parsed && parsed.code, status: res.status } };
          }
          const finalData = q.isSingle ? (Array.isArray(parsed) ? (parsed[0] || null) : parsed) : parsed;
          return { data: finalData, error: null };
        } catch (err) {
          return { data: null, error: { message: err.message || "Network error", status: 0 } };
        }
      };
      const builder = {
        select(cols = "*") { q.selectCols = cols; q.wantsReturn = true; return builder; },
        insert(payload) { q.method = "POST"; q.body = payload; return builder; },
        upsert(payload, opts = {}) { q.method = "POST"; q.body = payload; q.upsertOpts = opts; return builder; },
        update(patch) { q.method = "PATCH"; q.body = patch; return builder; },
        delete() { q.method = "DELETE"; return builder; },
        eq(col, val) { q.filters.push([col, val]); return builder; },
        order(col, opts = {}) { q.orders.push([col, opts.ascending !== false]); return builder; },
        single() { q.isSingle = true; return builder; },
        then(onFulfilled, onRejected) { return exec().then(onFulfilled, onRejected); }
      };
      return builder;
    }

    return { auth, from };
  }

  function initSupabaseClient() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").then(reg => reg.update()).catch(() => {});
    }

    if (window.supabase && typeof window.supabase.createClient === "function") {
      sbClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
          lock: acquireInTabAuthLock
        }
      });
    } else {
      sbClient = createRestSupabaseFallback();
    }

    if (!authListenerBound && sbClient && sbClient.auth && typeof sbClient.auth.onAuthStateChange === "function") {
      authListenerBound = true;
      sbClient.auth.onAuthStateChange((event, session) => {
        if (event === "SIGNED_OUT" && !state.locked) {
          lockHub({ skipSignOut: true, clearLocalCache: false });
        } else if (event === "TOKEN_REFRESHED" && session && session.user && session.user.email === OWNER_EMAIL) {
          state.user = session.user;
        }
      });
    }
  }

  function isAuthError(err) {
    if (!err) return false;
    const status = Number(err.status || 0);
    const code = String(err.code || "");
    const msg = String(err.message || err.error_description || "");
    if (status === 401 || status === 403 || code === "42501" || code === "PGRST301" || code === "PGRST302") {
      return true;
    }
    return /jwt|token|expired|not authenticated|permission denied|invalid_grant|refresh_token_not_found/i.test(msg);
  }

  async function refreshOwnerSession() {
    if (!sbClient || !sbClient.auth) return false;
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const { data, error } = await sbClient.auth.refreshSession();
        if (!error && data && data.session && data.user && data.user.email === OWNER_EMAIL) {
          state.user = data.user;
          return true;
        }
      } catch (e) {}
      return false;
    })().finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  async function runCloudQuery(operationFn) {
    if (!sbClient || !state.user) {
      return { data: null, error: { message: "Not authenticated", status: 401 } };
    }
    let res = await operationFn();
    if (res && res.error && isAuthError(res.error)) {
      const refreshed = await refreshOwnerSession();
      if (refreshed) {
        res = await operationFn();
      }
      if (res && res.error && isAuthError(res.error) && !state.locked) {
        await lockHub({ clearLocalCache: false, errorMessage: "Session expired — enter password" });
      }
    }
    return res;
  }

  function setLockChecking(isChecking) {
    const card = document.getElementById("yt-lock-card");
    if (card) card.classList.toggle("is-checking", Boolean(isChecking));
  }

  function setLockError(msg) {
    const errEl = document.getElementById("yt-lock-error");
    const card = document.getElementById("yt-lock-card");
    if (!errEl) return;
    if (!msg) {
      errEl.textContent = "";
      errEl.hidden = true;
      return;
    }
    errEl.textContent = msg;
    errEl.hidden = false;
    if (card) {
      card.classList.remove("is-shaking");
      void card.offsetWidth;
      card.classList.add("is-shaking");
    }
  }

  function showLockScreen({ focus = true, errorMessage = "" } = {}) {
    state.locked = true;
    setLockChecking(false);
    const lockScreen = document.getElementById("yt-lock-screen");
    const header = document.getElementById("yt-header");
    const layout = document.getElementById("yt-layout");
    const pwInput = document.getElementById("yt-lock-password");
    if (header) header.hidden = true;
    if (layout) layout.hidden = true;
    if (lockScreen) lockScreen.hidden = false;
    if (pwInput) {
      pwInput.value = "";
      pwInput.type = "password";
    }
    const toggleBtn = document.getElementById("yt-lock-toggle");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-pressed", "false");
      toggleBtn.setAttribute("aria-label", "Show password");
      toggleBtn.title = "Show password";
    }
    setLockError(errorMessage);
    if (focus && pwInput) {
      requestAnimationFrame(() => pwInput.focus());
    }
  }

  function hideLockScreen() {
    state.locked = false;
    setLockChecking(false);
    setLockError("");
    const lockScreen = document.getElementById("yt-lock-screen");
    const header = document.getElementById("yt-header");
    const layout = document.getElementById("yt-layout");
    const pwInput = document.getElementById("yt-lock-password");
    if (pwInput) pwInput.value = "";
    if (lockScreen) lockScreen.hidden = true;
    if (header) header.hidden = false;
    if (layout) layout.hidden = false;
  }

  async function flushPendingNotes() {
    if (!sbClient || !state.user || !noteSyncTimers.size) return;
    const pending = Array.from(noteSyncTimers.entries());
    pending.forEach(([key, timer]) => {
      clearTimeout(timer);
      noteSyncTimers.delete(key);
    });
    await Promise.all(pending.map(async ([itemKey]) => {
      const content = state.notes[itemKey] || "";
      const res = await runCloudQuery(() => {
        if (!content.trim()) {
          return sbClient.from("video_notes").delete().eq("item_key", itemKey);
        }
        return sbClient.from("video_notes").upsert({
          user_id: state.user.id,
          item_key: itemKey,
          content
        }, { onConflict: "user_id,item_key" });
      });
      if (res && !res.error) clearDirtyNote(itemKey);
    })).catch(() => {});
  }

  async function enterUnlockedHub(user) {
    if (!state.locked && state.user && state.user.id === user.id) return;
    state.user = user;
    hideLockScreen();
    loadLocalStorage();
    syncModeButtons();
    updateCloudUI();
    renderAllLists();
    await initFromQueryParamsAndCloud();
  }

  async function lockHub({ skipSignOut = false, clearLocalCache = false, errorMessage = "" } = {}) {
    await flushPendingNotes();
    hideErrorOverlay();
    destroyPlayer();
    document.querySelectorAll("dialog[open]").forEach(d => {
      try { d.close(); } catch (e) {}
    });

    const canClearLocal =
      clearLocalCache &&
      state.cloudStatus === "synced" &&
      state.dirtyNoteKeys.length === 0 &&
      state.localPlaylists.length === 0 &&
      state.localSaved.length === 0;
    state.loadToken++;
    state.user = null;
    state.locked = true;
    state.lastSyncedAt = 0;
    state.syncInFlight = null;
    state.cloudErrorDetail = "";
    state.current = null;
    state.queue = [];
    state.cloudPlaylists = [];
    state.localPlaylists = [];
    state.playlists = [];
    state.cloudSaved = [];
    state.localSaved = [];
    state.saved = [];
    state.history = [];
    state.notes = {};
    state.dirtyNoteKeys = [];
    state.activePlaylistId = null;
    state.editingPlaylistId = null;
    state.saveToPlItem = null;
    state.filterQuery = "";
    state.searchCache.clear();

    const omniInput = document.getElementById("yt-omni-input");
    const omniClear = document.getElementById("yt-omni-clear");
    const emptyStage = document.getElementById("yt-empty-stage");
    if (omniInput) omniInput.value = "";
    if (omniClear) omniClear.hidden = true;
    if (emptyStage) emptyStage.hidden = false;

    if (canClearLocal) {
      try {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      } catch (e) {}
    }

    renderNowPlayingMeta();
    renderNotesSection();
    renderPlaylistViews();
    renderAllLists();

    if (!skipSignOut && sbClient && sbClient.auth) {
      await sbClient.auth.signOut({ scope: "local" }).catch(() => {});
    }

    showLockScreen({ focus: true, errorMessage });
  }

  function mapSupabasePlaylistRow(row) {
    const rawItems = Array.isArray(row.playlist_items) ? row.playlist_items : [];
    const sorted = [...rawItems].sort((a, b) => (a.position - b.position) || (a.id - b.id));
    return {
      id: String(row.id),
      dbId: row.id,
      source: "cloud",
      isPublic: true,
      name: row.name,
      description: row.description || "",
      items: sorted.map(it => ({
        id: it.id,
        playlistId: row.id,
        source: "cloud",
        key: it.item_key,
        kind: it.kind,
        videoId: it.video_id || "",
        listId: it.list_id || "",
        startSeconds: it.start_seconds || 0,
        title: it.title,
        channel: it.channel || "YouTube",
        position: it.position || 0,
        addedAt: Date.parse(it.created_at || 0) || Date.now()
      })),
      createdAt: Date.parse(row.created_at || 0) || Date.now(),
      updatedAt: Date.parse(row.updated_at || 0) || Date.now()
    };
  }

  function mapSupabaseSavedRow(row) {
    return {
      id: row.id,
      source: "cloud",
      isPublic: true,
      key: row.item_key,
      kind: row.kind,
      videoId: row.video_id || "",
      listId: row.list_id || "",
      startSeconds: row.start_seconds || 0,
      title: row.title,
      channel: row.channel || "YouTube",
      addedAt: Date.parse(row.created_at || 0) || Date.now()
    };
  }

  async function syncPendingLocalToSupabase({ silent = true } = {}) {
    if (!sbClient || !state.user) return 0;

    const pendingLocalPls = state.localPlaylists.filter(
      p => !(p.id === "local-watch-later" && (!p.items || p.items.length === 0))
    );
    const dirtyNotes = state.dirtyNoteKeys.filter(k => k in state.notes || state.dirtyNoteKeys.includes(k));
    if (!pendingLocalPls.length && !state.localSaved.length && !dirtyNotes.length) return 0;

    let syncedCount = 0;
    const failedPlaylists = [];

    for (const localPl of pendingLocalPls) {
      let targetPl = state.cloudPlaylists.find(
        p => p.name.toLowerCase() === localPl.name.toLowerCase()
      );

      if (!targetPl) {
        const { data, error } = await runCloudQuery(() => (
          sbClient
            .from("playlists")
            .insert({
              user_id: state.user.id,
              name: localPl.name,
              description: localPl.description || "",
              is_public: true
            })
            .select("id, name, description, is_public, created_at, updated_at")
            .single()
        ));

        if (!error && data) {
          targetPl = mapSupabasePlaylistRow({ ...data, playlist_items: [] });
          state.cloudPlaylists.unshift(targetPl);
          syncedCount++;
        }
      }

      if (!targetPl) {
        failedPlaylists.push(localPl);
        continue;
      }

      const failedItems = [];
      let pos = targetPl.items.length;
      for (const it of localPl.items) {
        if (targetPl.items.some(existing => existing.key === it.key)) continue;
        const { error: itemErr } = await runCloudQuery(() => (
          sbClient
            .from("playlist_items")
            .upsert({
              playlist_id: targetPl.dbId,
              item_key: it.key,
              kind: it.kind,
              video_id: it.videoId || "",
              list_id: it.listId || "",
              start_seconds: it.startSeconds || 0,
              title: it.title,
              channel: it.channel || "YouTube",
              position: pos++
            }, { onConflict: "playlist_id,item_key" })
        ));
        if (!itemErr) syncedCount++;
        else failedItems.push(it);
      }

      if (failedItems.length) {
        failedPlaylists.push({ ...localPl, items: failedItems });
      }
    }

    const failedSaved = [];
    for (const localVid of state.localSaved) {
      const { error } = await runCloudQuery(() => (
        sbClient
          .from("saved_videos")
          .upsert({
            user_id: state.user.id,
            item_key: localVid.key,
            kind: localVid.kind,
            video_id: localVid.videoId || "",
            list_id: localVid.listId || "",
            start_seconds: localVid.startSeconds || 0,
            title: localVid.title,
            channel: localVid.channel || "YouTube",
            is_public: true
          }, { onConflict: "user_id,item_key" })
      ));
      if (!error) syncedCount++;
      else failedSaved.push(localVid);
    }

    for (const itemKey of [...state.dirtyNoteKeys]) {
      const content = state.notes[itemKey] || "";
      const res = await runCloudQuery(() => {
        if (!content.trim()) {
          return sbClient.from("video_notes").delete().eq("item_key", itemKey);
        }
        return sbClient.from("video_notes").upsert({
          user_id: state.user.id,
          item_key: itemKey,
          content
        }, { onConflict: "user_id,item_key" });
      });
      if (res && !res.error) {
        syncedCount++;
        clearDirtyNote(itemKey);
      }
    }

    state.localPlaylists = failedPlaylists;
    state.localSaved = failedSaved;
    saveLocalStorage();
    if (!silent && syncedCount > 0) {
      showToast(`Synced ${syncedCount} item(s)`);
    }
    return syncedCount;
  }

  async function loadCloudData({ silent = true } = {}) {
    if (!sbClient || !state.user || state.locked) {
      updateCloudUI();
      return;
    }

    if (state.syncInFlight) return state.syncInFlight;

    state.syncInFlight = (async () => {
      await flushPendingNotes();
      state.cloudStatus = "connecting";
      state.cloudStatusText = "Syncing with Supabase...";
      state.cloudErrorDetail = "";
      updateCloudUI();

      try {
        const [plRes, savedRes, notesRes] = await Promise.all([
          runCloudQuery(() => sbClient
            .from("playlists")
            .select("id, name, description, is_public, created_at, updated_at, playlist_items(id, item_key, kind, video_id, list_id, start_seconds, title, channel, position, created_at)")
            .order("updated_at", { ascending: false })),
          runCloudQuery(() => sbClient
            .from("saved_videos")
            .select("id, item_key, kind, video_id, list_id, start_seconds, title, channel, is_public, created_at")
            .order("created_at", { ascending: false })),
          runCloudQuery(() => sbClient
            .from("video_notes")
            .select("item_key, content"))
        ]);

        if (state.locked || !state.user) return;
        if (plRes.error) throw plRes.error;
        if (savedRes.error) throw savedRes.error;
        if (notesRes.error) throw notesRes.error;

        state.cloudPlaylists = (plRes.data || []).map(mapSupabasePlaylistRow);
        state.cloudSaved = (savedRes.data || []).map(mapSupabaseSavedRow);

        const cloudNotes = {};
        if (Array.isArray(notesRes.data)) {
          notesRes.data.forEach(n => {
            if (n.item_key && n.content) {
              cloudNotes[n.item_key] = n.content;
            }
          });
        }
        state.dirtyNoteKeys.forEach(k => {
          if (state.notes[k] && state.notes[k].trim()) {
            cloudNotes[k] = state.notes[k];
          } else {
            delete cloudNotes[k];
          }
        });
        state.notes = cloudNotes;

        const migrated = await syncPendingLocalToSupabase({ silent: true });
        if (migrated > 0 && state.user && !state.locked) {
          const [plRefetch, savedRefetch, notesRefetch] = await Promise.all([
            runCloudQuery(() => sbClient
              .from("playlists")
              .select("id, name, description, is_public, created_at, updated_at, playlist_items(id, item_key, kind, video_id, list_id, start_seconds, title, channel, position, created_at)")
              .order("updated_at", { ascending: false })),
            runCloudQuery(() => sbClient
              .from("saved_videos")
              .select("id, item_key, kind, video_id, list_id, start_seconds, title, channel, is_public, created_at")
              .order("created_at", { ascending: false })),
            runCloudQuery(() => sbClient
              .from("video_notes")
              .select("item_key, content"))
          ]);
          if (plRefetch && !plRefetch.error) state.cloudPlaylists = (plRefetch.data || []).map(mapSupabasePlaylistRow);
          if (savedRefetch && !savedRefetch.error) state.cloudSaved = (savedRefetch.data || []).map(mapSupabaseSavedRow);
          if (notesRefetch && !notesRefetch.error && Array.isArray(notesRefetch.data)) {
            const refreshedNotes = {};
            notesRefetch.data.forEach(n => {
              if (n.item_key && n.content) refreshedNotes[n.item_key] = n.content;
            });
            state.notes = refreshedNotes;
          }
        }

        // Drop empty local-watch-later placeholder once cloud playlists are loaded
        if (state.cloudPlaylists.length > 0 && state.localPlaylists.every(p => p.items.length === 0)) {
          if (state.localPlaylists.length > 0) {
            state.localPlaylists = [];
          }
        }

        saveLocalStorage();
        state.lastSyncedAt = Date.now();
        state.cloudStatus = "synced";
        state.cloudStatusText = `${state.cloudPlaylists.length} playlist${state.cloudPlaylists.length === 1 ? "" : "s"}`;

        rebuildMergedLists();
        updateCloudUI();
        renderNowPlayingMeta();
        renderNotesSection();
        renderAllLists();
        if (!silent) showToast("Synced");
      } catch (err) {
        console.warn("Supabase fetch error:", err);
        state.cloudStatus = "error";
        state.cloudErrorDetail = err && err.message ? err.message : "Network error";
        state.cloudStatusText = "Sync error";
        if (!state.cloudPlaylists.length && !state.localPlaylists.length) {
          state.localPlaylists = [createDefaultLocalWatchLater()];
        }
        rebuildMergedLists();
        updateCloudUI();
        renderNowPlayingMeta();
        renderAllLists();
        if (!silent) showToast(`Sync failed: ${state.cloudErrorDetail}`);
      } finally {
        state.syncInFlight = null;
      }
    })();

    return state.syncInFlight;
  }

  function updateCloudUI() {
    const cloudBtn = document.getElementById("yt-btn-cloud-sync");
    if (!cloudBtn) return;
    cloudBtn.classList.toggle("is-synced", state.cloudStatus === "synced");
    cloudBtn.classList.toggle("is-syncing", state.cloudStatus === "connecting");
    cloudBtn.classList.toggle("is-error", state.cloudStatus === "error" || state.cloudStatus === "offline");
    let statusLabel = "Syncing...";
    if (state.cloudStatus === "synced") {
      const timeStr = state.lastSyncedAt
        ? ` · ${new Date(state.lastSyncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
        : "";
      statusLabel = `Synced${timeStr} — click to refresh`;
    } else if (state.cloudStatus === "error" || state.cloudStatus === "offline") {
      statusLabel = state.cloudErrorDetail
        ? `Sync error (${state.cloudErrorDetail}) — click to retry`
        : "Offline — click to retry";
    }
    cloudBtn.title = statusLabel;
    cloudBtn.setAttribute("aria-label", statusLabel);
  }

  /* ========================================================================
   * YouTube Player Engine
   * ======================================================================== */

  function loadYouTubeIframeAPI() {
    if (window.YT && typeof window.YT.Player === "function") return Promise.resolve(window.YT);
    if (state.ytApiFailed) return Promise.reject(new Error("YouTube IFrame API unavailable"));
    if (state.ytApiPromise) return state.ytApiPromise;

    state.ytApiPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          state.ytApiFailed = true;
          reject(new Error("YouTube IFrame API timeout"));
        }
      }, 1500);

      const prevReady = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = function () {
        if (typeof prevReady === "function") { try { prevReady(); } catch (e) {} }
        if (!settled) { settled = true; clearTimeout(timer); resolve(window.YT); }
      };

      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.async = true;
      script.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          state.ytApiFailed = true;
          reject(new Error("YouTube IFrame API failed"));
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
    const switchBtn = document.getElementById("yt-error-switch-embed");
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
    if (switchBtn) {
      switchBtn.textContent = state.embedMode === "nocookie"
        ? "Try Standard Embed (youtube.com)"
        : "Try No-Cookie Embed (youtube-nocookie.com)";
    }
    overlay.hidden = false;
  }

  async function syncItemMetadata(key, title, channel) {
    if (!title && !channel) return;
    let changed = false;
    let updatedTitle = "";
    let updatedChannel = "";

    const applyUpdate = (obj) => {
      if (!obj || obj.key !== key) return;
      if (title && (obj.title.startsWith("YouTube Video (") || obj.title.startsWith("YouTube Playlist ("))) {
        obj.title = title.slice(0, 160);
        updatedTitle = obj.title;
        changed = true;
      }
      if (channel && obj.channel === "YouTube") {
        obj.channel = channel.slice(0, 80);
        updatedChannel = obj.channel;
        changed = true;
      }
    };

    applyUpdate(state.current);
    state.saved.forEach(applyUpdate);
    state.localSaved.forEach(applyUpdate);
    state.cloudSaved.forEach(applyUpdate);
    state.queue.forEach(applyUpdate);
    state.history.forEach(applyUpdate);
    state.playlists.forEach(pl => pl.items.forEach(applyUpdate));

    if (changed) {
      saveLocalStorage();
      renderNowPlayingMeta();
      renderPlaylistViews();
      renderAllLists();

      // Persist resolved YouTube metadata to Supabase rows
      if (sbClient && state.user && state.cloudStatus !== "offline" && (updatedTitle || updatedChannel)) {
        const patch = {};
        if (updatedTitle) patch.title = updatedTitle;
        if (updatedChannel) patch.channel = updatedChannel;

        runCloudQuery(() => sbClient.from("playlist_items").update(patch).eq("item_key", key));
        runCloudQuery(() => sbClient.from("saved_videos").update(patch).eq("item_key", key));
      }
    }
  }

  function updatePlaylistPosition(player) {
    const posEl = document.getElementById("yt-now-playlist-pos");
    const sublineEl = document.getElementById("yt-watch-subline");
    const channelEl = document.getElementById("yt-now-channel");
    if (!posEl || !player) return;
    try {
      if (typeof player.getPlaylist === "function" && typeof player.getPlaylistIndex === "function") {
        const list = player.getPlaylist();
        const idx = player.getPlaylistIndex();
        if (Array.isArray(list) && list.length > 1 && idx >= 0) {
          posEl.textContent = `${idx + 1} / ${list.length}`;
          posEl.hidden = false;
          if (sublineEl) sublineEl.hidden = false;
          return;
        }
      }
    } catch (e) {}
    posEl.hidden = true;
    if (sublineEl && channelEl) sublineEl.hidden = channelEl.hidden;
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
            const sublineEl = document.getElementById("yt-watch-subline");
            if (titleEl) titleEl.textContent = data.title;
            if (channelEl && data.author) {
              channelEl.textContent = data.author;
              channelEl.hidden = false;
              if (sublineEl) sublineEl.hidden = false;
            }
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
    saveLocalStorage();
  }

  async function toggleSaveItem(item) {
    if (!item) return;

    if (sbClient && state.user) {
      const existing = state.cloudSaved.find(s => s.key === item.key);
      if (existing) {
        const { error } = await runCloudQuery(() => (
          sbClient
            .from("saved_videos")
            .delete()
            .eq("id", existing.id)
        ));
        if (!error) {
          state.cloudSaved = state.cloudSaved.filter(s => s.id !== existing.id);
          rebuildMergedLists();
          renderNowPlayingMeta();
          renderAllLists();
          showToast("Removed from Saved");
          return;
        }
        state.cloudStatus = "error";
        state.cloudErrorDetail = error.message || "Delete failed";
        updateCloudUI();
        showToast(`Could not remove from cloud: ${state.cloudErrorDetail}`);
        return;
      } else {
        const { data, error } = await runCloudQuery(() => (
          sbClient
            .from("saved_videos")
            .upsert({
              user_id: state.user.id,
              item_key: item.key,
              kind: item.kind,
              video_id: item.videoId || "",
              list_id: item.listId || "",
              start_seconds: item.startSeconds || 0,
              title: item.title,
              channel: item.channel || "YouTube",
              is_public: true
            }, { onConflict: "user_id,item_key" })
            .select("*")
            .single()
        ));
        if (!error && data) {
          state.cloudSaved = state.cloudSaved.filter(s => s.key !== item.key);
          state.cloudSaved.unshift(mapSupabaseSavedRow(data));
          state.localSaved = state.localSaved.filter(s => s.key !== item.key);
          state.cloudStatus = "synced";
          state.lastSyncedAt = Date.now();
          saveLocalStorage();
          updateCloudUI();
          rebuildMergedLists();
          renderNowPlayingMeta();
          renderAllLists();
          showToast("Saved to Library");
          return;
        }
        state.cloudStatus = "error";
        state.cloudErrorDetail = (error && error.message) || "Save failed";
        updateCloudUI();
      }
    }

    const exists = state.localSaved.some(s => s.key === item.key);
    if (exists) {
      state.localSaved = state.localSaved.filter(s => s.key !== item.key);
      showToast("Removed from Saved");
    } else {
      state.localSaved.unshift({ ...item, source: "local", addedAt: Date.now() });
      showToast("Saved locally (sync pending)");
    }
    saveLocalStorage();
    rebuildMergedLists();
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
    saveLocalStorage();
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
        if (typeof state.ytPlayer.playVideo === "function") state.ytPlayer.playVideo();
        return;
      } catch (e) {}
    }
    if (state.current) {
      playItem({ ...state.current, startSeconds: target }, { autoplay: true, recordHistory: false });
    }
  }

  /* ========================================================================
   * Custom Playlists CRUD (Supabase Cloud + Local Fallback)
   * ======================================================================== */

  function isOwnerOfPlaylist(pl) {
    return Boolean(pl);
  }

  async function createPlaylist(name, description = "", initialItem = null) {
    const cleanName = (name || "").trim().slice(0, 80);
    if (!cleanName) return null;
    const cleanDesc = (description || "").trim().slice(0, 240);
    const cleanInitial = initialItem ? sanitizeStoredItem(initialItem) : null;

    if (sbClient && state.user) {
      const { data, error } = await runCloudQuery(() => (
        sbClient
          .from("playlists")
          .insert({
            user_id: state.user.id,
            name: cleanName,
            description: cleanDesc,
            is_public: true
          })
          .select("id, name, description, is_public, created_at, updated_at")
          .single()
      ));

      if (!error && data) {
        const newPl = mapSupabasePlaylistRow({ ...data, playlist_items: [] });
        if (cleanInitial) {
          const { data: itemRow, error: itemErr } = await runCloudQuery(() => (
            sbClient
              .from("playlist_items")
              .insert({
                playlist_id: newPl.dbId,
                item_key: cleanInitial.key,
                kind: cleanInitial.kind,
                video_id: cleanInitial.videoId || "",
                list_id: cleanInitial.listId || "",
                start_seconds: cleanInitial.startSeconds || 0,
                title: cleanInitial.title,
                channel: cleanInitial.channel || "YouTube",
                position: 0
              })
              .select("*")
              .single()
          ));

          if (!itemErr && itemRow) {
            newPl.items.push({
              ...cleanInitial,
              id: itemRow.id,
              playlistId: newPl.dbId,
              source: "cloud",
              position: 0
            });
          }
        }

        state.cloudPlaylists.unshift(newPl);
        state.activePlaylistId = newPl.id;
        state.cloudStatus = "synced";
        state.lastSyncedAt = Date.now();
        updateCloudUI();
        rebuildMergedLists();
        renderPlaylistViews();
        renderAllLists();
        return newPl;
      }

      state.cloudStatus = "error";
      state.cloudErrorDetail = (error && error.message) || "Create failed";
      updateCloudUI();
      showToast("Saved locally (cloud sync pending)");
    }

    const localPl = {
      id: `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      source: "local",
      isPublic: true,
      name: cleanName,
      description: cleanDesc,
      items: cleanInitial ? [cleanInitial] : [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    state.localPlaylists.unshift(localPl);
    state.activePlaylistId = localPl.id;
    saveLocalStorage();
    rebuildMergedLists();
    renderPlaylistViews();
    renderAllLists();
    return localPl;
  }

  async function updatePlaylistInfo(id, name, description) {
    const pl = state.playlists.find(p => String(p.id) === String(id));
    if (!pl) return false;

    const cleanName = (name || "").trim().slice(0, 80) || pl.name;
    const cleanDesc = (description || "").trim().slice(0, 240);

    if (pl.source === "cloud" && sbClient && state.user) {
      const { error } = await runCloudQuery(() => (
        sbClient
          .from("playlists")
          .update({ name: cleanName, description: cleanDesc, is_public: true })
          .eq("id", pl.dbId)
      ));

      if (error) {
        showToast(`Could not update playlist: ${error.message}`);
        return false;
      }
      state.lastSyncedAt = Date.now();
      updateCloudUI();
    }

    pl.name = cleanName;
    pl.description = cleanDesc;
    pl.updatedAt = Date.now();
    if (pl.source === "local") saveLocalStorage();
    rebuildMergedLists();
    renderPlaylistViews();
    renderAllLists();
    return true;
  }

  async function deletePlaylist(id) {
    const pl = state.playlists.find(p => String(p.id) === String(id));
    if (!pl) return;

    if (pl.source === "cloud" && sbClient && state.user) {
      const { error } = await runCloudQuery(() => (
        sbClient
          .from("playlists")
          .delete()
          .eq("id", pl.dbId)
      ));

      if (error) {
        showToast(`Could not delete playlist: ${error.message}`);
        return;
      }
      state.cloudPlaylists = state.cloudPlaylists.filter(p => p.id !== pl.id);
      state.lastSyncedAt = Date.now();
      updateCloudUI();
    } else {
      state.localPlaylists = state.localPlaylists.filter(p => p.id !== pl.id);
      saveLocalStorage();
    }

    if (String(state.activePlaylistId) === String(pl.id)) state.activePlaylistId = null;
    rebuildMergedLists();
    renderPlaylistViews();
    renderAllLists();
    showToast("Playlist deleted.");
  }

  async function toggleTrackInPlaylist(playlistId, rawItem) {
    const pl = state.playlists.find(p => String(p.id) === String(playlistId));
    const clean = sanitizeStoredItem(rawItem);
    if (!pl || !clean) return null;

    const idx = pl.items.findIndex(i => i.key === clean.key);

    if (pl.source === "cloud" && sbClient && state.user) {
      if (idx >= 0) {
        const { error } = await runCloudQuery(() => (
          sbClient
            .from("playlist_items")
            .delete()
            .eq("playlist_id", pl.dbId)
            .eq("item_key", clean.key)
        ));
        if (error) {
          showToast(`Could not remove video: ${error.message}`);
          return null;
        }
        pl.items.splice(idx, 1);
        pl.updatedAt = Date.now();
        await runCloudQuery(() => sbClient.from("playlists").update({ updated_at: new Date().toISOString() }).eq("id", pl.dbId));
        state.lastSyncedAt = Date.now();
        updateCloudUI();
        renderPlaylistViews();
        renderAllLists();
        return false;
      } else {
        const position = pl.items.length;
        const { data, error } = await runCloudQuery(() => (
          sbClient
            .from("playlist_items")
            .upsert({
              playlist_id: pl.dbId,
              item_key: clean.key,
              kind: clean.kind,
              video_id: clean.videoId || "",
              list_id: clean.listId || "",
              start_seconds: clean.startSeconds || 0,
              title: clean.title,
              channel: clean.channel || "YouTube",
              position
            }, { onConflict: "playlist_id,item_key" })
            .select("*")
            .single()
        ));

        if (error) {
          showToast(`Could not save video: ${error.message}`);
          return null;
        }
        pl.items.push({
          ...clean,
          id: data.id,
          playlistId: pl.dbId,
          source: "cloud",
          position
        });
        pl.updatedAt = Date.now();
        await runCloudQuery(() => sbClient.from("playlists").update({ updated_at: new Date().toISOString() }).eq("id", pl.dbId));
        state.lastSyncedAt = Date.now();
        updateCloudUI();
        renderPlaylistViews();
        renderAllLists();
        return true;
      }
    }

    // Local browser playlist fallback
    let added = false;
    if (idx >= 0) {
      pl.items.splice(idx, 1);
    } else {
      pl.items.push(clean);
      added = true;
    }
    pl.updatedAt = Date.now();
    saveLocalStorage();
    renderPlaylistViews();
    renderAllLists();
    return added;
  }

  async function reorderPlaylistTrack(playlistId, idx, delta) {
    const pl = state.playlists.find(p => String(p.id) === String(playlistId));
    if (!pl) return;
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= pl.items.length) return;

    const [moved] = pl.items.splice(idx, 1);
    pl.items.splice(nextIdx, 0, moved);
    pl.items.forEach((it, i) => { it.position = i; });
    pl.updatedAt = Date.now();

    if (pl.source === "cloud" && sbClient && state.user) {
      await Promise.all(pl.items.map((it, i) => (
        runCloudQuery(() => (
          sbClient.from("playlist_items")
            .update({ position: i })
            .eq("playlist_id", pl.dbId)
            .eq("item_key", it.key)
        ))
      )));
    } else {
      saveLocalStorage();
    }

    renderPlaylistViews();
    renderAllLists();
  }

  function playCustomPlaylist(playlistId, startIndex = 0) {
    const pl = state.playlists.find(p => String(p.id) === String(playlistId));
    if (!pl || !pl.items.length) {
      showToast("This playlist has no tracks yet.");
      return;
    }
    const safeIdx = Math.max(0, Math.min(startIndex, pl.items.length - 1));
    state.queue = pl.items.map(i => ({ ...i }));
    saveLocalStorage();
    playItem(state.queue[safeIdx], { autoplay: true });
    showToast(`Playing "${pl.name}" (${pl.items.length} tracks)`);
  }

  function queueCustomPlaylist(playlistId) {
    const pl = state.playlists.find(p => String(p.id) === String(playlistId));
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

    const existing = editId ? state.playlists.find(p => String(p.id) === String(editId)) : null;

    state.editingPlaylistId = editId;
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
      listEl.innerHTML = `<div class="yt-muted" style="font-size: 13px; padding: 8px 0;">No playlists yet. Create one below!</div>`;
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

    const titleEl = document.getElementById("yt-now-title");
    const sublineEl = document.getElementById("yt-watch-subline");
    const channelEl = document.getElementById("yt-now-channel");
    const saveBtn = document.getElementById("yt-btn-save");
    const prevBtn = document.getElementById("yt-btn-prev");
    const nextBtn = document.getElementById("yt-btn-next");
    const posEl = document.getElementById("yt-now-playlist-pos");

    const hasChannel = Boolean(item.channel && item.channel !== "YouTube");
    if (posEl && item.kind !== "playlist" && !item.listId) posEl.hidden = true;
    if (titleEl) titleEl.textContent = item.title;
    if (channelEl) {
      channelEl.textContent = hasChannel ? item.channel : "";
      channelEl.hidden = !hasChannel;
    }
    if (sublineEl) {
      sublineEl.hidden = !hasChannel && (!posEl || posEl.hidden);
    }

    const isSaved = state.saved.some(s => s.key === item.key);
    if (saveBtn) {
      saveBtn.textContent = isSaved ? "★ Saved" : "☆ Save";
      saveBtn.classList.toggle("is-active", isSaved);
    }

    const qIdx = state.queue.findIndex(q => q.key === item.key);
    const hasQueueNav = state.queue.length > 1;
    if (prevBtn) {
      prevBtn.hidden = !hasQueueNav;
      prevBtn.disabled = !(qIdx > 0);
    }
    if (nextBtn) {
      nextBtn.hidden = !hasQueueNav;
      nextBtn.disabled = !(hasQueueNav && (qIdx === -1 || qIdx < state.queue.length - 1));
    }

    renderQuickPlaylistBar();
  }

  function renderQuickPlaylistBar() {
    const chipsEl = document.getElementById("yt-quick-pl-chips");
    if (!chipsEl || !state.current) return;

    if (!state.playlists.length) {
      chipsEl.innerHTML = `<span class="yt-muted" style="font-size: 12px;">Create a playlist &#8594;</span>`;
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
      preview.textContent = firstLine ? firstLine.slice(0, 90) : "";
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
    const badgeText = item.kind === "playlist" ? "Playlist" : (item.listId ? "Mix" : "");
    if (thumb) {
      return `
        <img src="${escapeHTML(thumb)}" alt="${escapeHTML(item.title)}" loading="lazy" class="yt-thumb-img">
        ${badgeText ? `<span class="yt-thumb-badge">${badgeText}</span>` : ""}
      `;
    }
    return `
      <div class="yt-thumb-fallback">
        <span>&#9654;</span>
        ${badgeText ? `<span>${badgeText}</span>` : ""}
      </div>
    `;
  }

  function renderVideoCardHTML(item, options = {}) {
    const { allowDelete = true, playlistMode = false, canEditTrack = true, index = 0, total = 0 } = options;
    const isPlaying = state.current && state.current.key === item.key;
    const isSaved = state.saved.some(s => s.key === item.key);
    const hasChannel = Boolean(item.channel && item.channel !== "YouTube");
    return `
      <article class="yt-video-card ${isPlaying ? "is-playing" : ""}" data-key="${escapeHTML(item.key)}" data-index="${index}">
        <button type="button" class="yt-thumb-btn" data-action="play" title="Watch ${escapeHTML(item.title)}">
          ${renderThumbHTML(item)}
        </button>
        <div class="yt-card-body">
          <h3 class="yt-card-title" data-action="play" title="${escapeHTML(item.title)}">${escapeHTML(item.title)}</h3>
          ${hasChannel ? `<div class="yt-card-meta">${escapeHTML(item.channel)}</div>` : ""}
          <div class="yt-card-actions">
            <div class="yt-card-action-group">
              <button type="button" class="yt-ghost-btn" data-action="enqueue" title="Add to queue">+ Queue</button>
              <button type="button" class="yt-ghost-btn" data-action="add-playlist" title="Save to playlist">List</button>
              ${!playlistMode ? `<button type="button" class="yt-ghost-btn" data-action="toggle-save" title="${isSaved ? "Remove bookmark" : "Save"}">${isSaved ? "★" : "☆"}</button>` : ""}
            </div>
            <div class="yt-card-action-group">
              ${playlistMode && canEditTrack ? `
                <button type="button" class="yt-ghost-btn" data-action="move-up" title="Move left" ${index === 0 ? "disabled" : ""}>&#8592;</button>
                <button type="button" class="yt-ghost-btn" data-action="move-down" title="Move right" ${index === total - 1 ? "disabled" : ""}>&#8594;</button>
              ` : ""}
              ${allowDelete && (!playlistMode || canEditTrack) ? `<button type="button" class="yt-ghost-btn" data-action="delete" title="Remove">&times;</button>` : ""}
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
        : `<option value="">Watch Later (auto-created)</option>`;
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
            ${state.filterQuery ? "No playlists match your search." : "No playlists yet. Click \"+ New Playlist\" to create one."}
          </div>
        `;
      } else {
        grid.innerHTML = filteredPlaylists.map(pl => {
          const cover = getPlaylistCoverUrl(pl);
          const isSelected = String(state.activePlaylistId) === String(pl.id);
          const countLabel = `${pl.items.length} ${pl.items.length === 1 ? "video" : "videos"}`;
          return `
            <article class="yt-playlist-card ${isSelected ? "is-selected" : ""}" data-playlist-id="${escapeHTML(pl.id)}">
              <button type="button" class="yt-playlist-cover" data-pl-action="open" title="Open ${escapeHTML(pl.name)}">
                ${cover ? `<img src="${escapeHTML(cover)}" alt="${escapeHTML(pl.name)}" loading="lazy" class="yt-thumb-img">` : `<div class="yt-thumb-fallback"><span>&#9776;</span></div>`}
                <span class="yt-playlist-count-pill">${escapeHTML(countLabel)}</span>
              </button>
              <div class="yt-playlist-card-body">
                <h3 class="yt-card-title" data-pl-action="open">${escapeHTML(pl.name)}</h3>
                ${pl.description ? `<div class="yt-card-meta">${escapeHTML(pl.description)}</div>` : ""}
                <div class="yt-card-actions">
                  <button type="button" class="yt-ghost-btn" data-pl-action="play-all">&#9654; Play</button>
                  <button type="button" class="yt-ghost-btn" data-pl-action="share" title="Copy link">Share</button>
                </div>
              </div>
            </article>
          `;
        }).join("");
      }
    }

    if (detailSection) {
      const activePl = state.activePlaylistId
        ? state.playlists.find(p => String(p.id) === String(state.activePlaylistId))
        : null;
      if (!activePl) {
        detailSection.hidden = true;
      } else {
        detailSection.hidden = false;
        const canEdit = isOwnerOfPlaylist(activePl);
        const countEl = document.getElementById("yt-detail-count");
        const titleEl = document.getElementById("yt-detail-title");
        const descEl = document.getElementById("yt-detail-desc");
        const tracksGrid = document.getElementById("yt-detail-tracks-grid");
        const editBtn = document.getElementById("yt-detail-edit");
        const delBtn = document.getElementById("yt-detail-delete");

        if (countEl) countEl.textContent = `${activePl.items.length} ${activePl.items.length === 1 ? "video" : "videos"}`;
        if (titleEl) titleEl.textContent = activePl.name;
        if (descEl) {
          descEl.textContent = activePl.description || "";
          descEl.hidden = !activePl.description;
        }
        if (editBtn) editBtn.hidden = !canEdit;
        if (delBtn) delBtn.hidden = !canEdit;

        if (tracksGrid) {
          if (!activePl.items.length) {
            tracksGrid.innerHTML = `<div class="yt-grid-empty">This playlist is empty. Play a video and click its playlist pill to add it.</div>`;
          } else {
            tracksGrid.innerHTML = activePl.items.map((item, idx) =>
              renderVideoCardHTML(item, { allowDelete: true, playlistMode: true, canEditTrack: canEdit, index: idx, total: activePl.items.length })
            ).join("");
          }
        }
      }
    }
  }

  function renderSidebar() {
    const listEl = document.getElementById("yt-sidebar-list");
    const toolbar = document.getElementById("yt-sidebar-toolbar");
    const statusEl = document.getElementById("yt-sidebar-status");
    const clearBtn = document.getElementById("yt-btn-clear-side");
    const shuffleBtn = document.getElementById("yt-btn-shuffle-queue");

    const qCount = document.getElementById("yt-queue-count");
    const hCount = document.getElementById("yt-history-count");
    if (qCount) qCount.textContent = String(state.queue.length);
    if (hCount) hCount.textContent = String(state.history.length);

    if (!listEl) return;

    const tab = state.activeSideTab === "history" ? "history" : "queue";
    const items = state[tab] || [];
    if (toolbar) toolbar.hidden = items.length === 0;
    if (statusEl) {
      statusEl.textContent = tab === "queue" ? `${items.length} queued` : `${items.length} watched`;
    }
    if (clearBtn) clearBtn.hidden = items.length === 0;
    if (shuffleBtn) shuffleBtn.hidden = !(tab === "queue" && items.length > 1);

    if (!items.length) {
      const emptyMsg = tab === "queue" ? "Up next is empty" : "No watch history";
      listEl.innerHTML = `<div class="yt-side-empty">${escapeHTML(emptyMsg)}</div>`;
      return;
    }

    listEl.innerHTML = items.map((item, idx) => {
      const isActive = state.current && state.current.key === item.key;
      const hasChannel = Boolean(item.channel && item.channel !== "YouTube");
      return `
        <div class="yt-side-item ${isActive ? "is-active" : ""}" data-key="${escapeHTML(item.key)}" data-index="${idx}">
          <button type="button" class="yt-side-thumb" data-action="play" title="Play ${escapeHTML(item.title)}">
            ${renderThumbHTML(item)}
          </button>
          <div class="yt-side-info">
            <div class="yt-side-title" data-action="play" title="${escapeHTML(item.title)}">${escapeHTML(item.title)}</div>
            ${hasChannel ? `<div class="yt-side-sub">${escapeHTML(item.channel)}</div>` : ""}
            <div class="yt-side-actions">
              ${tab === "queue" ? `
                <button type="button" class="yt-side-icon-btn" data-action="move-up" title="Move up" ${idx === 0 ? "disabled" : ""}>&#8593;</button>
                <button type="button" class="yt-side-icon-btn" data-action="move-down" title="Move down" ${idx === items.length - 1 ? "disabled" : ""}>&#8595;</button>
              ` : `
                <button type="button" class="yt-side-icon-btn" data-action="enqueue" title="Add to queue">+</button>
                <button type="button" class="yt-side-icon-btn" data-action="add-playlist" title="Add to playlist">List</button>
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
        ? `No matches for "${state.filterQuery}".`
        : "Saved and watched videos appear here.";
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

  function updateSearchHelper() {}

  async function runApiSearch(query) {
    const apiKey = getApiKey();
    if (!apiKey) return;

    const section = document.getElementById("yt-search-results-section");
    const grid = document.getElementById("yt-search-results-grid");
    const label = document.getElementById("yt-api-query-label");
    if (!section || !grid) return;

    const clean = query.trim();
    if (!clean) return;

    section.hidden = false;
    if (label) label.textContent = clean;

    const cacheKey = clean.toLowerCase();
    if (state.searchCache.has(cacheKey)) {
      renderSearchResults(state.searchCache.get(cacheKey));
      return;
    }

    grid.innerHTML = `<div class="yt-grid-empty">Searching...</div>`;

    try {
      const endpoint = new URL("https://www.googleapis.com/youtube/v3/search");
      endpoint.searchParams.set("part", "snippet");
      endpoint.searchParams.set("type", "video,playlist");
      endpoint.searchParams.set("maxResults", "12");
      endpoint.searchParams.set("q", clean);
      endpoint.searchParams.set("key", apiKey);

      const res = await fetch(endpoint.toString());
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);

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
    if (metaTheme) metaTheme.setAttribute("content", isLight ? "#fafaf9" : "#0b0c0e");
    try { localStorage.setItem(THEME_STORAGE_KEY, isLight ? "light" : "dark"); } catch (e) {}
  }

  function syncModeButtons() {
    const layout = document.getElementById("yt-layout");
    const theaterBtn = document.getElementById("yt-btn-theater");
    const speedSelect = document.getElementById("yt-speed-select");
    const embedBtn = document.getElementById("yt-btn-embed-mode");
    const embedLabel = document.getElementById("yt-embed-mode-label");

    if (layout) layout.classList.toggle("is-theater", state.theater);
    if (theaterBtn) {
      theaterBtn.setAttribute("aria-pressed", String(state.theater));
      theaterBtn.classList.toggle("is-active", state.theater);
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
        reorderPlaylistTrack(state.activePlaylistId, idx, -1);
      } else if (action === "move-down" && playlistMode && state.activePlaylistId) {
        reorderPlaylistTrack(state.activePlaylistId, idx, 1);
      } else if (action === "delete") {
        if (playlistMode && state.activePlaylistId) {
          toggleTrackInPlaylist(state.activePlaylistId, item);
        } else {
          const cloudHit = state.cloudSaved.find(s => s.key === key);
          if (cloudHit && sbClient && state.user) {
            sbClient.from("saved_videos").delete().eq("id", cloudHit.id).then(() => {});
            state.cloudSaved = state.cloudSaved.filter(s => s.id !== cloudHit.id);
          }
          state.localSaved = state.localSaved.filter(i => i.key !== key);
          state.history = state.history.filter(i => i.key !== key);
          saveLocalStorage();
          rebuildMergedLists();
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
      const pl = state.playlists.find(p => String(p.id) === String(id));
      if (!pl) return;

      if (action === "open") {
        state.activePlaylistId = String(state.activePlaylistId) === String(id) ? null : id;
        renderPlaylistViews();
        renderSidebar();
        const detail = document.getElementById("yt-playlist-detail");
        if (detail && !detail.hidden) detail.scrollIntoView({ behavior: "smooth", block: "nearest" });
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
        }
      }
    });
  }

  function scheduleNoteSave(itemKey, content) {
    if (!itemKey) return;
    markDirtyNote(itemKey);
    saveLocalStorage();
    if (!sbClient || !state.user) return;
    const prev = noteSyncTimers.get(itemKey);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(async () => {
      noteSyncTimers.delete(itemKey);
      if (!state.user || state.locked) return;
      const res = await runCloudQuery(() => {
        if (!content.trim()) {
          return sbClient.from("video_notes").delete().eq("item_key", itemKey);
        }
        return sbClient.from("video_notes").upsert({
          user_id: state.user.id,
          item_key: itemKey,
          content
        }, { onConflict: "user_id,item_key" });
      });
      if (res && !res.error) {
        clearDirtyNote(itemKey);
        state.lastSyncedAt = Date.now();
        if (state.cloudStatus === "error") state.cloudStatus = "synced";
        updateCloudUI();
      } else if (res && res.error) {
        state.cloudStatus = "error";
        state.cloudErrorDetail = res.error.message || "Note sync failed";
        updateCloudUI();
      }
    }, 650);
    noteSyncTimers.set(itemKey, timer);
  }

  function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;

    const lockForm = document.getElementById("yt-lock-form");
    const lockPwInput = document.getElementById("yt-lock-password");
    const lockToggleBtn = document.getElementById("yt-lock-toggle");
    const lockSubmitBtn = document.getElementById("yt-lock-submit");
    const lockBtn = document.getElementById("yt-btn-lock");

    if (lockToggleBtn && lockPwInput) {
      lockToggleBtn.addEventListener("click", () => {
        const show = lockPwInput.type === "password";
        lockPwInput.type = show ? "text" : "password";
        lockToggleBtn.setAttribute("aria-pressed", show ? "true" : "false");
        lockToggleBtn.setAttribute("aria-label", show ? "Hide password" : "Show password");
        lockToggleBtn.title = show ? "Hide password" : "Show password";
        lockPwInput.focus();
      });
    }

    if (lockPwInput) {
      lockPwInput.addEventListener("input", () => setLockError(""));
    }

    if (lockForm && lockPwInput) {
      lockForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const rawPassword = lockPwInput.value;
        if (!rawPassword) {
          setLockError("Enter password");
          lockPwInput.focus();
          return;
        }
        if (!sbClient || !sbClient.auth) {
          setLockError("Authentication unavailable offline");
          return;
        }
        setLockError("");
        if (lockSubmitBtn) lockSubmitBtn.disabled = true;
        try {
          const { data, error } = await sbClient.auth.signInWithPassword({
            email: OWNER_EMAIL,
            password: rawPassword
          });
          if (error || !data || !data.user || data.user.email !== OWNER_EMAIL) {
            setLockError("Incorrect password");
            lockPwInput.focus();
            lockPwInput.select();
            return;
          }
          await enterUnlockedHub(data.user);
        } catch (err) {
          setLockError("Could not verify password");
        } finally {
          if (lockSubmitBtn) lockSubmitBtn.disabled = false;
        }
      });
    }

    if (lockBtn) {
      lockBtn.addEventListener("click", () => {
        lockHub({ clearLocalCache: true });
      });
    }
    const omniForm = document.getElementById("yt-omni-form");
    const omniInput = document.getElementById("yt-omni-input");
    const omniClear = document.getElementById("yt-omni-clear");
    const emptyFocusBtn = document.getElementById("yt-empty-focus-btn");
    const resumeBtn = document.getElementById("yt-btn-resume");
    const cloudSyncBtn = document.getElementById("yt-btn-cloud-sync");

    if (emptyFocusBtn && omniInput) {
      emptyFocusBtn.addEventListener("click", () => {
        omniInput.focus();
        omniInput.select();
      });
    }

    if (cloudSyncBtn) {
      cloudSyncBtn.addEventListener("click", () => loadCloudData({ silent: false }));
    }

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
            showToast("Filtered library");
          }
        }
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
        saveLocalStorage();
        syncModeButtons();
        showToast(state.embedMode === "nocookie" ? "Switched to Privacy-Enhanced (nocookie) embed." : "Switched to Standard YouTube embed.");
        if (state.current) playItem(state.current, { autoplay: true, recordHistory: false });
      });
    }

    // Watch controls
    const prevBtn = document.getElementById("yt-btn-prev");
    const nextBtn = document.getElementById("yt-btn-next");
    const speedSelect = document.getElementById("yt-speed-select");
    const theaterBtn = document.getElementById("yt-btn-theater");
    const saveBtn = document.getElementById("yt-btn-save");
    const addToPlBtn = document.getElementById("yt-btn-add-to-playlist");
    const enqueueBtn = document.getElementById("yt-btn-enqueue-current");
    const renameBtn = document.getElementById("yt-btn-rename");
    const copyLinkBtn = document.getElementById("yt-btn-copy-link");

    if (prevBtn) prevBtn.addEventListener("click", playPrevInQueue);
    if (nextBtn) nextBtn.addEventListener("click", playNextInQueue);

    if (speedSelect) {
      speedSelect.addEventListener("change", () => {
        const rate = Number(speedSelect.value) || 1;
        state.playbackRate = rate;
        saveLocalStorage();
        applyPlaybackRate(state.ytPlayer);
        showToast(`${rate}x`);
      });
    }

    if (theaterBtn) {
      theaterBtn.addEventListener("click", () => {
        state.theater = !state.theater;
        saveLocalStorage();
        syncModeButtons();
      });
    }

    if (saveBtn) saveBtn.addEventListener("click", () => toggleSaveItem(state.current));
    if (addToPlBtn) addToPlBtn.addEventListener("click", () => openSaveToPlaylistModal(state.current));
    if (enqueueBtn) enqueueBtn.addEventListener("click", () => enqueueItem(state.current));

    const quickPlChips = document.getElementById("yt-quick-pl-chips");
    const quickPlInlineForm = document.getElementById("yt-quick-pl-inline-form");
    const quickPlInlineInput = document.getElementById("yt-quick-pl-inline-input");

    if (quickPlChips) {
      quickPlChips.addEventListener("click", async (e) => {
        const pill = e.target.closest("[data-quick-pl-id]");
        if (!pill || !state.current) return;
        const plId = pill.dataset.quickPlId;
        const pl = state.playlists.find(p => String(p.id) === String(plId));
        if (!pl) return;
        const added = await toggleTrackInPlaylist(plId, state.current);
        if (added !== null) {
          renderQuickPlaylistBar();
          showToast(added ? `Added to "${pl.name}"!` : `Removed from "${pl.name}".`);
        }
      });
    }

    if (quickPlInlineForm && quickPlInlineInput) {
      quickPlInlineForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!state.current) return;
        const name = quickPlInlineInput.value.trim();
        if (!name) return;
        const created = await createPlaylist(name, "", state.current);
        quickPlInlineInput.value = "";
        if (created) {
          renderQuickPlaylistBar();
          showToast(`Created "${created.name}" and added video!`);
        }
      });
    }

    if (renameBtn) {
      renameBtn.addEventListener("click", async () => {
        if (!state.current) return;
        const nextTitle = window.prompt("Enter custom title for this item:", state.current.title);
        if (nextTitle && nextTitle.trim()) {
          const clean = nextTitle.trim().slice(0, 160);
          state.current.title = clean;
          [state.saved, state.localSaved, state.cloudSaved, state.queue, state.history].forEach(arr => {
            arr.forEach(i => { if (i.key === state.current.key) i.title = clean; });
          });
          state.playlists.forEach(pl => {
            pl.items.forEach(i => { if (i.key === state.current.key) i.title = clean; });
          });
          saveLocalStorage();

          if (sbClient && state.user && state.cloudStatus !== "offline") {
            await runCloudQuery(() => sbClient.from("playlist_items").update({ title: clean }).eq("item_key", state.current.key));
            await runCloudQuery(() => sbClient.from("saved_videos").update({ title: clean }).eq("item_key", state.current.key));
          }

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

    const dismissError = document.getElementById("yt-error-dismiss");
    const switchEmbedError = document.getElementById("yt-error-switch-embed");
    if (dismissError) dismissError.addEventListener("click", hideErrorOverlay);
    if (switchEmbedError) {
      switchEmbedError.addEventListener("click", () => {
        state.embedMode = state.embedMode === "nocookie" ? "standard" : "nocookie";
        saveLocalStorage();
        syncModeButtons();
        hideErrorOverlay();
        showToast(state.embedMode === "nocookie" ? "Switched to No-Cookie embed." : "Switched to Standard embed.");
        if (state.current) playItem(state.current, { autoplay: true, recordHistory: false });
      });
    }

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
        saveLocalStorage();
        scheduleNoteSave(state.current.key, val);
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
        saveLocalStorage();
        scheduleNoteSave(state.current.key, notesInput.value);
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
    const detailPlayAll = document.getElementById("yt-detail-play-all");
    const detailQueueAll = document.getElementById("yt-detail-queue-all");
    const detailShare = document.getElementById("yt-detail-share");
    const detailEdit = document.getElementById("yt-detail-edit");
    const detailDelete = document.getElementById("yt-detail-delete");
    const detailClose = document.getElementById("yt-detail-close");

    if (newPlMainBtn) newPlMainBtn.addEventListener("click", () => openPlaylistModal(null));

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
        const pl = state.playlists.find(p => String(p.id) === String(state.activePlaylistId));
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
        const pl = state.playlists.find(p => String(p.id) === String(state.activePlaylistId));
        if (pl && window.confirm(`Delete playlist "${pl.name}"?`)) {
          deletePlaylist(pl.id);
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
        saveLocalStorage();
        renderNowPlayingMeta();
        renderSidebar();
        showToast("Up Next Queue shuffled.");
      });
    }

    const clearSideBtn = document.getElementById("yt-btn-clear-side");
    if (clearSideBtn) {
      clearSideBtn.addEventListener("click", () => {
        const label = state.activeSideTab === "queue" ? "Up Next" : "History";
        if (!window.confirm(`Clear ${label}?`)) return;
        if (state.activeSideTab === "queue") state.queue = [];
        else state.history = [];
        saveLocalStorage();
        rebuildMergedLists();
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
          saveLocalStorage();
          renderNowPlayingMeta();
          renderSidebar();
        } else if (action === "move-down" && idx >= 0 && idx < state.queue.length - 1) {
          const [moved] = state.queue.splice(idx, 1);
          state.queue.splice(idx + 1, 0, moved);
          saveLocalStorage();
          renderNowPlayingMeta();
          renderSidebar();
        } else if (action === "remove") {
          if (state.activeSideTab === "queue") state.queue.splice(idx, 1);
          else if (state.activeSideTab === "history") state.history.splice(idx, 1);
          else if (state.activeSideTab === "saved" && item) toggleSaveItem(item);
          saveLocalStorage();
          rebuildMergedLists();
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

    const closeAddDialog = () => { if (addDialog && addDialog.open) addDialog.close(); };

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
    if (addDialog) addDialog.addEventListener("click", (e) => { if (e.target === addDialog) closeAddDialog(); });

    if (addForm) {
      addForm.addEventListener("submit", async (e) => {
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
        if (customTitle && parsedItems.length === 1) parsedItems[0].title = customTitle.slice(0, 160);

        const dest = (addForm.querySelector('input[name="yt-add-dest"]:checked') || {}).value || "play";
        closeAddDialog();

        if (dest === "queue") {
          let added = 0;
          parsedItems.forEach(item => { if (enqueueItem(item, true)) added++; });
          showToast(`Added ${added} item(s) to Up Next Queue.`);
        } else if (dest === "saved") {
          for (const item of parsedItems) {
            await toggleSaveItem(item);
          }
        } else if (dest === "playlist") {
          let targetPl = addPlaylistSelect && addPlaylistSelect.value
            ? state.playlists.find(p => String(p.id) === String(addPlaylistSelect.value))
            : null;
          if (!targetPl) {
            targetPl = await createPlaylist("My Playlist");
          }
          if (targetPl) {
            let added = 0;
            for (const item of parsedItems) {
              if (!targetPl.items.some(i => i.key === item.key)) {
                const res = await toggleTrackInPlaylist(targetPl.id, item);
                if (res === true) added++;
              }
            }
            state.activePlaylistId = targetPl.id;
            renderPlaylistViews();
            showToast(`Added ${added} track(s) to "${targetPl.name}".`);
          }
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
    if (plDialog) plDialog.addEventListener("click", (e) => { if (e.target === plDialog) plDialog.close(); });
    if (plForm) {
      plForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = plNameInput ? plNameInput.value.trim() : "";
        const desc = plDescInput ? plDescInput.value.trim() : "";
        if (!name) return;
        if (state.editingPlaylistId) {
          const ok = await updatePlaylistInfo(state.editingPlaylistId, name, desc);
          if (ok) showToast("Playlist updated!");
        } else {
          const created = await createPlaylist(name, desc, null);
          if (created) {
            showToast(`Created "${created.name}"`);
          }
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
    if (savePlDialog) savePlDialog.addEventListener("click", (e) => { if (e.target === savePlDialog) savePlDialog.close(); });
    if (savePlList) {
      savePlList.addEventListener("change", async (e) => {
        const cb = e.target;
        if (!cb || cb.tagName !== "INPUT" || !state.saveToPlItem) return;
        const plId = cb.dataset.playlistId;
        if (plId) {
          await toggleTrackInPlaylist(plId, state.saveToPlItem);
          renderSaveToPlaylistModal();
        }
      });
    }
    if (quickCreateForm && quickPlName) {
      quickCreateForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = quickPlName.value.trim();
        if (!name) return;
        const created = await createPlaylist(name, "", state.saveToPlItem);
        quickPlName.value = "";
        if (created) {
          renderSaveToPlaylistModal();
          showToast(`Created "${created.name}" and added video!`);
        }
      });
    }

    const settingsDialog = document.getElementById("yt-settings-dialog");
    const settingsBtn = document.getElementById("yt-btn-settings");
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
    if (settingsClose && settingsDialog) settingsClose.addEventListener("click", () => settingsDialog.close());
    if (settingsDialog) settingsDialog.addEventListener("click", (e) => { if (e.target === settingsDialog) settingsDialog.close(); });
    if (settingsForm) {
      settingsForm.addEventListener("submit", (e) => {
        e.preventDefault();
        setApiKey(apiKeyInput ? apiKeyInput.value : "");
        if (settingsDialog && settingsDialog.open) settingsDialog.close();
        showToast(getApiKey() ? "API search enabled" : "API key removed");
        if (getApiKey() && state.filterQuery) runApiSearch(state.filterQuery);
      });
    }
    if (clearKeyBtn) {
      clearKeyBtn.addEventListener("click", () => {
        setApiKey("");
        if (apiKeyInput) apiKeyInput.value = "";
        if (searchSection) searchSection.hidden = true;
        if (settingsDialog && settingsDialog.open) settingsDialog.close();
        showToast("API key removed");
      });
    }

    const shortcutsDialog = document.getElementById("yt-shortcuts-dialog");
    const shortcutsClose = document.getElementById("yt-shortcuts-close");
    if (shortcutsClose && shortcutsDialog) shortcutsClose.addEventListener("click", () => shortcutsDialog.close());
    if (shortcutsDialog) shortcutsDialog.addEventListener("click", (e) => { if (e.target === shortcutsDialog) shortcutsDialog.close(); });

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
            const incomingPl = parsed.playlists.map(sanitizeLocalPlaylist).filter(Boolean);
            const seenPl = new Set(state.localPlaylists.map(p => p.name.toLowerCase()));
            incomingPl.forEach(p => { if (!seenPl.has(p.name.toLowerCase())) state.localPlaylists.push(p); });
          }
          if (Array.isArray(parsed.saved)) {
            const incoming = parsed.saved.map(s => sanitizeStoredItem({ ...s, source: "local" })).filter(Boolean);
            const seen = new Set(state.localSaved.map(s => s.key));
            incoming.forEach(i => { if (!seen.has(i.key)) state.localSaved.push(i); });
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
                markDirtyNote(k);
              }
            });
          }
          saveLocalStorage();
          if (sbClient && state.user && state.cloudStatus !== "offline") {
            await loadCloudData({ silent: true });
            showToast("Imported library");
          } else {
            rebuildMergedLists();
            renderNowPlayingMeta();
            renderNotesSection();
            renderAllLists();
            showToast("Imported locally!");
          }
        } catch (err) {
          showToast("Could not import JSON file.");
        } finally {
          importInput.value = "";
        }
      });
    }

    // Global YouTube-Style Keyboard Shortcuts
    document.addEventListener("keydown", (e) => {
      if (state.locked) return;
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
        if (omniInput) { omniInput.focus(); omniInput.select(); }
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
        saveLocalStorage();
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
          if (state.ytPlayer.isMuted()) { state.ytPlayer.unMute(); showToast("Unmuted"); }
          else { state.ytPlayer.mute(); showToast("Muted"); }
        }
      } else if (key === "j" || key === "J" || key === "ArrowLeft") {
        if (state.ytPlayer && typeof state.ytPlayer.getCurrentTime === "function") {
          e.preventDefault();
          seekToSeconds(state.ytPlayer.getCurrentTime() - (key === "ArrowLeft" ? 5 : 10));
        }
      } else if (key === "l" || key === "L" || key === "ArrowRight") {
        if (state.ytPlayer && typeof state.ytPlayer.getCurrentTime === "function") {
          e.preventDefault();
          seekToSeconds(state.ytPlayer.getCurrentTime() + (key === "ArrowRight" ? 5 : 10));
        }
      }
    });

    // Cross-device auto-sync on tab return or reconnect
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && !state.locked && state.user) {
        if (Date.now() - state.lastSyncedAt > 15000) {
          loadCloudData({ silent: true });
        }
      }
    });

    window.addEventListener("online", () => {
      if (!state.locked && state.user) {
        loadCloudData({ silent: true });
      }
    });

    // Cross-tab lock/unlock sync within the same browser
    window.addEventListener("storage", async (e) => {
      if (!e.key || (!e.key.includes("auth-token") && e.key !== AUTH_STORAGE_KEY)) return;
      if (!e.newValue && !state.locked) {
        lockHub({ skipSignOut: true, clearLocalCache: false });
      } else if (e.newValue && state.locked && sbClient && sbClient.auth) {
        try {
          const { data } = await sbClient.auth.getSession();
          if (data && data.session && data.session.user && data.session.user.email === OWNER_EMAIL) {
            await enterUnlockedHub(data.session.user);
          }
        } catch (err) {}
      }
    });
  }

  async function initFromQueryParamsAndCloud() {
    const params = new URLSearchParams(window.location.search);
    const v = params.get("v") || "";
    const list = params.get("list") || "";
    const t = params.get("t") || params.get("start") || "";
    const q = params.get("q") || "";
    const viewParam = params.get("view") || "";
    const plParam = params.get("pl") || "";
    const pldataParam = params.get("pldata") || "";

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
        const imported = sanitizeLocalPlaylist({
          id: `shared-${Date.now().toString(36)}`,
          name: decoded.name || "Shared Playlist",
          description: decoded.description || "Shared via link",
          items: decoded.items || []
        });
        if (imported) {
          const existing = state.localPlaylists.find(p => p.name === imported.name && p.items.length === imported.items.length);
          if (existing) state.activePlaylistId = existing.id;
          else {
            state.localPlaylists.unshift(imported);
            state.activePlaylistId = imported.id;
            saveLocalStorage();
          }
          rebuildMergedLists();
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
      const item = buildItem({ kind: "playlist", listId: list, startSeconds });
      playItem(item, { autoplay: false, updateUrl: false });
    }

    if (sbClient) {
      await loadCloudData({ silent: true });
    } else {
      updateCloudUI();
    }

    if (viewParam === "library" || window.location.hash === "#library") {
      const strip = document.getElementById("yt-playlists-strip");
      if (strip) strip.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    if (plParam && state.playlists.some(p => String(p.id) === String(plParam))) {
      state.activePlaylistId = plParam;
      renderPlaylistViews();
      renderSidebar();
      if (!VIDEO_ID_RE.test(v) && !PLAYLIST_ID_RE.test(list)) {
        const targetPl = state.playlists.find(p => String(p.id) === String(plParam));
        if (targetPl && targetPl.items.length) {
          state.queue = targetPl.items.map(i => ({ ...i }));
          saveLocalStorage();
          playItem(state.queue[0], { autoplay: false, updateUrl: false });
        }
      }
    }
  }

  async function init() {
    if (window.location.protocol === "file:") {
      const warn = document.getElementById("yt-file-warning");
      if (warn) warn.hidden = false;
    }

    let initialTheme = "dark";
    try {
      const storedTheme = localStorage.getItem(THEME_STORAGE_KEY);
      if (storedTheme === "light" || storedTheme === "dark") initialTheme = storedTheme;
    } catch (e) {}
    applyTheme(initialTheme);

    initSupabaseClient();
    bindEvents();
    showLockScreen({ focus: false });

    if (!sbClient || !sbClient.auth) {
      setLockError("Authentication unavailable offline");
      return;
    }

    try {
      const { data: sessionData } = await sbClient.auth.getSession();
      if (sessionData && sessionData.session) {
        setLockChecking(true);
        const revealFallback = setTimeout(() => setLockChecking(false), 1600);
        try {
          if (sessionData.session.expires_at && sessionData.session.expires_at * 1000 < Date.now() + 60000) {
            await refreshOwnerSession();
          }
          const { data: userData, error } = await sbClient.auth.getUser();
          if (!error && userData && userData.user && userData.user.email === OWNER_EMAIL) {
            await enterUnlockedHub(userData.user);
            return;
          }
          if (error && isAuthError(error)) {
            const refreshed = await refreshOwnerSession();
            if (refreshed && state.user && state.user.email === OWNER_EMAIL) {
              await enterUnlockedHub(state.user);
              return;
            }
            await sbClient.auth.signOut({ scope: "local" }).catch(() => {});
          } else if (sessionData.session.user && sessionData.session.user.email === OWNER_EMAIL) {
            // Transient network error while holding a valid local session — open offline-capable hub
            await enterUnlockedHub(sessionData.session.user);
            return;
          }
        } finally {
          clearTimeout(revealFallback);
        }
      }
    } catch (e) {
      console.warn("Session check failed:", e);
    }

    showLockScreen({ focus: true });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
