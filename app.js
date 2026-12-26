/**
 * Playing Favorites: pairwise ranking (see ranker.js) of songs from Apple's catalog (see catalog.js).
 */

const { Ranker, createSession, estimateComparisons } = window.SongRanker;

const Catalog = window.SongCatalog;

const LS_SAVED_RANKINGS = "song_ranker_saved_rankings";
const LS_SESSIONS = "song_ranker_sessions_v2";
const LS_THEME = "song_ranker_theme";
/** Pre-v2 in-progress keys, migrated into LS_SESSIONS on startup. */
const LS_LEGACY_AUTOSAVE = "song_ranker_progress_autosave";
const LS_LEGACY_NAMED = "song_ranker_progress_named";
/** Curated quick-start artists: { id (Apple Music artist id), label, photo (photos/*.jpg, see credits.html) }. */
const RANK_PRESETS = [
  { id: 155814, label: "Prince", photo: "prince" },
  { id: 1419227, label: "Beyoncé", photo: "beyonce" },
  { id: 368183298, label: "Kendrick Lamar", photo: "kendrick-lamar" },
  { id: 158038, label: "Fleetwood Mac", photo: "fleetwood-mac" },
  { id: 1065981054, label: "Billie Eilish", photo: "billie-eilish" },
  { id: 2715720, label: "Kanye West", photo: "kanye-west" },
  { id: 136975, label: "The Beatles", photo: "the-beatles" },
  { id: 1126808565, label: "Bad Bunny", photo: "bad-bunny" },
];

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id);

function setStatus(el, text, isError = false) {
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("error", !!isError);
}

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `s-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Only allow https links — saved data and share links are untrusted. */
function safeHref(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function downloadTextFile(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

function formatDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { dateStyle: "medium" });
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/* ------------------------------------------------------------------ */
/* Song lists                                                          */
/* ------------------------------------------------------------------ */

/**
 * Title used to spot the same song released several times (single + album, deluxe,
 * remaster, clean/explicit). Remixes, live and acoustic versions stay distinct.
 */
function normalizeTitle(name) {
  const noise = /\b(feat\.?|ft\.?|featuring|with|remaster(ed)?|\d{4} remaster(ed)?|single version|album version|radio edit|explicit|clean|mono|stereo|bonus track)\b/i;
  return String(name || "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s*[([][^)\]]*[)\]]/g, (m) => (noise.test(m) ? "" : m))
    .replace(/\s+-\s+.*$/, (m) => (noise.test(m) ? "" : m))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Drops repeat IDs and repeat releases of the same song; the first one seen wins.
 * Same title plus any shared artist counts as the same song, because editions of a joint
 * album can credit the artists in a different order.
 */
function dedupeSongs(tracks) {
  const seenIds = new Set();
  /** normalized title → artist-name sets already kept */
  const seenSongs = new Map();
  const out = [];
  for (const t of tracks) {
    if (!t?.id || seenIds.has(t.id)) continue;
    seenIds.add(t.id);
    const title = normalizeTitle(t.name);
    const artists = (t.artists || "").toLowerCase().split(/,| & /).map((a) => a.trim());
    const kept = seenSongs.get(title) || [];
    if (kept.some((names) => artists.some((a) => names.has(a)))) continue;
    seenSongs.set(title, [...kept, new Set(artists)]);
    out.push(t);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Storage: in-progress sessions & finished lists                      */
/* ------------------------------------------------------------------ */

function getSessions() {
  const list = readJson(LS_SESSIONS, []);
  return Array.isArray(list) ? list : [];
}

function setSessions(list) {
  return writeJson(LS_SESSIONS, list);
}

function getSavedRankings() {
  const list = readJson(LS_SAVED_RANKINGS, []);
  return Array.isArray(list) ? list : [];
}

function setSavedRankings(list) {
  return writeJson(LS_SAVED_RANKINGS, list);
}

/** Converts a pre-v2 progress snapshot (preference graph) into a v2 session. */
function sessionFromLegacySnapshot(snap, name) {
  if (!snap || snap.v !== 1 || !Array.isArray(snap.tracks) || snap.tracks.length < 2) return null;
  const tracks = snap.tracks.map(({ previewUrl, ...t }) => t);
  const n = tracks.length;
  const topN = snap.rankingTopN && snap.rankingTopN >= 2 && snap.rankingTopN < n ? snap.rankingTopN : null;
  return {
    id: newId(),
    label: name || snap.sourceLabel || `${n} songs`,
    image: null,
    createdAt: snap.savedAt || Date.now(),
    updatedAt: snap.savedAt || Date.now(),
    tracks,
    state: { v: 2, order: tracks.map((t) => t.id), topN, log: "", legacyAdj: snap.adj || {} },
  };
}

function migrateLegacyProgress() {
  const migrated = [];
  const auto = readJson(LS_LEGACY_AUTOSAVE, null);
  const s = sessionFromLegacySnapshot(auto);
  if (s) migrated.push(s);
  for (const named of readJson(LS_LEGACY_NAMED, []) || []) {
    const ns = sessionFromLegacySnapshot(named?.snapshot, named?.name);
    if (ns) migrated.push(ns);
  }
  if (migrated.length && !setSessions([...getSessions(), ...migrated])) return;
  localStorage.removeItem(LS_LEGACY_AUTOSAVE);
  localStorage.removeItem(LS_LEGACY_NAMED);
}

/* ------------------------------------------------------------------ */
/* Views                                                               */
/* ------------------------------------------------------------------ */

function showView(name) {
  for (const v of ["home", "compare", "results"]) {
    $(`view-${v}`).classList.toggle("hidden", v !== name);
  }
  if (name === "home") {
    renderSessionList();
    renderSavedRankingsList();
  }
  window.scrollTo({ top: 0 });
}

function artNode(src, className) {
  const img = document.createElement("img");
  img.className = className;
  img.alt = "";
  img.loading = "lazy";
  if (src && safeHref(src)) img.src = src;
  else img.classList.add("art-empty");
  return img;
}

function renderSessionList() {
  const sessions = getSessions().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const ul = $("session-list");
  ul.replaceChildren();
  $("continue-section").classList.toggle("hidden", sessions.length === 0);
  for (const s of sessions) {
    let progress = { done: 0, total: 0 };
    try {
      progress = new Ranker(structuredClone(s.state)).progress();
    } catch {
      /* corrupt session: still listed so it can be deleted */
    }
    const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
    const li = document.createElement("li");
    li.className = "session-item";

    const open = document.createElement("button");
    open.type = "button";
    open.className = "session-open";
    open.addEventListener("click", () => resumeSession(s.id));
    open.appendChild(artNode(s.image || s.tracks?.[0]?.image, "session-art"));
    const text = document.createElement("span");
    text.className = "session-text";
    const title = document.createElement("span");
    title.className = "session-title";
    title.textContent = s.label;
    const meta = document.createElement("span");
    meta.className = "session-meta";
    const goal = s.state.topN ? `Top ${s.state.topN} of ${s.tracks.length}` : plural(s.tracks.length, "song");
    meta.textContent = `${goal} · ${progress.done} of ~${progress.total} picks`;
    const downCount = (s.state.log.match(/[dx]/g) || []).length;
    if (downCount) meta.textContent += ` · ${downCount} sent to bottom`;
    const bar = document.createElement("span");
    bar.className = "mini-bar";
    const fill = document.createElement("span");
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    text.append(title, meta, bar);
    const cta = document.createElement("span");
    cta.className = "session-cta";
    cta.textContent = "Continue";
    open.append(text, cta);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "icon-btn";
    del.setAttribute("aria-label", `Delete ${s.label}`);
    del.textContent = "✕";
    del.addEventListener("click", () => {
      if (!confirm(`Delete your in-progress ranking “${s.label}”?`)) return;
      setSessions(getSessions().filter((x) => x.id !== s.id));
      renderSessionList();
    });

    li.append(open, del);
    ul.appendChild(li);
  }
}

function renderSavedRankingsList() {
  const list = getSavedRankings().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  const ul = $("saved-rankings-list");
  ul.replaceChildren();
  $("saved-rankings-empty").classList.toggle("hidden", list.length > 0);
  for (const s of list) {
    const li = document.createElement("li");
    li.className = "saved-item";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "saved-open";
    open.addEventListener("click", () => openSavedRanking(s.id));
    open.appendChild(artNode(s.image || s.tracks?.[0]?.image, "saved-art"));
    const text = document.createElement("span");
    text.className = "session-text";
    const title = document.createElement("span");
    title.className = "session-title";
    title.textContent = (s.name || "Untitled").slice(0, 120);
    const meta = document.createElement("span");
    meta.className = "session-meta";
    const n = s.tracks?.length ?? 0;
    const top = s.topN ? `Top ${n}` : plural(n, "song");
    const lead = s.tracks?.[0]?.name ? ` · #1 ${s.tracks[0].name}` : "";
    meta.textContent = `${top}${s.savedAt ? ` · ${formatDate(s.savedAt)}` : ""}${lead}`;
    text.append(title, meta);
    open.appendChild(text);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "icon-btn";
    del.setAttribute("aria-label", `Delete ${s.name || "list"}`);
    del.textContent = "✕";
    del.addEventListener("click", () => {
      if (!confirm(`Delete “${s.name || "this list"}” from this device?`)) return;
      setSavedRankings(getSavedRankings().filter((x) => x.id !== s.id));
      renderSavedRankingsList();
    });
    li.append(open, del);
    ul.appendChild(li);
  }
}

