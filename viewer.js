(function () {
  function decodePayload(s) {
    if (!s) return null;
    try {
      s = s.replace(/-/g, "+").replace(/_/g, "/");
      while (s.length % 4) s += "=";
      var bin = atob(s);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var json = new TextDecoder().decode(bytes);
      return JSON.parse(json);
    } catch (e) {
      return null;
    }
  }

  function parseLocation() {
    var q = new URLSearchParams(window.location.search);
    var d = q.get("d");
    if (!d && window.location.hash) {
      var h = window.location.hash.replace(/^#/, "");
      if (h.indexOf("d=") === 0) d = h.slice(2);
    }
    return d ? decodeURIComponent(d) : null;
  }

  var data = null;
  var embedded = document.getElementById("sr-data");
  if (embedded) {
    try {
      data = JSON.parse(embedded.textContent);
    } catch (e) {}
  }
  if (!data) {
    var raw = parseLocation();
    data = raw ? decodePayload(raw) : null;
  }

  var errEl = document.getElementById("vh-err");
  var titleEl = document.getElementById("vh-title");
  var subEl = document.getElementById("vh-sub");
  var listEl = document.getElementById("vh-list");

  if (!data || data.v !== 1 || !Array.isArray(data.tracks)) {
    errEl.textContent =
      "No ranking data in this link. Open a link from Playing Favorites (Copy link), or use the downloaded HTML file.";
    errEl.classList.remove("hidden");
    return;
  }

  titleEl.textContent = data.title || "Shared ranking";
  var top = /^top(\d+)$/i.exec(String(data.goal || ""));
  var n = data.tracks.length;
  var date = data.createdAt ? new Date(data.createdAt) : null;
  var parts = [top ? "Top " + top[1] : n + (n === 1 ? " song" : " songs")];
  if (date && !isNaN(date)) parts.push("ranked " + date.toLocaleDateString(undefined, { dateStyle: "medium" }));
  subEl.textContent = parts.join(" · ");

  function add(parent, tag, className, text) {
    var node = document.createElement(tag);
    node.className = className;
    if (text != null) node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  data.tracks.forEach(function (row, i) {
    if (!row) return;
    var li = add(listEl, "li", "ranked-item" + (i < 3 ? " podium podium-" + (i + 1) : ""));
    add(li, "span", "rank-num", String(row.rank));
    var text = add(li, "span", "rank-text");
    // Share links are untrusted input: only link out to https URLs (blocks javascript: etc.).
    var href = null;
    try {
      var u = new URL(row.url);
      if (u.protocol === "https:") href = u.href;
    } catch (e) {}
    var title = add(text, href ? "a" : "span", "rank-title", row.name);
    if (href) {
      title.href = href;
      title.target = "_blank";
      title.rel = "noopener";
    }
    var sub = [row.artists, row.album].filter(Boolean).join(" · ");
    if (sub) add(text, "span", "rank-meta", sub);
  });

  // A shared top-N list doesn't say which songs missed out, so it has no stats.
  var stats = top ? null : window.SongStats.compute(data.tracks.filter(Boolean));
  var podium = listEl.querySelectorAll(".podium");
  if (stats && podium.length) podium[podium.length - 1].after(window.SongStats.render(stats));
})();
