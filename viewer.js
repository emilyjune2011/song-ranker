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
  var card = document.getElementById("vh-card");
  var titleEl = document.getElementById("vh-title");
  var subEl = document.getElementById("vh-sub");
  var metaEl = document.getElementById("vh-meta");
  var listEl = document.getElementById("vh-list");

  if (!data || data.v !== 1 || !Array.isArray(data.tracks)) {
    errEl.textContent =
      "No ranking data in this link. Open a link from Song ranker (Copy link), or use the downloaded HTML file.";
    errEl.classList.remove("hidden");
    subEl.textContent = "Nothing to show";
    return;
  }

  titleEl.textContent = data.title || "Shared ranking";
  var dt = data.createdAt ? new Date(data.createdAt) : null;
  subEl.textContent = dt ? "Shared · " + dt.toLocaleString() : "Shared list";

  metaEl.innerHTML = "";
  if (data.goal && data.goal !== "full") {
    var b = document.createElement("span");
    b.className = "badge";
    var g = String(data.goal);
    b.textContent = g.replace(/^top(\d+)$/i, "Top $1").replace(/^top/, "Top ");
    metaEl.appendChild(b);
  }
  var n = document.createElement("span");
  n.textContent = data.tracks.length + " tracks";
  metaEl.appendChild(n);

  listEl.innerHTML = "";
  data.tracks.forEach(function (row) {
    var li = document.createElement("li");
    // Share links are untrusted input: only link out to https URLs (blocks javascript: etc.).
    var href = null;
    try {
      var u = new URL(row.url);
      if (u.protocol === "https:") href = u.href;
    } catch (e) {}
    var a = document.createElement(href ? "a" : "span");
    if (href) {
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener";
    }
    a.textContent = row.rank + ". " + row.name;
    li.appendChild(a);
    if (row.artists || row.album) {
      var sub = document.createElement("span");
      sub.className = "sub";
      sub.textContent = [row.artists, row.album].filter(Boolean).join(" · ");
      li.appendChild(sub);
    }
    listEl.appendChild(li);
  });

  card.classList.remove("hidden");
})();
