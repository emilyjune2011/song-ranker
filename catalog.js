/**
 * Song sources that need no sign-in, plus challenge links.
 *
 * - Apple's iTunes Search API: search, discographies, album tracks, 30s previews.
 *   Roughly 20 requests a minute per visitor, so lookups are batched.
 * - Matching: finds a song from its written title and artist (pasted lists).
 * - Challenge links: a song list packed into the URL hash, so nothing is stored anywhere.
 */
(function (global) {
  "use strict";

  const ITUNES = "https://itunes.apple.com";
  /** Apple song ids are stored as "a<digits>". Anything else is a song known only by its text. */
  const APPLE_ID = /^a\d{1,15}$/;
  const MAX_CHALLENGE_SONGS = 1000;
  const MAX_CHALLENGE_BYTES = 500_000;

  const responses = new Map();

  function busyError() {
    const err = new Error("Couldn’t reach Apple’s music catalog. It may be busy, so wait a minute and try again.");
    err.code = "APPLE_BUSY";
    return err;
  }

  async function itunes(path) {
    if (responses.has(path)) return responses.get(path);
    let res;
    try {
      res = await fetch(ITUNES + path);
    } catch {
      // Apple's rate-limit response has no CORS header, so it looks like a network failure.
      if (navigator.onLine === false) throw new Error("You seem to be offline.");
      throw busyError();
    }
    if (res.status === 403 || res.status === 429) throw busyError();
    if (!res.ok) throw new Error(`Apple’s music catalog returned an error (${res.status}).`);
    const results = (await res.json()).results || [];
    responses.set(path, results);
    return results;
  }

  function artwork(url) {
    return url ? url.replace(/\/\d+x\d+bb\./, "/300x300bb.") : null;
  }

  function toAlbum(c) {
    const name = c.collectionName || "";
    return {
      id: c.collectionId,
      name,
      artist: c.artistName || "",
      artistId: c.artistId,
      image: artwork(c.artworkUrl100),
      year: String(c.releaseDate || "").slice(0, 4),
      released: c.releaseDate || "",
      count: c.trackCount || 0,
      clean: c.collectionExplicitness === "cleaned",
      short: / - (Single|EP)$/.test(name),
    };
  }

  function toTrack(t) {
    return {
      id: `a${t.trackId}`,
      name: t.trackName,
      artists: t.artistName || "",
      album: t.collectionName || "",
      image: artwork(t.artworkUrl100),
      url: String(t.trackViewUrl || "").replace(/&uo=\d+$/, ""),
      preview: t.previewUrl || null,
    };
  }

  const isSong = (r) => r.wrapperType === "track" && r.kind === "song" && r.trackId;

  async function search(term) {
    const q = encodeURIComponent(term);
    const [artists, albums] = await Promise.all([
      itunes(`/search?term=${q}&entity=musicArtist&limit=5`),
      itunes(`/search?term=${q}&entity=album&limit=12`),
    ]);
    return {
      artists: artists
        .filter((a) => a.artistId)
        .map((a) => ({ id: a.artistId, name: a.artistName, genre: a.primaryGenreName || "" })),
      albums: uniqueAlbums(albums.filter((c) => c.collectionId).map(toAlbum)),
    };
  }

  /** One entry per title: explicit over clean, then the fuller release. Keeps the given order. */
  function uniqueAlbums(albums) {
    const best = new Map();
    for (const a of albums) {
      const key = `${a.name}|${a.artist}`.toLowerCase();
      const cur = best.get(key);
      if (!cur || (cur.clean && !a.clean) || (cur.clean === a.clean && a.count > cur.count)) best.set(key, a);
    }
    return [...best.values()];
  }

  /** Everything by an artist, oldest first. `own` is false for other people's releases they appear on. */
  async function artistAlbums(artistId) {
    const results = await itunes(`/lookup?id=${artistId}&entity=album&limit=200`);
    const name = results.find((r) => r.wrapperType === "artist")?.artistName || "Artist";
    const albums = uniqueAlbums(results.filter((r) => r.collectionId).map(toAlbum));
    for (const a of albums) {
      a.own = a.artistId === artistId || a.artist.toLowerCase().includes(name.toLowerCase());
    }
    albums.sort((a, b) => a.released.localeCompare(b.released));
    return { name, albums };
  }

  /** Songs from several albums, in the order given. */
  async function albumSongs(albumIds) {
    const byAlbum = new Map();
    let info = null;
    for (let i = 0; i < albumIds.length; i += 25) {
      const chunk = albumIds.slice(i, i + 25);
      const results = await itunes(`/lookup?id=${chunk.join(",")}&entity=song&limit=200`);
      for (const r of results) {
        if (r.wrapperType === "collection" && !info) info = toAlbum(r);
        if (!isSong(r)) continue;
        if (!byAlbum.has(r.collectionId)) byAlbum.set(r.collectionId, []);
        byAlbum.get(r.collectionId).push(toTrack(r));
      }
    }
    return { info, tracks: albumIds.flatMap((id) => byAlbum.get(id) || []) };
  }

  async function songsByIds(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 150) {
      const results = await itunes(`/lookup?id=${ids.slice(i, i + 150).map((id) => id.slice(1)).join(",")}`);
      out.push(...results.filter(isSong).map(toTrack));
    }
    return out;
  }

  /* ---------- Matching written songs to Apple ---------- */

  /** Words that mark a different recording. A match must agree on these. */
  const VERSION_WORDS = /\b(remix|mix|live|acoustic|karaoke|instrumental|demo|sped|slowed|lullaby|tribute|cover|unplugged|a ?cappella|session|rendition|originally performed)\b/g;
  /** Artists the two services name differently. */
  const ARTIST_ALIASES = { ye: "kanye west" };

  /** Lowercase letters and digits only, without accents. */
  function plain(s) {
    return String(s || "")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/['\u2018\u2019]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  }

  /** Title without credits and release notes: "(feat. X)", "- Remastered 2011", "[Bonus Track]"… */
  function coreTitle(name) {
    const noise = /\b(feat|ft|featuring|with|from|remaster(ed)?|single version|album version|radio edit|explicit|clean|mono|stereo|bonus track|deluxe)\b/i;
    return String(name || "")
      .replace(/\s*[([][^)\]]*[)\]]/g, (m) => (noise.test(m) ? "" : m))
      .replace(/\s+-\s+.*$/, (m) => (noise.test(m) ? "" : m))
      .replace(/\s+(feat|ft)\.?\s.*$/i, "");
  }

  function artistNames(s) {
    return String(s || "")
      .split(/,| & | x | feat\.? /i)
      .map(plain)
      .filter(Boolean)
      .map((a) => ARTIST_ALIASES[a] || a);
  }

  const versionOf = (s) => (plain(s).match(VERSION_WORDS) || []).sort().join();

  /** Best candidate that is really the same recording, or null. */
  function pickMatch(track, results) {
    const title = plain(coreTitle(track.name)) || track.name;
    const version = versionOf(track.name);
    const artists = artistNames(track.artists);
    const whole = plain(track.artists);
    const anyArtist = !artists.length; // a bare title: take Apple's top result
    let best = null;
    for (const r of results) {
      if (!isSong(r) || !r.previewUrl) continue;
      const theirTitle = plain(coreTitle(r.trackName)) || r.trackName;
      if (versionOf(r.trackName) !== version) continue;
      const theirs = artistNames(r.artistName);
      if (!anyArtist && plain(r.artistName) !== whole && !artists.some((a) => theirs.includes(a))) continue;
      const exact = theirTitle === title;
      if (!exact && !theirTitle.startsWith(`${title} `) && !title.startsWith(`${theirTitle} `)) continue;
      const gap = track.ms && r.trackTimeMillis ? Math.abs(track.ms - r.trackTimeMillis) / 1000 : 0;
      // A looser title is only believable when the length agrees.
      if (!exact && (anyArtist || !track.ms || gap > 4)) continue;
      const score = (exact ? 0 : 20) + Math.min(gap, 60) + (r.trackExplicitness === "cleaned" ? 1 : 0);
      if (!best || score < best.score) best = { score, r };
    }
    return best ? toTrack(best.r) : null;
  }

  /**
   * Finds a song in Apple's catalog. Usually one request. Apple's search leaves out some
   * well-known songs, so on a miss this finds the song's album in the
   * artist's full list and looks there.
   */
  async function matchSong(track) {
    // Without an album the text was typed by someone, so title and artist may be swapped.
    const typed = !track.album;
    const alt = track.alt || (typed && track.artists ? { name: track.artists, artists: track.name } : null);
    const pick = (results) => pickMatch(track, results) || (alt && pickMatch(alt, results));
    const artist = (typed ? track.artists || "" : track.artists.split(",")[0]).trim();
    const main = ARTIST_ALIASES[artist.toLowerCase()] || artist;
    const results = await itunes(
      `/search?term=${encodeURIComponent(`${main} ${coreTitle(track.name)}`.trim())}&entity=song&limit=25`
    );
    const hit = pick(results);
    if (hit || !artist) return hit;
    const names = [plain(main), alt && plain(alt.artists)].filter(Boolean);
    const artistId = results.find((r) => r.artistId && names.includes(plain(r.artistName)))?.artistId;
    if (!artistId) return null;
    const albumTitle = plain(coreTitle(track.album));
    const albums = (await itunes(`/lookup?id=${artistId}&entity=album&limit=200`)).filter((a) => a.collectionId);
    const chosen = albumTitle
      ? albums.filter((a) => plain(a.collectionName).startsWith(albumTitle)).slice(0, 4)
      : albums.filter((a) => a.trackCount > 4 && a.collectionExplicitness !== "cleaned").slice(0, 40);
    if (!chosen.length) return null;
    return pick(await itunes(`/lookup?id=${chosen.map((a) => a.collectionId).join(",")}&entity=song&limit=200`));
  }

  /**
   * Matches the first songs of a list quickly. Apple allows a burst of roughly 50 requests
   * and then about one every few seconds, so this stops at `limit` or at the first refusal.
   * Resolves to an array parallel to `tracks`: the Apple song, null when Apple doesn't
   * have it, or undefined when it wasn't looked up.
   */
  async function matchSongs(tracks, limit, onProgress) {
    const out = new Array(tracks.length).fill(undefined);
    const total = Math.min(tracks.length, limit);
    let next = 0;
    let done = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && next < total) {
        const i = next++;
        try {
          out[i] = await matchSong(tracks[i]);
          onProgress?.(++done, total);
        } catch {
          stopped = true;
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return out;
  }

  function parseAppleLink(input) {
    const m = String(input).match(/(?:music|itunes)\.apple\.com\/(?:[a-z]{2}\/)?(album|artist|playlist)\/(?:[^/?#]+\/)?([\w.-]+)/);
    if (!m) return null;
    if (m[1] === "playlist") return { type: "playlist" };
    const id = Number(m[2].replace(/^id/, ""));
    return id ? { type: m[1], id } : null;
  }

  /* ---------- Challenge links ---------- */

  function toBase64Url(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function fromBase64Url(s) {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }

  async function deflate(text) {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /** Inflates with a size cap: links come from anyone, and a tiny one can expand hugely. */
  async function inflate(bytes) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.length;
      if (size > MAX_CHALLENGE_BYTES) {
        reader.cancel().catch(() => {});
        throw new Error("too big");
      }
      text += decoder.decode(value, { stream: true });
    }
  }

  /**
   * Packs a song list into a short string, or returns null when it can't be shared.
   * Apple songs are just ids (sorted, stored as differences), because the catalog can be
   * looked up by anyone. Other songs carry their title, artist, length and album.
   */
  async function encodeChallenge(title, tracks) {
    const data = { v: 1, t: String(title || "").slice(0, 120) };
    if (tracks.length < 2 || tracks.length > MAX_CHALLENGE_SONGS) return null;
    // `appleId` is set on songs that were matched after ranking had started.
    const appleIdOf = (t) => (APPLE_ID.test(t.id) ? t.id : t.appleId);
    const apple = tracks.filter(appleIdOf);
    const others = tracks.filter((t) => !appleIdOf(t));
    if (apple.length) {
      const ids = [...new Set(apple.map((t) => Number(appleIdOf(t).slice(1))))].sort((a, b) => a - b);
      data.a = ids.map((id, i) => (id - (i ? ids[i - 1] : 0)).toString(36)).join(".");
    }
    // The first field held an id in early links; it is no longer read.
    if (others.length) data.s = others.map((t) => [0, t.name, t.artists, Math.round((t.ms || 0) / 1000), t.album || ""]);
    const json = JSON.stringify(data);
    // The first character says how the rest is packed: z = deflated, j = plain.
    if (typeof CompressionStream === "undefined") return `j${toBase64Url(new TextEncoder().encode(json))}`;
    return `z${toBase64Url(await deflate(json))}`;
  }

  /** Returns { title, tracks }. Throws a readable error for damaged links. */
  async function decodeChallenge(code) {
    let data;
    try {
      const bytes = fromBase64Url(code.slice(1));
      data = JSON.parse(code[0] === "z" ? await inflate(bytes) : new TextDecoder().decode(bytes));
      if (data.v !== 1) throw new Error("version");
    } catch {
      throw new Error("This challenge link is damaged or incomplete. Ask for it to be sent again.");
    }
    const title = String(data.t || "Challenge").slice(0, 120);
    const tracks = [];
    if (typeof data.a === "string") {
      let id = 0;
      const ids = data.a
        .split(".")
        .slice(0, MAX_CHALLENGE_SONGS)
        .map((d) => `a${(id += parseInt(d, 36))}`)
        .filter((x) => APPLE_ID.test(x));
      if (ids.length) tracks.push(...(await songsByIds(ids)));
    }
    if (Array.isArray(data.s)) {
      const songs = data.s
        .slice(0, MAX_CHALLENGE_SONGS)
        .filter((r) => Array.isArray(r) && r[1])
        .map(([, name, artists, secs, album], i) => ({
          id: `p${i}`,
          name: String(name || "Unknown song").slice(0, 300),
          artists: String(artists || "").slice(0, 300),
          album: String(album || "").slice(0, 300),
          image: null,
          ms: (Number(secs) || 0) * 1000,
          url: "",
        }));
      tracks.push(...songs);
    }
    return { title, tracks };
  }

  global.SongCatalog = {
    search,
    artistAlbums,
    albumSongs,
    matchSong,
    matchSongs,
    parseAppleLink,
    encodeChallenge,
    decodeChallenge,
  };
})(window);