/* ------------------------------------------------------------------ */
/* Loading songs                                                       */
/* ------------------------------------------------------------------ */

/** Loaded but not yet started: { tracks, label, image }. */
let readyLoad = null;
let loadInFlight = false;

/** Which step of "New ranking" is showing: load-form, album-picker or ready-card. */
function showNewStep(step) {
  for (const id of ["load-form", "album-picker", "ready-card"]) $(id).classList.toggle("hidden", id !== step);
}

function isLink(text) {
  return /^(https?:\/\/|spotify:)|\b[\w-]+\.com\//i.test(text);
}

function updateLoadButtonState() {
  const text = $("source-input").value.trim();
  const btn = $("btn-load");
  btn.textContent = isLink(text) ? "Load" : "Search";
  btn.disabled = loadInFlight || !text;
  $("btn-picker-load").disabled = loadInFlight || !pickedAlbumIds().length;
  document.querySelectorAll(".btn-preset, .result-item").forEach((b) => {
    b.disabled = loadInFlight;
  });
}

/** Runs one loading task at a time with status and errors shown in `statusEl`. */
async function runTask(message, task, statusEl = $("load-status")) {
  if (loadInFlight) return;
  setStatus(statusEl, message);
  loadInFlight = true;
  updateLoadButtonState();
  try {
    await task((msg) => setStatus(statusEl, msg));
    setStatus(statusEl, "");
  } catch (e) {
    setStatus(statusEl, e.message || String(e), true);
  } finally {
    loadInFlight = false;
    updateLoadButtonState();
  }
}

/** Loads a song list and moves on to the "how far do you want to go?" step. */
function runLoad(message, load, statusEl) {
  return runTask(
    message,
    async (onProgress) => {
      const loaded = await load(onProgress);
      if (loaded.tracks.length < 2) throw new Error("Need at least two songs to rank.");
      showReady(loaded);
    },
    statusEl
  );
}

/** Handles the search box: an Apple Music link, or plain search text. */
function submitSource() {
  const text = $("source-input").value.trim();
  const status = $("load-status");
  $("search-results").replaceChildren();
  const apple = Catalog.parseAppleLink(text);
  if (apple?.type === "album") return void openAlbum(apple.id);
  if (apple?.type === "artist") return void openArtist(apple.id);
  if (isLink(text)) {
    $("paste-box").open = true;
    setStatus(status, "That link can’t be loaded. Search by name, or paste the song titles as a list below.", true);
    return;
  }
  runTask("Searching…", async () => renderSearchResults(await Catalog.search(text)));
}

/** Splits "Song - Artist" (either order, any dash, tab or "by"). A bare title has no artist. */
function parseSongLine(line) {
  const parts = line.split(/\s+[-\u2013\u2014|]\s+|\t+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    return {
      name: parts.slice(0, -1).join(" - "),
      artists: parts[parts.length - 1],
      alt: { name: parts.slice(1).join(" - "), artists: parts[0] },
    };
  }
  const by = line.match(/^(.+)\s+by\s+(.+)$/i);
  return by ? { name: by[1], artists: by[2], alt: { name: line, artists: "" } } : { name: line, artists: "" };
}

