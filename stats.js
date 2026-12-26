/**
 * Stats for a finished ranking (used by app.js and viewer.js).
 * Works only from the ranked songs, so older saved lists and share links get stats too.
 */
(function () {
  /** Albums with fewer ranked songs than this are left out: one lucky song doesn't make a top album. */
  const MIN_SONGS = 3;

  const EDITION = /\s*[([][^)\]]*\b(deluxe|expanded|remaster(ed)?|anniversary|bonus|edition)\b[^)\]]*[)\]]/gi;
  const baseTitle = (name) => name.replace(EDITION, "").trim() || name;
  const firstArtist = (artists) => String(artists || "").toLowerCase().split(/,| & | feat/)[0].trim();

  /** The value that appears most often. */
  function mostCommon(values) {
    const counts = new Map();
    for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /**
   * Groups songs by album. Songs with the same Apple album ID belong together whoever sings them;
   * then editions of one album (deluxe, remaster) by the same artist are merged.
   */
  function byAlbum(songs) {
    const releases = new Map();
    for (const s of songs) {
      if (!s.album || / - Single$/.test(s.album)) continue;
      const id = /\/album\/(?:[^/]+\/)?(\d+)/.exec(s.url || "")?.[1];
      const key = id || `${s.album.toLowerCase()}|${firstArtist(s.artists)}`;
      if (!releases.has(key)) releases.set(key, []);
      releases.get(key).push(s);
    }
    const albums = new Map();
    for (const list of releases.values()) {
      const key = `${baseTitle(list[0].album).toLowerCase()}|${mostCommon(list.map((s) => firstArtist(s.artists)))}`;
      albums.set(key, [...(albums.get(key) || []), ...list]);
    }
    return [...albums.values()].map((list) => toGroup(baseTitle(mostCommon(list.map((s) => s.album))), list));
  }

  function byArtist(songs) {
    const artists = new Map();
    for (const s of songs) {
      if (!s.artists) continue;
      const key = s.artists.toLowerCase();
      artists.set(key, [...(artists.get(key) || []), s]);
    }
    return [...artists.values()].map((list) => toGroup(list[0].artists, list));
  }

  function toGroup(name, list) {
    const songs = [...list].sort((a, b) => a.rank - b.rank);
    const ranked = songs.filter((s) => s.rank);
    return {
      name,
      songs,
      ranked,
      best: ranked[0],
      worst: ranked[ranked.length - 1],
      average: ranked.reduce((sum, s) => sum + s.rank, 0) / ranked.length,
      image: (ranked.find((s) => s.image) || songs.find((s) => s.image))?.image || null,
    };
  }

  /** Albums, or artists when the list isn't built around albums (such as a pasted list). */
  function group(songs) {
    for (const [kind, list] of [["album", byAlbum(songs)], ["artist", byArtist(songs)]]) {
      const big = list.filter((g) => g.songs.length >= MIN_SONGS);
      if (big.length >= 2) return { kind, groups: big };
    }
    return null;
  }

  const maxBy = (list, score) => list.reduce((best, g) => (score(g) > score(best) ? g : best));
  const spread = (g) => g.worst.rank - g.best.rank;
  const avg = (g) => `#${Number(g.average.toFixed(1))}`;

  /**
   * @param tracks ranked songs, best first
   * @param allSongs every song that was in the running, for a top-N list
   * @returns {{ kind, items: { label, name, detail, image }[], table: { name, detail }[] } | null}
   */
  function compute(tracks, allSongs) {
    const songs = tracks.map((t, i) => ({ ...t, name: String(t.name || ""), album: String(t.album || ""), rank: i + 1 }));
    return allSongs ? topListStats(songs, allSongs) : fullListStats(songs);
  }

  function fullListStats(songs) {
    const found = group(songs);
    if (!found) return null;
    const { kind } = found;
    const groups = [...found.groups].sort((a, b) => a.average - b.average || b.songs.length - a.songs.length);
    const top = groups[0];
    const bottom = groups[groups.length - 1];
    const items = [];
    const add = (label, g, detail) => items.push({ label, name: g.name, detail, image: g.image });

    add(`Top ${kind}`, top, `Its songs average ${avg(top)}`);
    add(`Bottom ${kind}`, bottom, `Its songs average ${avg(bottom)}`);
    const wide = maxBy(groups, spread);
    add("Biggest spread", wide, `From #${wide.best.rank} “${wide.best.name}” to #${wide.worst.rank} “${wide.worst.name}”`);
    if (groups.length > 2) {
      const tight = maxBy(groups, (g) => -spread(g));
      if (tight !== wide) add("Most consistent", tight, `All ${tight.songs.length} songs landed between #${tight.best.rank} and #${tight.worst.rank}`);
    }
    if (songs.length >= 20) {
      const inTen = (g) => g.ranked.filter((s) => s.rank <= 10).length;
      const most = maxBy(groups, inTen);
      if (inTen(most) > 1) add("Most in the top 10", most, `${inTen(most)} of the 10`);
    }
    items.push({ label: kind === "album" ? "Best song on the bottom album" : "Best song by the bottom artist", name: bottom.best.name, detail: `#${bottom.best.rank}, from ${bottom.name}`, image: bottom.best.image });
    return {
      kind,
      items,
      table: groups.length > 2 ? groups.map((g) => ({ name: g.name, detail: `average ${avg(g)} · ${g.songs.length} songs` })) : [],
    };
  }

  /** In a top-N list the other songs have no position, so averages would mislead: count who made it. */
  function topListStats(songs, allSongs) {
    const ranks = new Map(songs.map((s) => [s.id, s]));
    const found = group(allSongs.map((s) => ranks.get(s.id) || { ...s, name: String(s.name || ""), album: String(s.album || ""), rank: 0 }));
    if (!found) return null;
    const { kind } = found;
    const n = songs.length;
    const made = (g) => g.ranked.length;
    const share = (g) => made(g) / g.songs.length;
    const groups = [...found.groups].sort((a, b) => made(b) - made(a) || share(b) - share(a));
    if (!made(groups[0])) return null;
    const items = [];
    const add = (label, g, detail) => items.push({ label, name: g.name, detail, image: g.image });
    add(`Top ${kind}`, groups[0], `${made(groups[0])} of the top ${n}`);
    const rate = maxBy(groups, share);
    add("Best hit rate", rate, `${made(rate)} of its ${rate.songs.length} songs made the list`);
    const out = groups.filter((g) => !made(g));
    if (out.length) {
      const big = maxBy(out, (g) => g.songs.length);
      const others = out.length - 1;
      add("Shut out", big, `None of its ${big.songs.length} songs made it${others ? `, and ${others} other ${kind}${others > 1 ? "s" : ""} missed too` : ""}`);
    }
    return { kind, items, table: groups.length > 2 ? groups.map((g) => ({ name: g.name, detail: `${made(g)} of ${g.songs.length} songs` })) : [] };
  }

  /** Builds the stats block as a list item, to sit in the ranked list after the top three. */
  function render(stats, makeArt) {
    const node = (tag, className, text) => {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (text != null) el.textContent = text;
      return el;
    };
    const li = node("li", "stats");
    li.append(node("h2", "section-title", "Stats"));
    const grid = node("dl", "stat-grid");
    for (const item of stats.items) {
      const box = node("div", "stat");
      if (makeArt && item.image) box.append(makeArt(item.image, "stat-art"));
      const text = node("div", "stat-text");
      text.append(node("dt", "stat-label", item.label), node("dd", "stat-name", item.name), node("dd", "stat-detail", item.detail));
      box.append(text);
      grid.append(box);
    }
    li.append(grid);
    if (stats.table.length) {
      const more = node("details", "stat-more");
      more.append(node("summary", "", `Every ${stats.kind}, ranked`));
      const ol = node("ol", "stat-table");
      for (const row of stats.table) {
        const item = node("li");
        item.append(node("span", "stat-row-name", row.name), node("span", "stat-row-detail", row.detail));
        ol.append(item);
      }
      more.append(ol);
      li.append(more);
    }
    return li;
  }

  window.SongStats = { compute, render };
})();