/** Pasted text, one song per line, with list numbers and bullets removed. */
function parseSongList(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^(\d{1,4}[.)]\s+|[-*\u2022]\s+)/, "").slice(0, 300))
    .filter(Boolean)
    .slice(0, MAX_PASTED)
    .map((l, i) => ({ id: `p${i}`, album: "", image: null, url: "", ...parseSongLine(l) }));
}

/** Matches a pasted list to Apple's catalog. Songs Apple lacks can still be ranked by title. */
function loadPastedList() {
  const songs = parseSongList($("paste-input").value);
  return runLoad(
    "Finding your songs…",
    async (onProgress) => {
      const matches = await Catalog.matchSongs(songs, FIRST_MATCHES, (done, total) => {
        onProgress(`Finding your songs… ${done} of ${total}`);
      });
      const tracks = songs.map((t, i) => {
        if (matches[i] === undefined) return t; // looked up later, while ranking
        return matches[i] || { ...t, noClip: true };
      });
      return { tracks: dedupeSongs(tracks), label: "My song list" };
    },
    $("paste-status")
  );
}

const MAX_PASTED = 1000;
/** Songs matched before ranking starts; the rest are matched during it (see findPreviews). */
const FIRST_MATCHES = 40;

function renderSearchResults({ artists, albums }) {
  const wrap = $("search-results");
  wrap.replaceChildren();
  if (!artists.length && !albums.length) throw new Error("Nothing found. Check the spelling, or try the album name.");
  const group = (heading, items, build) => {
    if (!items.length) return;
    const h = document.createElement("h3");
    h.className = "section-title";
    h.textContent = heading;
    wrap.appendChild(h);
    for (const item of items) {
      const { image, title, meta, onClick } = build(item);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "result-item";
      if (image) b.appendChild(artNode(image, "saved-art"));
      const text = document.createElement("span");
      text.className = "session-text";
      const t = document.createElement("span");
      t.className = "session-title";
      t.textContent = title;
      const m = document.createElement("span");
      m.className = "session-meta";
      m.textContent = meta;
      text.append(t, m);
      b.appendChild(text);
      b.addEventListener("click", onClick);
      wrap.appendChild(b);
    }
  };
  group("Artists", artists, (a) => ({ title: a.name, meta: a.genre, onClick: () => openArtist(a.id) }));
  group("Albums", albums, (a) => ({
    image: a.image,
    title: a.name,
    meta: [a.artist, a.year, plural(a.count, "song")].filter(Boolean).join(" · "),
    onClick: () => openAlbum(a.id),
  }));
}

function openAlbum(id) {
  return runLoad("Loading…", async () => {
    const { info, tracks } = await Catalog.albumSongs([id]);
    return { tracks: dedupeSongs(tracks), label: info?.name || "Album", image: info?.image || null };
  });
}

/* ---------- Album picker ---------- */

/** The artist being picked from: { name, albums }. */
let picker = null;

function openArtist(id) {
  return runTask("Finding albums…", async () => {
    const found = await Catalog.artistAlbums(id);
    if (!found.albums.length) throw new Error("No albums found for that artist.");
    picker = found;
    renderPicker();
    showNewStep("album-picker");
  });
}

function renderPicker() {
  $("picker-title").textContent = picker.name;
  setStatus($("picker-status"), "");
  const list = $("picker-list");
  list.replaceChildren();
  const own = picker.albums.filter((a) => a.own && !a.short);
  const singles = picker.albums.filter((a) => a.own && a.short);
  const other = picker.albums.filter((a) => !a.own);
  const row = (a, checked) => {
    const label = document.createElement("label");
    label.className = "picker-item";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = a.id;
    box.checked = checked;
    const text = document.createElement("span");
    text.className = "session-text";
    const t = document.createElement("span");
    t.className = "session-title";
    t.textContent = a.name;
    const m = document.createElement("span");
    m.className = "session-meta";
    m.textContent = [a.own ? "" : a.artist, a.year, plural(a.count, "song")].filter(Boolean).join(" · ");
    text.append(t, m);
    label.append(box, artNode(a.image, "picker-art"), text);
    return label;
  };
  list.append(...own.map((a) => row(a, true)));
  const extra = (title, albums) => {
    if (!albums.length) return;
    const d = document.createElement("details");
    d.className = "picker-more";
    d.open = !own.length;
    const s = document.createElement("summary");
    s.textContent = `${title} (${albums.length})`;
    d.append(s, ...albums.map((a) => row(a, false)));
    list.appendChild(d);
  };
  extra("Singles & EPs", singles);
  extra("Appears on", other);
  updatePickerCount();
}

function pickedAlbumIds() {
  return [...document.querySelectorAll("#picker-list input:checked")].map((b) => Number(b.value));
}

/** "Select all" covers the main albums; singles and appearances are opt-in one by one. */
function setPickerChecks(on) {
  const boxes = on ? "#picker-list > .picker-item input" : "#picker-list input";
  document.querySelectorAll(boxes).forEach((b) => {
    b.checked = on;
  });
  updatePickerCount();
}

function updatePickerCount() {
  const ids = pickedAlbumIds();
  $("btn-picker-load").textContent = ids.length ? `Load songs from ${plural(ids.length, "album")}` : "Pick at least one album";
  updateLoadButtonState();
}

function loadPickedAlbums() {
  const ids = pickedAlbumIds();
  const picked = picker.albums.filter((a) => ids.includes(a.id));
  return runLoad(
    "Loading songs…",
    async () => {
      // Explicit versions first, so they win over clean copies of the same song.
      const order = [...picked].sort((a, b) => a.clean - b.clean).map((a) => a.id);
      const { tracks } = await Catalog.albumSongs(order);
      const label = picked.length === 1 ? picked[0].name : picker.name;
      return { tracks: dedupeSongs(tracks), label, image: picked[picked.length - 1].image };
    },
    $("picker-status")
  );
}

function showReady(loaded) {
  readyLoad = loaded;
  const n = loaded.tracks.length;
  showNewStep("ready-card");
  setStatus($("ready-status"), "");
  $("ready-kicker").classList.toggle("hidden", !loaded.challenge);
  // Blind mode leaves out songs known to have no preview clip.
  const notFound = loaded.tracks.filter((t) => t.noClip).map((t) => t.name);
  const missing = notFound.length;
  if (missing) {
    const more = missing > 5 ? ` and ${missing - 5} more` : "";
    setStatus($("ready-status"), `Not found on Apple Music, so no preview: ${notFound.slice(0, 5).join(", ")}${more}. You can still rank them.`);
  }
  $("blind-option").classList.toggle("hidden", n - missing < 2);
  $("blind-mode").checked = false;
  $("blind-note").textContent = missing ? `, leaves out ${plural(missing, "song")} with no clip` : "";
  const art = $("ready-art");
  const src = loaded.image || loaded.tracks[0]?.image;
  art.classList.toggle("hidden", !src);
  if (src) art.src = src;
  $("ready-title").textContent = loaded.label;
  $("ready-meta").textContent = `${plural(n, "song")} loaded. How far do you want to go?`;
  renderGoals();
}

function renderGoals() {
  const blind = $("blind-mode").checked;
  const loaded = blind ? { ...readyLoad, tracks: readyLoad.tracks.filter((t) => !t.noClip) } : readyLoad;
  const n = loaded.tracks.length;
  const wrap = $("goal-buttons");
  wrap.replaceChildren();
  const goals = [{ topN: null, title: `Rank all ${n}` }];
  // Only offer a top-N goal when it saves a meaningful number of picks.
  const full = estimateComparisons(n, null);
  for (const topN of [25, 100]) {
    if (n > topN && estimateComparisons(n, topN) < full * 0.8) {
      goals.push({ topN, title: `Find my top ${topN}` });
    }
  }
  for (const g of goals) {
    const picks = estimateComparisons(n, g.topN);
    const b = document.createElement("button");
    b.type = "button";
    b.className = `goal-btn${g.topN == null ? " goal-primary" : ""}`;
    const t = document.createElement("span");
    t.className = "goal-title";
    t.textContent = g.title;
    const m = document.createElement("span");
    m.className = "goal-meta";
    m.textContent = `about ${picks} picks · ~${Math.max(1, Math.round((picks * 4) / 60))} min`;
    b.append(t, m);
    b.addEventListener("click", () => startNewSession(loaded, g.topN, blind));
    wrap.appendChild(b);
  }
}

function hideReady() {
  readyLoad = null;
  showNewStep("load-form");
}

/* ------------------------------------------------------------------ */
/* Ranking                                                             */
/* ------------------------------------------------------------------ */

/** The ranking on screen: { session, ranker, byId }. */
let active = null;
let saveTimer = null;

function startNewSession(loaded, topN, blind = false) {
  const state = createSession(
    loaded.tracks.map((t) => t.id),
    topN
  );
  const session = {
    id: newId(),
    label: loaded.label,
    image: loaded.image || null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    tracks: loaded.tracks,
    blind,
    state,
  };
  if (!setSessions([...getSessions(), session])) {
    setStatus($("load-status"), "Couldn’t save on this device (storage full or blocked). Progress won’t be kept.", true);
  }
  hideReady();
  $("source-input").value = "";
  $("search-results").replaceChildren();
  updateLoadButtonState();
  openSession(session);
}

function resumeSession(id) {
  const s = getSessions().find((x) => x.id === id);
  if (s) openSession(s);
}

function openSession(session) {
  active = {
    session,
    ranker: new Ranker(session.state),
    byId: new Map(session.tracks.map((t) => [t.id, t])),
  };
  $("compare-label").textContent = session.state.topN
    ? `${session.label} · top ${session.state.topN}`
    : session.label;
  setStatus($("compare-status"), "");
  showView("compare");
  renderCompare();
}

function persistActive(immediate = false) {
  if (!active) return;
  const write = () => {
    saveTimer = null;
    if (!active) return;
    active.session.updatedAt = Date.now();
    const list = getSessions().filter((x) => x.id !== active.session.id);
    list.push(active.session);
    setSessions(list);
  };
  if (saveTimer) clearTimeout(saveTimer);
  if (immediate) write();
  else saveTimer = setTimeout(write, 250);
}

/** In blind mode, songs with a clip are shown as just "Song A" / "Song B". */
function isHidden(track) {
  return !!active?.session.blind && !!track && !track.noClip;
}

function fillCard(side, track) {
  const hidden = isHidden(track);
  const name = hidden ? `Song ${side === "left" ? "A" : "B"}` : track?.name || "Unknown song";
  $(`title-${side}`).textContent = name;
  $(`meta-${side}`).textContent = hidden
    ? "Play the preview, then pick"
    : [track?.artists, track?.album].filter(Boolean).join(" · ");
  $(`card-${side}`).setAttribute("aria-label", `Choose ${name}`);
  fillArt(side, hidden ? null : track);
  fillPreviewButton(side, track);
  fillAppleBadge(side, track, hidden);
  $(`down-${side}`).setAttribute("aria-label", `Send ${name} to the bottom`);
}

/** Apple asks for its badge beside previews. In blind mode it links to the home page, not the song. */
function fillAppleBadge(side, track, hidden) {
  const badge = $(`apple-${side}`);
  const id = track && (track.id.match(/^a\d+$/) ? track.id : track.appleId);
  badge.classList.toggle("invisible", !track?.preview);
  badge.href = id && !hidden ? `https://music.apple.com/us/song/${id.slice(1)}` : "https://music.apple.com/";
}

function fillPreviewButton(side, track) {
  setPreviewButton(side, track?.preview ? "ready" : track?.noClip ? "none" : "finding");
}

const PREVIEW_LABELS = { ready: "Preview", playing: "Stop", none: "No preview", finding: "Finding…" };

/** The label is hidden on phones, so it's also set as the button's accessible name. */
function setPreviewButton(side, state) {
  const btn = $(`preview-${side}`);
  btn.dataset.state = state;
  btn.disabled = state === "none" || state === "finding";
  btn.querySelector(".preview-label").textContent = PREVIEW_LABELS[state];
  btn.setAttribute("aria-label", `${PREVIEW_LABELS[state]}, ${side} song`);
}

const needsPreview = (t) => !!t && !t.preview && !t.noClip;

let findingPreviews = false;
/** Ends the current wait early; set only while findPreviews is resting between songs. */
let wakeFinder = null;

/**
 * Looks up missing clips while someone ranks: the pair on screen first, then the songs
 * coming up. Paced to stay under Apple's request limit. Runs until nothing is missing.
 */
async function findPreviews() {
  if (findingPreviews) {
    const pair = active?.ranker.currentPair();
    if (pair && [pair.left, pair.right].some((id) => needsPreview(active.byId.get(id)))) wakeFinder?.();
    return;
  }
  findingPreviews = true;
  const rest = (ms, wakeable) =>
    new Promise((done) => {
      const timer = setTimeout(finish, ms);
      function finish() {
        clearTimeout(timer);
        wakeFinder = null;
        done();
      }
      if (wakeable) wakeFinder = finish;
    });
  try {
    while (active) {
      const { byId, ranker, session } = active;
      const pair = ranker.currentPair();
      const onScreen = pair ? [pair.left, pair.right] : [];
      const track = [...onScreen, ...session.state.order].map((id) => byId.get(id)).find(needsPreview);
      if (!track) break;
      let match;
      try {
        match = await Catalog.matchSong(track);
      } catch {
        await rest(10_000, false); // busy or offline
        continue;
      }
      if (match) {
        track.preview = match.preview;
        track.appleId = match.id;
        // Pasted songs take Apple's spelling and art; others only fill in what's missing.
        if (!track.url) Object.assign(track, { name: match.name, artists: match.artists, album: match.album, url: match.url });
        if (!track.image) track.image = match.image;
      } else {
        track.noClip = true;
      }
      if (active?.byId.get(track.id) === track) {
        persistActive();
        // During the pause after a pick, the last pair is still on screen.
        const now = pickTimer ? null : active.ranker.currentPair();
        for (const side of ["left", "right"]) if (now?.[side] === track.id) fillCard(side, track);
      }
      await rest(1_000, false);
      const next = active?.ranker.currentPair();
      const waiting = next && [next.left, next.right].some((id) => needsPreview(active.byId.get(id)));
      if (!waiting) await rest(3_500, true);
    }
  } finally {
    findingPreviews = false;
  }
}

function fillArt(side, track) {
  const img = $(`art-${side}`);
  const src = track?.image && safeHref(track.image);
  img.classList.toggle("art-empty", !src);
  // Clear first, so the last song's cover never sits above this song's title while loading.
  img.removeAttribute("src");
  if (src) img.src = largeArt(src);
}

/** Apple serves its art at any size; saved songs keep the small one. */
function largeArt(src) {
  return src.replace(/\/\d+x\d+bb\./, "/600x600bb.");
}

/** One shared player for preview clips, so two songs never play at once. */
const previewAudio = new Audio();
let previewSide = null;

function stopPreview() {
  previewAudio.pause();
  if (previewSide) setPreviewButton(previewSide, "ready");
  previewSide = null;
}
previewAudio.addEventListener("ended", stopPreview);

function togglePreview(side) {
  if (pickTimer) return;
  const pair = active?.ranker.currentPair();
  const src = pair && safeHref(active.byId.get(pair[side])?.preview);
  if (!src) return;
  const wasPlaying = previewSide === side;
  stopPreview();
  if (wasPlaying) return;
  previewSide = side;
  setPreviewButton(side, "playing");
  previewAudio.src = src;
  previewAudio.play().catch((e) => {
    if (e.name === "AbortError") return; // another clip was started first
    stopPreview();
    setStatus($("compare-status"), "Couldn’t play that preview.", true);
  });
}

function renderCompare() {
  endPickMark();
  if (!active) return;
  stopPreview();
  const { ranker } = active;
  if (ranker.isDone()) {
    finishActive();
    return;
  }
  const pair = ranker.currentPair();
  fillCard("left", active.byId.get(pair.left));
  fillCard("right", active.byId.get(pair.right));
  findPreviews();
  const p = ranker.progress();
  const pct = p.total ? Math.min(100, (p.done / p.total) * 100) : 0;
  $("progress-fill").style.width = `${pct}%`;
  const mins = Math.round((p.remaining * 4) / 60);
  $("progress-text").textContent = `${p.done} of ~${p.total} picks${mins >= 1 ? ` · about ${mins} min left` : " · almost done"}`;
  $("btn-undo").disabled = !ranker.canUndo();
  $("btn-skip-pair").classList.toggle("hidden", !ranker.canSkip());
}

/** How long the picked song stays circled before the next pair. */
const PICK_PAUSE_MS = 380;
/** Set while the picked song is circled; other picks wait until the next pair is showing. */
let pickTimer = null;

function choose(side) {
  if (!active || pickTimer || active.ranker.isDone()) return;
  const pair = active.ranker.currentPair();
  const winner = active.byId.get(side === "left" ? pair.left : pair.right);
  const loser = active.byId.get(side === "left" ? pair.right : pair.left);
  active.ranker.choose(winner.id);
  setStatus($("compare-status"), active.session.blind ? `You picked “${winner.name}” over “${loser.name}”.` : "");
  persistActive();
  stopPreview();
  markPick(side);
  preloadNextArt();
  $("btn-undo").disabled = false;
  pickTimer = setTimeout(renderCompare, PICK_PAUSE_MS);
}

/** Turns the picked side red and draws a pen circle around its title. */
function markPick(side) {
  $(`card-${side}`).closest(".song-column").classList.add("picked");
  const title = $(`title-${side}`);
  const w = title.offsetWidth + 28;
  const h = title.offsetHeight + 17;
  const at = (x, y) => `${((x * w) / 100).toFixed(1)} ${((y * h) / 100).toFixed(1)}`;
  const svgNode = (tag, attrs) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };
  const ring = svgNode("svg", { class: "pick-ring", viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "none", "aria-hidden": "true" });
  ring.appendChild(
    svgNode("path", {
      pathLength: 1,
      d: `M${at(16, 13)}C${at(38, -3)} ${at(88, -4)} ${at(97, 30)}C${at(105, 68)} ${at(74, 99)} ${at(42, 98)}C${at(14, 97)} ${at(-3, 80)} ${at(1, 48)}C${at(4, 16)} ${at(34, 3)} ${at(66, 7)}`,
    })
  );
  title.appendChild(ring);
}

function endPickMark() {
  clearTimeout(pickTimer);
  pickTimer = null;
  document.querySelectorAll(".song-column.picked").forEach((c) => c.classList.remove("picked"));
  document.querySelectorAll(".pick-ring").forEach((ring) => ring.remove());
}

/** Uses the pause after a pick to start loading the next two covers. */
function preloadNextArt() {
  const pair = active.ranker.isDone() ? null : active.ranker.currentPair();
  for (const id of pair ? [pair.left, pair.right] : []) {
    const track = active.byId.get(id);
    const src = !isHidden(track) && track?.image && safeHref(track.image);
    if (src) new Image().src = largeArt(src);
  }
}

function skipPair() {
  if (pickTimer || !active?.ranker.canSkip()) return;
  active.ranker.skip();
  persistActive();
  renderCompare();
}

function downvote(side) {
  if (!active || pickTimer || active.ranker.isDone()) return;
  const pair = active.ranker.currentPair();
  const id = side === "left" ? pair.left : pair.right;
  active.ranker.downvote(id);
  persistActive();
  const name = active.byId.get(id)?.name || "Song";
  setStatus($("compare-status"), `“${name}” sent to the bottom. Press Undo to bring it back.`);
  renderCompare();
}

function undoPick() {
  if (!active?.ranker.canUndo()) return;
  active.ranker.undo();
  setStatus($("compare-status"), "");
  persistActive();
  renderCompare();
}

function leaveCompare() {
  endPickMark();
  stopPreview();
  persistActive(true);
  active = null;
  showView("home");
}

function finishActive() {
  const { session, ranker, byId } = active;
  const topN = session.state.topN;
  const ranked = ranker.result().map((id) => byId.get(id)).filter(Boolean);
  // Downvoted songs go last (most recently downvoted at the very bottom); a top-N list leaves them out.
  if (!topN) {
    for (const id of ranker.downvoted()) {
      const t = byId.get(id);
      if (t) ranked.push({ ...t, downvoted: true });
    }
  }
  const entry = {
    id: newId(),
    name: `${session.label} — ${formatDate(Date.now())}`,
    sourceLabel: session.label,
    image: session.image || null,
    savedAt: Date.now(),
    topN: topN || null,
    tracks: ranked,
  };
  // Keep the full song list for top-N results so "Rank again" can start from everything.
  if (topN) entry.sourceTracks = session.tracks;
  const saved = setSavedRankings([...getSavedRankings(), entry]);
  // If storage is full, keep the finished session so the picks aren't lost.
  if (saved) setSessions(getSessions().filter((x) => x.id !== session.id));
  else persistActive(true);
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  active = null;
  showResults(
    entry,
    saved
      ? "Saved to Finished lists."
      : "This device’s storage is full, so this list isn’t in Finished lists. Export it, or delete an old list and reopen this one from Home.",
    !saved
  );
}

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

/** Finished list on screen (an entry from LS_SAVED_RANKINGS). */
let currentResult = null;

function openSavedRanking(id) {
  const found = getSavedRankings().find((s) => s.id === id);
  if (found?.tracks?.length) showResults(found, "");
}

function showResults(entry, statusText, isError = false) {
  currentResult = entry;
  $("save-name").value = entry.name || "";
  const n = entry.tracks.length;
  const of = entry.sourceTracks?.length;
  $("results-meta").textContent = [
    entry.topN && of ? `Top ${n} of ${of} songs` : plural(n, "song"),
    entry.tracks.some((t) => t.downvoted) ? `${entry.tracks.filter((t) => t.downvoted).length} sent to bottom` : "",
    entry.savedAt ? `ranked ${formatDate(entry.savedAt)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  setStatus($("share-status"), statusText, isError);
  $("export-menu").open = false;
  renderRankedList(entry.tracks);
  showStats(entry);
  showView("results");
}

/** Puts the stats after the top three, inside the list, so downloaded pages include them. */
function showStats(entry) {
  if (entry.topN && !entry.sourceTracks) return; // older top-N lists don't say which songs missed out
  const stats = window.SongStats.compute(entry.tracks, entry.topN ? entry.sourceTracks : null);
  if (!stats) return;
  const podium = $("ranked-list").querySelectorAll(".podium");
  podium[podium.length - 1]?.after(window.SongStats.render(stats, artNode));
}

function renderRankedList(ranked) {
  const ol = $("ranked-list");
  ol.replaceChildren();
  let dividerShown = false;
  ranked.forEach((t, idx) => {
    if (t.downvoted && !dividerShown) {
      dividerShown = true;
      const div = document.createElement("li");
      div.className = "ranked-divider";
      div.textContent = "Sent to the bottom";
      ol.appendChild(div);
    }
    const li = document.createElement("li");
    li.className =
      idx < 3 && !t.downvoted ? `ranked-item podium podium-${idx + 1}` : "ranked-item";
    if (t.downvoted) li.classList.add("is-downvoted");
    const num = document.createElement("span");
    num.className = "rank-num";
    num.textContent = String(idx + 1);
    const text = document.createElement("span");
    text.className = "rank-text";
    const href = safeHref(t.url);
    const title = document.createElement(href ? "a" : "span");
    title.className = "rank-title";
    title.textContent = t.name;
    if (href) {
      title.href = href;
      title.target = "_blank";
      title.rel = "noopener";
    }
    const meta = document.createElement("span");
    meta.className = "rank-meta";
    meta.textContent = [t.artists, t.album].filter(Boolean).join(" · ");
    text.append(title, meta);
    li.append(num, artNode(t.image, "rank-art"), text);
    ol.appendChild(li);
  });
}

function renameCurrentResult() {
  if (!currentResult) return;
  const name = $("save-name").value.trim() || currentResult.sourceLabel || "Untitled";
  currentResult.name = name;
  setSavedRankings(getSavedRankings().map((s) => (s.id === currentResult.id ? { ...s, name } : s)));
}

function buildSharePayload() {
  if (!currentResult) return null;
  const r = currentResult;
  return {
    v: 1,
    title: String(r.name || r.sourceLabel || "Song ranking").slice(0, 200),
    createdAt: r.savedAt || Date.now(),
    goal: r.topN ? `top${r.topN}` : "full",
    tracks: r.tracks.map((t, i) => ({
      rank: i + 1,
      name: t.name,
      artists: t.artists || "",
      album: t.album || "",
      url: t.url || "",
    })),
  };
}

function encodeSharePayload(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function copyShareLink() {
  const el = $("share-status");
  const payload = buildSharePayload();
  if (!payload) return;
  const url = `${new URL("viewer.html", location.href).href}#d=${encodeSharePayload(payload)}`;
  if (url.length > 48000) {
    setStatus(el, "This list is too long for a link. Use Export → Download web page instead.");
    return;
  }
  await copyLink(url, el, "Link copied. Anyone can open it, no account needed.");
}

/** Fetches a picture or font as a data: URL so a saved page works offline; null when unavailable. */
async function dataUrl(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/** Saves the results as one self-contained page: the same list and styles as on screen. */
async function downloadSharePage() {
  const el = $("share-status");
  if (!currentResult) return;
  const result = currentResult;
  const list = $("ranked-list").cloneNode(true);
  const metaText = $("results-meta").textContent;
  setStatus(el, "Building the page…");
  try {
    const sheets = await Promise.all(
      [...document.querySelectorAll('link[rel="stylesheet"]')].map(async (link) => {
        const res = await fetch(link.href);
        if (!res.ok) throw new Error("styles");
        return res.text();
      })
    );
    let css = sheets.join("\n");
    // Put the font inside the file too; without it the page falls back to a system font.
    for (const [, file] of css.matchAll(/url\((fonts\/[\w.-]+)\)/g)) {
      const data = await dataUrl(file);
      if (data) css = css.replace(file, () => data);
    }

    // Albums share art, so fetch each picture once, at a size that suits the list.
    const art = new Map();
    for (const img of list.querySelectorAll("img[src]")) {
      const size = img.closest(".podium-1") ? 300 : 120;
      const small = img.src.replace(/\/\d+x\d+bb\./, `/${size}x${size}bb.`);
      if (!art.has(small)) art.set(small, dataUrl(small));
      img.dataset.small = small;
    }
    for (const img of list.querySelectorAll("img[data-small]")) {
      img.src = (await art.get(img.dataset.small)) || img.dataset.small;
      delete img.dataset.small;
      img.removeAttribute("loading");
    }
    const complete = ![...list.querySelectorAll("img[src]")].some((img) => !img.src.startsWith("data:"));

    const page = document.implementation.createHTMLDocument(result.name || "Song ranking");
    const root = page.documentElement;
    root.lang = "en";
    root.className = document.documentElement.className;
    const add = (parent, tag, props) => parent.appendChild(Object.assign(page.createElement(tag), props));
    page.head.prepend(page.createElement("meta"));
    page.head.firstChild.setAttribute("charset", "UTF-8");
    add(page.head, "meta", { name: "viewport", content: "width=device-width, initial-scale=1" });
    add(page.head, "style", { textContent: css });
    const app = add(page.body, "div", { className: "app" });
    const head = add(app, "header", { className: "results-head saved-head" });
    add(head, "h1", { className: "saved-title", textContent: result.name || "Song ranking" });
    add(head, "p", { className: "hint", textContent: metaText });
    app.appendChild(page.importNode(list, true));
    add(app, "p", { className: "hint center saved-foot", textContent: "Made with Playing Favorites" });

    downloadTextFile(`song-ranking-${Date.now()}.html`, `<!DOCTYPE html>\n${root.outerHTML}`, "text/html;charset=utf-8");
    setStatus(el, complete ? "Downloaded. The file works offline." : "Downloaded. Some pictures need an internet connection to show.");
  } catch (e) {
    console.warn(e);
    setStatus(el, "Couldn’t build the page. Check your connection and try again.", true);
  }
}

function copyAsText() {
  const lines = currentResult.tracks.map(
    (t, i) => `${i + 1}. ${t.name}${t.artists ? ` — ${t.artists}` : ""}`
  );
  navigator.clipboard.writeText(lines.join("\n")).then(
    () => setStatus($("share-status"), "Copied to clipboard."),
    () => setStatus($("share-status"), "Couldn’t copy (permission denied).", true)
  );
}

function csvCell(s) {
  const t = s == null ? "" : String(s);
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function exportCsv() {
  const lines = ["rank,title,artists,album,url"];
  currentResult.tracks.forEach((t, i) => {
    lines.push([i + 1, t.name, t.artists, t.album, t.url].map(csvCell).join(","));
  });
  downloadTextFile(`song-ranking-${Date.now()}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
}

function exportJson() {
  const payload = {
    v: 1,
    type: "song_ranker_result",
    name: currentResult.name,
    exportedAt: new Date().toISOString(),
    tracks: currentResult.tracks,
  };
  downloadTextFile(`song-ranking-${Date.now()}.json`, JSON.stringify(payload, null, 2), "application/json");
}

/** Every song that went into the finished list on screen, not just the top N. */
function resultSongs() {
  return (currentResult.sourceTracks || currentResult.tracks).map(({ downvoted, ...t }) => t);
}

/** Copies a link, or shows it in a box to copy by hand when the browser blocks the clipboard. */
async function copyLink(url, statusEl, successText) {
  try {
    await navigator.clipboard.writeText(url);
    setStatus(statusEl, successText);
  } catch {
    setStatus(statusEl, "Copy this link:");
    const box = document.createElement("input");
    box.type = "text";
    box.readOnly = true;
    box.className = "link-box";
    box.value = url;
    box.setAttribute("aria-label", "Link to copy");
    statusEl.appendChild(box);
    box.select();
  }
}

/** Copies a link that lets anyone rank the same songs. The songs live in the link itself. */
async function copyChallengeLink(title, tracks, statusEl) {
  const code = await Catalog.encodeChallenge(title, tracks).catch(() => null);
  if (!code) {
    setStatus(statusEl, "This list can’t be turned into a challenge link.", true);
    return;
  }
  const url = `${location.origin}${basePath()}#c=${code}`;
  if (url.length > 48000) {
    setStatus(statusEl, "This list is too long for a challenge link. Try fewer songs.", true);
    return;
  }
  // Discord cuts messages off at 2,000 characters, which would break the link.
  const warn = url.length > 1900 ? " It’s a long link, so some apps (like Discord) may cut it off. Email or iMessage should be fine." : "";
  await copyLink(
    url,
    statusEl,
    `Challenge link copied. Friends can rank these ${tracks.length} songs without an account.${warn}`
  );
}

/** Opens a #c=… link. Returns true when the page was opened from one. */
async function openChallengeLink() {
  const m = location.hash.match(/^#c=([\w-]+)/);
  if (!m) return false;
  if (active) leaveCompare();
  else showView("home");
  hideReady();
  await runLoad("Loading the challenge…", async () => {
    const { title, tracks } = await Catalog.decodeChallenge(m[1]);
    return { tracks, label: title, image: tracks[0]?.image, challenge: true };
  });
  // Keep the hash after a failure so reloading tries again.
  if (readyLoad) history.replaceState({}, "", location.pathname);
  return true;
}

function rankAgain() {
  if (!currentResult) return;
  const tracks = resultSongs();
  startNewSession(
    { tracks, label: currentResult.sourceLabel || currentResult.name, image: currentResult.image },
    currentResult.topN || null
  );
}

/* ------------------------------------------------------------------ */
/* Theme, keyboard, wiring                                             */
/* ------------------------------------------------------------------ */

function applyTheme(mode) {
  const h = document.documentElement;
  h.classList.remove("theme-dark", "theme-light", "theme-auto");
  h.classList.add(mode === "light" ? "theme-light" : mode === "auto" ? "theme-auto" : "theme-dark");
}

function initTheme() {
  const sel = $("theme-select");
  const saved = localStorage.getItem(LS_THEME);
  const v = ["light", "dark", "auto"].includes(saved) ? saved : "dark";
  sel.value = v;
  applyTheme(v);
  sel.addEventListener("change", () => {
    localStorage.setItem(LS_THEME, sel.value);
    applyTheme(sel.value);
  });
}

function initKeyboard() {
  document.addEventListener("keydown", (e) => {
    if (!active || $("view-compare").classList.contains("hidden") || $("shortcuts").open) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const k = e.key.toLowerCase();
    if (e.shiftKey && (e.code === "Digit1" || e.key === "ArrowLeft")) downvote("left");
    else if (e.shiftKey && (e.code === "Digit2" || e.key === "ArrowRight")) downvote("right");
    else if (k === "1" || e.key === "ArrowLeft") choose("left");
    else if (k === "2" || e.key === "ArrowRight") choose("right");
    else if (k === "u") undoPick();
    else if (k === "s") skipPair();
    else if (k === "q") togglePreview("left");
    else if (k === "w") togglePreview("right");
    else return;
    e.preventDefault();
  });
}

function wireUi() {
  $("source-input").addEventListener("input", updateLoadButtonState);
  $("source-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!$("btn-load").disabled) submitSource();
  });
  $("paste-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if ($("paste-input").value.trim()) loadPastedList();
    else setStatus($("paste-status"), "Paste at least two songs, one per line.", true);
  });
  const presetWrap = $("preset-buttons");
  for (const p of RANK_PRESETS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn-preset";
    const photo = document.createElement("img");
    photo.src = `photos/${p.photo}.jpg`;
    photo.alt = "";
    const name = document.createElement("span");
    name.textContent = p.label;
    b.append(photo, name);
    b.addEventListener("click", () => openArtist(p.id));
    presetWrap.appendChild(b);
  }
  $("btn-ready-cancel").addEventListener("click", hideReady);
  $("blind-mode").addEventListener("change", renderGoals);
  $("btn-challenge").addEventListener("click", () => {
    copyChallengeLink(readyLoad.label, readyLoad.tracks, $("ready-status"));
  });
  $("btn-challenge-result").addEventListener("click", () => {
    copyChallengeLink(currentResult.sourceLabel || currentResult.name, resultSongs(), $("share-status"));
  });
  $("btn-pick-all").addEventListener("click", () => setPickerChecks(true));
  $("btn-pick-none").addEventListener("click", () => setPickerChecks(false));
  $("picker-list").addEventListener("change", updatePickerCount);
  $("btn-picker-load").addEventListener("click", loadPickedAlbums);
  $("btn-picker-cancel").addEventListener("click", () => showNewStep("load-form"));
  window.addEventListener("hashchange", openChallengeLink);

  $("card-left").addEventListener("click", () => choose("left"));
  $("card-right").addEventListener("click", () => choose("right"));
  $("preview-left").addEventListener("click", () => togglePreview("left"));
  $("preview-right").addEventListener("click", () => togglePreview("right"));
  $("down-left").addEventListener("click", () => downvote("left"));
  $("down-right").addEventListener("click", () => downvote("right"));
  $("btn-undo").addEventListener("click", undoPick);
  $("btn-skip-pair").addEventListener("click", skipPair);
  $("btn-shortcuts").addEventListener("click", () => $("shortcuts").showModal());
  $("btn-shortcuts-close").addEventListener("click", () => $("shortcuts").close());
  $("btn-back-home-compare").addEventListener("click", leaveCompare);

  $("btn-back-home-results").addEventListener("click", () => showView("home"));
  $("btn-new").addEventListener("click", () => {
    showView("home");
    $("source-input").focus();
  });
  $("btn-restart").addEventListener("click", rankAgain);
  $("save-name").addEventListener("change", renameCurrentResult);
  $("btn-share-copy-link").addEventListener("click", copyShareLink);
  const closeMenu = () => ($("export-menu").open = false);
  $("btn-export").addEventListener("click", () => (closeMenu(), copyAsText()));
  $("btn-export-csv").addEventListener("click", () => (closeMenu(), exportCsv()));
  $("btn-export-json").addEventListener("click", () => (closeMenu(), exportJson()));
  $("btn-share-download-page").addEventListener("click", () => (closeMenu(), downloadSharePage()));
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#export-menu")) closeMenu();
  });

  window.addEventListener("pagehide", () => persistActive(true));
}

/** Clears what the removed Spotify sign-in left in this browser. */
function removeSpotifyLeftovers() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key === "song_ranker_spotify_client_id" || key.startsWith("song_ranker_artist_cache")) localStorage.removeItem(key);
    }
  } catch {
    // storage blocked: nothing to clear
  }
}

async function init() {
  removeSpotifyLeftovers();
  initTheme();
  initKeyboard();
  wireUi();
  migrateLegacyProgress();
  showView("home");
  if (location.protocol === "file:") {
    setStatus(
      $("auth-status"),
      "Open over HTTP, not file://. Try: python3 -m http.server 8765 → http://127.0.0.1:8765/",
      true
    );
  }
  await openChallengeLink();
}

init().catch((err) => console.error(err));
