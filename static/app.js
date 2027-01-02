/* app.js - Music collection UI */

const FILTERS = {
  has_lyrics: "Has lyrics", no_lyrics: "No lyrics", has_tags: "Tagged",
  owned_singles: "Owned singles", released_as_single: "Released as single",
};
const VIEWS = ["albums", "album", "songs", "lists", "list", "maintenance"];

// Everything on screen is described by the page address, so reload, Back and bookmarks work.
let state = readUrl();
// Which collection is on screen. Vinyl and CD are never shown together.
const media = state.media;
localStorage.setItem("media", media);

let jobPollTimer = null;
let currentJobId = null;

function readUrl() {
  const p = new URLSearchParams(location.search);
  const view = p.get("view");
  const asked = p.get("media") || localStorage.getItem("media");
  return {
    media: asked === "cd" ? "cd" : "vinyl",
    view: VIEWS.includes(view) ? view : "albums",
    album: Number(p.get("album")) || null,
    list: Number(p.get("list")) || null,
    q: p.get("q") || "",
    styles: p.getAll("style"),
    tags: p.getAll("tag"),
    decade: p.get("decade"),
    format: p.get("format"),
    filter: p.get("filter"),
    sort: p.get("sort") || "artist",
    page: Number(p.get("page")) || 1,
  };
}

function toUrl(s) {
  const p = new URLSearchParams({ media: s.media });
  if (s.view !== "albums") p.set("view", s.view);
  ["album", "list", "q", "decade", "format", "filter"].forEach(k => { if (s[k]) p.set(k, s[k]); });
  s.styles.forEach(v => p.append("style", v));
  s.tags.forEach(v => p.append("tag", v));
  if (s.sort !== "artist") p.set("sort", s.sort);
  if (s.page > 1) p.set("page", s.page);
  return `/?${p}`;
}

function go(changes, { replace = false } = {}) {
  state = { ...state, page: 1, ...changes };
  history[replace ? "replaceState" : "pushState"](null, "", toUrl(state));
  render();
}

// ── Utility ──────────────────────────────────

function el(id) { return document.getElementById(id); }

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseTags(json) {
  try { return JSON.parse(json) || []; } catch { return []; }
}

async function apiFetch(url, opts = {}) {
  const target = new URL(url, location.origin);
  target.searchParams.set("media", media);
  const res = await fetch(target, opts);
  if (!res.ok) {
    const body = await res.text();
    let message = body;
    try { message = JSON.parse(body).error || body; } catch { /* not JSON */ }
    throw new Error(message);
  }
  return res.json();
}

function sendJson(url, body, method = "POST") {
  return apiFetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function filterQuery() {
  const p = new URLSearchParams({ sort: state.sort });
  ["q", "decade", "format", "filter"].forEach(k => { if (state[k]) p.set(k, state[k]); });
  state.styles.forEach(v => p.append("style", v));
  state.tags.forEach(v => p.append("tag", v));
  return p;
}

function hasFilters() {
  return Boolean(state.q || state.tags.length || state.decade || state.format || state.filter || state.styles.length);
}

function emptyMessage() {
  if (hasFilters()) return "<p>Nothing matches these filters.</p>";
  const label = media === "cd" ? "CDs" : "vinyl";
  return `<p>No ${label} yet. Add releases to your Discogs collection, then choose Update library.</p>`;
}

// ── Stats ─────────────────────────────────────

async function loadStats() {
  try {
    const s = await apiFetch("/api/stats");
    el("stats-display").textContent = `${s.albums} albums · ${s.tracks} tracks`;
  } catch (_) {}
}

// ── Rendering ─────────────────────────────────

let renderSeq = 0;   // a slow response must not overwrite a newer view

async function render() {
  const seq = ++renderSeq;
  const view = state.view;
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("hidden", v.id !== `${view}-view`));
  const browsing = view === "albums" || view === "songs";
  el("filter-bar").classList.toggle("hidden", !browsing);
  el("pills").classList.toggle("hidden", !browsing);
  el("browse-bar").classList.toggle("hidden", view === "maintenance");
  el("result-info").textContent = "";
  document.querySelectorAll(".view-tabs button").forEach(b => {
    const current = b.dataset.view === view || b.dataset.view === { album: "albums", list: "lists" }[view];
    if (current) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  el("btn-debug").classList.toggle("active", view === "maintenance");
  if (el("search").value.trim() !== state.q) el("search").value = state.q;
  el("sort-select").value = state.sort;
  el("sort-select").querySelector('[value="song"]').disabled = view === "albums";
  renderPills();
  renderFacets();

  try {
    if (view === "albums") await renderAlbums(seq);
    else if (view === "album") await renderAlbum(seq);
    else if (view === "songs") await renderSongs(seq);
    else if (view === "lists") await renderLists(seq);
    else if (view === "list") await renderList(seq);
    else { loadLlmStatus(); loadDebugHealth(); loadRemoved(); }
  } catch (err) {
    if (seq === renderSeq) el("result-info").textContent = `Could not load: ${err.message}`;
  }
}

function coverHtml(album) {
  const initials = (album.title || "?").slice(0, 2).toUpperCase();
  const img = album.cover_url
    ? `<img src="${escHtml(album.cover_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`
    : "";
  return `<span class="cover">${escHtml(initials)}${img}</span>`;
}

async function renderAlbums(seq) {
  const albums = await apiFetch(`/api/albums?${filterQuery()}`);
  if (seq !== renderSeq) return;
  el("result-info").textContent = `${albums.length} albums`;
  el("tag-done").textContent = `Show ${albums.length} albums`;
  const grid = el("albums-view");
  grid.innerHTML = albums.length ? "" : emptyMessage();
  albums.forEach(a => {
    const tile = document.createElement("a");
    tile.className = "album-tile";
    const next = { ...state, view: "album", album: a.discogs_id };
    tile.href = toUrl(next);
    tile.innerHTML = `${coverHtml(a)}<strong>${escHtml(a.title)}</strong>
      <small>${escHtml(a.artists_sort || "")} · ${a.year || "?"}</small>`;
    tile.addEventListener("click", e => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;   // let the browser open a new tab
      e.preventDefault();
      go({ view: "album", album: a.discogs_id });
      scrollTo(0, 0);
    });
    grid.appendChild(tile);
  });
}

// "A1" → Side A on vinyl; "2-05" → Disc 2 on CD.
function groupName(position) {
  const match = String(position || "").match(media === "cd" ? /^(\d+)[-.]/ : /^([A-Z])/i);
  if (!match) return "";
  return media === "cd" ? `Disc ${match[1]}` : `Side ${match[1].toUpperCase()}`;
}

function sideBadges(sides) {
  const list = String(sides || "").split(/,|\|\|\|/).filter(Boolean);
  let html = "";
  if (list.includes("A")) html += '<span class="badge badge-aside">A-side single</span>';
  if (list.includes("B")) html += '<span class="badge badge-bside">B-side single</span>';
  return html;
}

async function renderAlbum(seq) {
  const album = await apiFetch(`/api/albums/${state.album}`);
  if (seq !== renderSeq) return;
  const box = el("album-view");
  box.innerHTML = `
    <button class="outline secondary" id="btn-album-back">← Albums</button>
    <div class="album-head">${coverHtml(album)}
      <div>
        <h2>${escHtml(album.title)}</h2>
        <p>${escHtml(album.artists_sort || "")} · ${album.year || "?"}<br>
           <small>${escHtml(album.format || "")}</small></p>
        <div id="album-styles"></div>
        <p><a href="https://www.discogs.com/release/${album.discogs_id}" target="_blank" rel="noopener">View on Discogs ↗</a></p>
      </div>
    </div>
    <div id="album-tracks"></div>`;
  el("btn-album-back").addEventListener("click", () => go({ view: "albums", album: null }));
  album.style_list.forEach(name => {
    el("album-styles").appendChild(pill(name, false, () => go({ view: "albums", album: null, styles: [name] })));
  });

  const list = el("album-tracks");
  let group = null;
  album.tracks.forEach(t => {
    const name = groupName(t.position);
    if (name !== group) {
      group = name;
      if (name) list.insertAdjacentHTML("beforeend", `<h3 class="side-title">${escHtml(name)}</h3>`);
    }
    list.appendChild(trackCard(t, {
      meta: [t.position, t.artists].filter(Boolean).join(" · "),
      text: t.summary_casual,
      badges: sideBadges(t.single_sides),
    }));
  });
  if (!album.tracks.length) list.innerHTML = "<p>No tracks yet. The next update will try again.</p>";
}

function trackCard(t, { meta, text, badges = "", tags = [] }) {
  const card = document.createElement("article");
  card.className = "track-card";
  card.innerHTML = `
    <h4><button type="button" class="linklike">${escHtml(t.title)}</button></h4>
    <div class="track-meta">${escHtml(meta)}</div>
    ${badges ? `<div class="track-chips">${badges}</div>` : ""}
    ${text ? `<p class="track-summary">${escHtml(text)}</p>` : ""}
    <div class="track-tags"></div>
    <div class="track-card-list-popover-wrap"><button type="button" class="track-card-list-btn">+ List</button></div>`;
  tags.forEach(tag => {
    card.querySelector(".track-tags").appendChild(
      pill(tag, state.tags.includes(tag), () => go({ view: "songs", tags: [tag] })));
  });
  const listButton = card.querySelector(".track-card-list-btn");
  listButton.addEventListener("click", e => {
    e.stopPropagation();
    toggleListPopover(listButton.parentElement, t.id);
  });
  // The title is a real button, so the card also works from the keyboard.
  card.addEventListener("click", e => {
    if (!e.target.closest(".track-card-list-popover-wrap, .tag-pill")) openModal(t.id);
  });
  return card;
}

async function renderSongs(seq) {
  const params = filterQuery();
  params.set("page", state.page);
  const { tracks, total, page, per_page } = await apiFetch(`/api/tracks?${params}`);
  if (seq !== renderSeq) return;
  const pages = Math.ceil(total / per_page);
  el("result-info").textContent = pages > 1 ? `${total} tracks — page ${page} of ${pages}` : `${total} tracks`;
  el("tag-done").textContent = `Show ${total} tracks`;
  const box = el("tracks");
  box.innerHTML = tracks.length ? "" : emptyMessage();
  tracks.forEach(t => {
    const summary = t.summary || "";
    let badges = sideBadges(t.singles_sides);
    if (t.in_list) badges += '<span class="badge badge-list">in list</span>';
    box.appendChild(trackCard(t, {
      meta: `${t.artists || t.artists_sort || ""} — ${t.album} (${t.year || "?"})${t.position ? ` · ${t.position}` : ""}`,
      text: summary.length > 200 ? `${summary.slice(0, 200).trimEnd()}…` : summary,
      badges,
      tags: parseTags(t.theme_tags),
    }));
  });
  renderPagination(total, page, per_page);
}

function renderPagination(total, page, per_page) {
  const pages = Math.ceil(total / per_page);
  const pag = el("pagination");
  pag.innerHTML = "";
  if (pages <= 1) return;

  const mkBtn = (label, p, disabled = false) => {
    const btn = document.createElement("button");
    btn.textContent = label;
    btn.className = "outline secondary";
    btn.disabled = disabled;
    btn.addEventListener("click", () => { go({ page: p }); scrollTo(0, 0); });
    return btn;
  };

  pag.appendChild(mkBtn("« First", 1, page === 1));
  pag.appendChild(mkBtn("‹ Prev", page - 1, page === 1));
  pag.appendChild(mkBtn("Next ›", page + 1, page === pages));
  pag.appendChild(mkBtn("Last »", pages, page === pages));
}

// ── Filters ───────────────────────────────────

function pill(label, active, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tag-pill";
  btn.classList.toggle("active", active);
  btn.setAttribute("aria-pressed", String(active));
  btn.textContent = label;
  btn.addEventListener("click", e => { e.stopPropagation(); onClick(); });
  return btn;
}

let facetData = { styles: [], decades: [], formats: [], tags: [] };

async function loadFacets() {
  try {
    const [styles, facets, tags] = await Promise.all([
      apiFetch("/api/styles"),
      apiFetch("/api/facets"),
      apiFetch("/api/tags"),
    ]);
    facetData = { styles, tags, decades: facets.decades, formats: facets.formats };
    renderFacets();
  } catch (_) {}
}

// ── Theme and tag panel ───────────────────────

const OTHER_THEME = "Other";
let tagTheme = "";       // "" shows every theme
let tagSort = "count";

function toggleTag(tag) {
  go({ tags: state.tags.includes(tag) ? state.tags.filter(t => t !== tag) : [...state.tags, tag] });
}

// Themes with the number of tags each has in this collection.
function themeCounts() {
  const counts = new Map();
  if (!facetData.tags.some(t => t.theme)) return [];
  facetData.tags.forEach(t => {
    const name = t.theme || OTHER_THEME;
    counts.set(name, (counts.get(name) || 0) + 1);
  });
  return [...counts].sort(([a], [b]) => (a === OTHER_THEME) - (b === OTHER_THEME) || a.localeCompare(b));
}

function renderTagPanel() {
  const themes = themeCounts();
  if (tagTheme && !themes.some(([name]) => name === tagTheme)) tagTheme = "";
  const options = [["", "All themes"], ...themes.map(([name, n]) => [name, `${name} (${n})`])];

  const select = el("theme-filter");
  select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  select.value = tagTheme;
  select.classList.toggle("hidden", !themes.length);

  const list = el("theme-list");
  list.replaceChildren(...options.map(([value, label]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.dataset.key = `theme:${value}`;
    btn.setAttribute("aria-pressed", String(value === tagTheme));
    btn.addEventListener("click", () => {
      tagTheme = value;
      el("tag-search").value = "";
      renderTagPanel();
      list.querySelector('[aria-pressed="true"]').focus();
    });
    return btn;
  }));
  if (!themes.length) {
    list.insertAdjacentHTML("beforeend", "<small>Run Group tags with AI in Maintenance to sort tags into themes.</small>");
  }

  // A search looks through every theme, not just the selected one.
  const needle = el("tag-search").value.trim().toLowerCase();
  const shown = facetData.tags
    .filter(t => needle
      ? t.tag.toLowerCase().includes(needle)
      : !tagTheme || (t.theme || OTHER_THEME) === tagTheme)
    .sort((a, b) => (tagSort === "alpha" ? 0 : b.count - a.count) || a.tag.localeCompare(b.tag));

  const focused = document.activeElement?.dataset.key;
  fill("facet-tag", shown.map(t => {
    const btn = pill(`${t.tag} (${t.count})`, state.tags.includes(t.tag), () => toggleTag(t.tag));
    btn.dataset.key = `tag:${t.tag}`;
    return btn;
  }), "No tags.");
  if (focused?.startsWith("tag:")) {
    el("facet-tag").querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  el("tag-selected").textContent = `${state.tags.length} selected`;
  el("tag-clear").classList.toggle("hidden", !state.tags.length);
  document.querySelectorAll(".tags-sort").forEach(b => {
    b.classList.toggle("active", b.dataset.sort === tagSort);
    b.setAttribute("aria-pressed", String(b.dataset.sort === tagSort));
  });
}

function fill(id, buttons, emptyText) {
  const box = el(id);
  box.replaceChildren(...buttons);
  if (!buttons.length) box.innerHTML = `<small>${emptyText}</small>`;
}

function renderFacets() {
  const single = (key, value, label) =>
    pill(label, state[key] === value, () => go({ [key]: state[key] === value ? null : value }));

  fill("facet-style", facetData.styles.map(({ name, count }) =>
    pill(`${name} (${count})`, state.styles.includes(name), () => go({
      styles: state.styles.includes(name) ? state.styles.filter(s => s !== name) : [...state.styles, name],
    }))), "No styles yet. Run Update library to load them.");
  fill("facet-decade", facetData.decades.map(d => single("decade", String(d.name), `${d.name}s (${d.count})`)), "No years.");
  fill("facet-format", facetData.formats.map(f => single("format", f.name, `${f.name} (${f.count})`)), "No formats.");
  renderTagPanel();
  fill("facet-filter", Object.entries(FILTERS).map(([value, label]) => single("filter", value, label)), "");
}

function renderPills() {
  const active = [
    ...state.styles.map(s => [s, { styles: state.styles.filter(x => x !== s) }]),
    ...(state.decade ? [[`${state.decade}s`, { decade: null }]] : []),
    ...(state.format ? [[state.format, { format: null }]] : []),
    ...state.tags.map(tag => [`#${tag}`, { tags: state.tags.filter(t => t !== tag) }]),
    ...(state.filter ? [[FILTERS[state.filter] || state.filter, { filter: null }]] : []),
    ...(state.q ? [[`“${state.q}”`, { q: "" }]] : []),
  ];
  const buttons = active.map(([label, changes]) => pill(`${label} ×`, true, () => go(changes)));
  if (buttons.length > 1) {
    buttons.push(pill("Clear all", false, () =>
      go({ styles: [], decade: null, format: null, tags: [], filter: null, q: "" })));
  }
  el("pills").replaceChildren(...buttons);
}

el("search").addEventListener("input", debounce(e => {
  // Typing replaces the history entry so Back does not step through each letter.
  go({ q: e.target.value.trim() }, { replace: Boolean(state.q) });
}, 300));
el("tag-search").addEventListener("input", renderTagPanel);
el("theme-filter").addEventListener("change", e => {
  tagTheme = e.target.value;
  el("tag-search").value = "";
  renderTagPanel();
});
document.querySelectorAll(".tags-sort").forEach(btn => {
  btn.addEventListener("click", () => { tagSort = btn.dataset.sort; renderTagPanel(); });
});
el("tag-clear").addEventListener("click", () => go({ tags: [] }));
el("tag-done").addEventListener("click", e => {
  const panel = e.target.closest("details");
  panel.open = false;
  panel.querySelector("summary").focus();
});
document.addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  document.querySelectorAll("details.facet[open]").forEach(d => {
    d.open = false;
    d.querySelector("summary").focus();
  });
});
el("sort-select").addEventListener("change", e => go({ sort: e.target.value }));
document.querySelectorAll(".view-tabs button").forEach(btn => {
  btn.addEventListener("click", () => go({ view: btn.dataset.view, album: null, list: null }));
});
el("home-link").addEventListener("click", e => {
  e.preventDefault();
  go({ view: "albums", album: null, list: null, q: "", styles: [], tags: [], decade: null, format: null, filter: null });
});
document.addEventListener("click", e => {
  document.querySelectorAll("details.facet[open]").forEach(d => {
    // A clicked option is replaced on re-render, so detached targets count as inside.
    if (e.target.isConnected && !d.contains(e.target)) d.open = false;
  });
});
window.addEventListener("popstate", () => {
  state = readUrl();
  if (state.media !== media) { location.reload(); return; }
  el("track-modal").close();
  render();
});

// ── Modal ─────────────────────────────────────

let currentModalTrackId = null;

async function openModal(trackId) {
  currentModalTrackId = trackId;
  const t = await apiFetch(`/api/track/${trackId}`);
  el("modal-title").textContent = t.title;
  el("modal-meta").textContent =
    `${t.artists_sort || t.artists || ""} - ${t.album} (${t.year || "?"})`;

  const link = el("modal-discogs-link");
  link.href = `https://www.discogs.com/release/${t.album_id}`;
  link.classList.toggle("hidden", !t.album_id);

  el("modal-styles").textContent = (t.style_list || []).join(" · ");
  el("modal-tags").innerHTML = parseTags(t.theme_tags)
    .map(tag => `<span class="tag-pill">${escHtml(tag)}</span>`)
    .join("");

  el("modal-summary").textContent = t.summary || "(No summary yet)";
  const casualEl = el("modal-casual");
  casualEl.textContent = t.summary_casual ? `"${t.summary_casual}"` : "";
  casualEl.style.display = t.summary_casual ? "" : "none";
  el("modal-lyrics").textContent = t.lyrics || "(No lyrics yet)";

  const singlesEl = el("modal-singles");
  if (t.singles && t.singles.length) {
    singlesEl.innerHTML = t.singles.map(s => {
      const label = s.side === "A" ? "A-side" : s.side === "B" ? "B-side" : "single";
      let flipHtml = "";
      if (s.side === "A" && s.bsides) {
        const bsideTitles = (() => { try { return JSON.parse(s.bsides); } catch { return []; } })();
        const ids = s.bside_track_ids || [];
        flipHtml = bsideTitles.map((title, i) => {
          const tid = ids[i];
          return tid
            ? `<a href="#" class="flip-side-link" data-track-id="${tid}">B-side: ${escHtml(title)}</a>`
            : `<span class="flip-side-text">B-side: ${escHtml(title)}</span>`;
        }).join(" &middot; ");
      } else if (s.side === "B" && s.aside) {
        flipHtml = s.aside_track_id
          ? `<a href="#" class="flip-side-link" data-track-id="${s.aside_track_id}">A-side: ${escHtml(s.aside)}</a>`
          : `<span class="flip-side-text">A-side: ${escHtml(s.aside)}</span>`;
      }
      return `<p class="modal-single-entry"><strong>${label}:</strong> ${escHtml(s.single_title || "")} (${s.year || "?"})${flipHtml ? " &mdash; " + flipHtml : ""}</p>`;
    }).join("");
    singlesEl.style.display = "";
  } else {
    singlesEl.style.display = "none";
  }

  if (!el("track-modal").open) el("track-modal").showModal();
}

el("modal-close").addEventListener("click", () => el("track-modal").close());
el("modal-singles").addEventListener("click", e => {
  const link = e.target.closest(".flip-side-link");
  if (!link) return;
  e.preventDefault();
  openModal(parseInt(link.dataset.trackId, 10));
});
el("track-modal").addEventListener("click", e => {
  if (e.target === el("track-modal")) el("track-modal").close();
});
el("modal-btn-lyrics").addEventListener("click", () => {
  const id = currentModalTrackId;
  el("track-modal").close();
  startJob(`fetch_lyrics_${id}`, () => apiFetch(`/api/fetch-lyrics/${id}`, { method: "POST" }));
});
el("modal-btn-summarise-ollama").addEventListener("click", () => {
  const id = currentModalTrackId;
  el("track-modal").close();
  startJob(`summarise_${id}`, () => sendJson(`/api/summarise/${id}`, { model_type: "ollama" }));
});

// ── Lists ─────────────────────────────────────

let listSort = "added";
let listTracks = [];

function closePopover() {
  document.querySelectorAll(".list-popover.open-popover").forEach(p => p.remove());
}

async function toggleListPopover(anchor, trackId) {
  const wasOpen = anchor.querySelector(".open-popover");
  closePopover();
  if (wasOpen) return;
  const box = document.createElement("div");
  box.className = "list-popover open-popover";
  box.innerHTML = '<div class="list-popover-empty">Loading…</div>';
  box.addEventListener("click", e => e.stopPropagation());
  anchor.appendChild(box);
  try {
    const [lists, memberOf] = await Promise.all([
      apiFetch("/api/lists"),
      apiFetch(`/api/track/${trackId}/lists`),
    ]);
    box.innerHTML = lists.length ? "" : '<div class="list-popover-empty">No lists yet — create one in the Lists tab.</div>';
    lists.forEach(list => {
      const item = document.createElement("label");
      item.className = "list-popover-item";
      item.innerHTML = `<input type="checkbox" ${memberOf.includes(list.id) ? "checked" : ""}> ${escHtml(list.name)}`;
      const cb = item.querySelector("input");
      cb.addEventListener("change", async () => {
        try {
          await apiFetch(`/api/lists/${list.id}/tracks/${trackId}`, { method: cb.checked ? "POST" : "DELETE" });
        } catch (_) { cb.checked = !cb.checked; }
      });
      box.appendChild(item);
    });
  } catch (err) {
    box.innerHTML = `<div class="list-popover-empty">Error: ${escHtml(err.message)}</div>`;
  }
}

el("modal-btn-add-to-list").addEventListener("click", e => {
  e.stopPropagation();
  toggleListPopover(e.target.parentElement, currentModalTrackId);
});
el("track-modal").addEventListener("close", closePopover);
document.addEventListener("click", closePopover);

async function renderLists(seq) {
  const lists = await apiFetch("/api/lists");
  if (seq !== renderSeq) return;
  const ul = el("lists-index");
  ul.innerHTML = lists.length ? "" : "<li>No lists yet.</li>";
  lists.forEach(list => {
    const li = document.createElement("li");
    li.className = "list-sidebar-item";
    li.innerHTML = `<button type="button" class="linklike list-sidebar-name">${escHtml(list.name)}</button>
      <span class="list-sidebar-count">${list.track_count}</span>`;
    li.addEventListener("click", () => go({ view: "list", list: list.id }));
    ul.appendChild(li);
  });
}

async function renderList(seq) {
  const [lists, tracks] = await Promise.all([
    apiFetch("/api/lists"),
    apiFetch(`/api/lists/${state.list}/tracks`),
  ]);
  if (seq !== renderSeq) return;
  const list = lists.find(l => l.id === state.list);
  if (!list) { go({ view: "lists", list: null }, { replace: true }); return; }
  el("list-detail-title").textContent = list.name;
  listTracks = tracks;
  renderListTracks();
}

function renderListTracks() {
  const box = el("list-detail-tracks");
  const key = { title: "title", album: "album_title" }[listSort];
  const tracks = key ? [...listTracks].sort((a, b) => a[key].localeCompare(b[key])) : listTracks;
  box.innerHTML = tracks.length ? "" : '<div class="list-empty-state">No songs yet.<br>Add songs using the <strong>+ List</strong> button on any track.</div>';
  tracks.forEach(t => {
    const row = document.createElement("div");
    row.className = "list-track-row";
    const artist = t.artists || t.artists_sort || "";
    row.innerHTML = `
      <div class="list-track-info">
        <button type="button" class="linklike list-track-title">${escHtml(t.title)}</button>
        <div class="list-track-meta">${artist ? escHtml(artist) + " &mdash; " : ""}${escHtml(t.album_title)} (${t.year || "?"})${t.track_position ? " &middot; " + escHtml(t.track_position) : ""}</div>
      </div>
      <button class="list-track-remove" title="Remove from list" aria-label="Remove from list">&times;</button>`;
    row.querySelector(".list-track-title").addEventListener("click", () => openModal(t.track_id));
    row.querySelector(".list-track-remove").addEventListener("click", async () => {
      await apiFetch(`/api/lists/${state.list}/tracks/${t.track_id}`, { method: "DELETE" });
      listTracks = listTracks.filter(x => x.track_id !== t.track_id);
      renderListTracks();
    });
    box.appendChild(row);
  });
}

el("new-list-form").addEventListener("submit", async e => {
  e.preventDefault();
  const name = el("new-list-name").value.trim();
  if (!name) return;
  try {
    await sendJson("/api/lists", { name });
    el("new-list-name").value = "";
    render();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
});
el("btn-list-back").addEventListener("click", () => go({ view: "lists", list: null }));
el("btn-list-rename").addEventListener("click", async () => {
  const name = (prompt("Rename list", el("list-detail-title").textContent) || "").trim();
  if (!name) return;
  await sendJson(`/api/lists/${state.list}`, { name }, "PATCH");
  render();
});
el("btn-list-delete").addEventListener("click", async () => {
  if (!confirm(`Delete list "${el("list-detail-title").textContent}"? This cannot be undone.`)) return;
  await apiFetch(`/api/lists/${state.list}`, { method: "DELETE" });
  go({ view: "lists", list: null }, { replace: true });
});
document.querySelectorAll(".list-sort-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    listSort = btn.dataset.listSort;
    document.querySelectorAll(".list-sort-btn").forEach(b => b.classList.toggle("active", b === btn));
    renderListTracks();
  });
});

// ── Jobs ──────────────────────────────────────

function startJob(jobId, fetchFn) {
  fetchFn().then(() => {
    currentJobId = jobId;
    showJobBanner("Running…");
    pollJob(jobId);
  }).catch(err => alert(`Error: ${err.message}`));
}

function refreshLibrary() {
  loadStats();
  loadFacets();
  render();
}

el("btn-update").addEventListener("click", () => {
  startJob("update", () => apiFetch("/api/update", { method: "POST" }));
});

// ── Job polling ───────────────────────────────

function showJobBanner(msg, state = "running") {
  const banner = el("job-banner");
  banner.classList.remove("hidden", "job-done", "job-error", "job-stopped");
  if (state === "done")    banner.classList.add("job-done");
  if (state === "error")   banner.classList.add("job-error");
  if (state === "stopped") banner.classList.add("job-stopped");
  el("job-message").textContent = msg;

  const running = state === "running";
  el("job-stop").classList.toggle("hidden", !running);
  el("job-dismiss").classList.toggle("hidden", running);
}

function hideJobBanner() {
  el("job-banner").classList.add("hidden");
  el("job-banner").classList.remove("job-done", "job-error", "job-stopped");
  clearInterval(jobPollTimer);
}

function updateJobOutput(text) {
  const out = el("job-output");
  out.textContent = text || "";
  out.scrollTop = out.scrollHeight;

  // Show the stage and count when the job reports them, else its latest line.
  const lines = (text || "").split("\n").map(l => l.trim()).filter(Boolean);
  let stage = "", count = "";
  lines.forEach(l => {
    const s = l.match(/^== (.*) ==$/);
    if (s) { stage = s[1]; count = ""; }
    const c = l.match(/^\[(\d+)\/(\d+)\]/);
    if (c) count = `${c[1]} of ${c[2]}`;
  });
  el("job-current-step").textContent =
    [stage, count].filter(Boolean).join(" — ") || lines[lines.length - 1] || "";
}

function pollJob(jobId) {
  clearInterval(jobPollTimer);
  jobPollTimer = setInterval(async () => {
    try {
      const job = await apiFetch(`/api/job/${jobId}`);
      if (job.status === "running") {
        showJobBanner("Running…");
        updateJobOutput(job.output);
        loadStats();
      } else if (job.status === "done") {
        clearInterval(jobPollTimer);
        showJobBanner("Complete ✓", "done");
        updateJobOutput(job.output);
        refreshLibrary();
      } else if (job.status === "stopped") {
        clearInterval(jobPollTimer);
        showJobBanner("Stopped", "stopped");
        updateJobOutput(job.output || "(stopped)");
      } else if (job.status === "error") {
        clearInterval(jobPollTimer);
        showJobBanner("Job failed", "error");
        updateJobOutput(job.output || "(no output)");
      } else if (job.status === "not_started") {
        hideJobBanner();   // the server restarted and forgot the job
      }
    } catch (_) {}
  }, 2000);
}

el("job-stop").addEventListener("click", () => {
  if (currentJobId) {
    apiFetch(`/api/stop/${currentJobId}`, { method: "POST" }).catch(() => {});
  }
});

el("job-dismiss").addEventListener("click", () => hideJobBanner());

// ── Maintenance ───────────────────────────────

el("btn-debug").addEventListener("click", () => go({ view: state.view === "maintenance" ? "albums" : "maintenance" }));
el("btn-debug-back").addEventListener("click", () => go({ view: "albums" }));

async function loadRemoved() {
  const box = el("removed-list");
  try {
    const albums = await apiFetch("/api/removed");
    box.innerHTML = albums.length ? "" : "<p class='muted'>Nothing to review.</p>";
    albums.forEach(a => {
      const row = document.createElement("div");
      row.className = "tag-merge-row";
      const name = `${a.artists_sort || ""} - ${a.title} (${a.year || "?"})`;
      row.innerHTML = `<span>${escHtml(name)}</span><button class="outline secondary">Delete from app</button>`;
      row.querySelector("button").addEventListener("click", async () => {
        if (!confirm(`Delete "${name}", its lyrics, summaries and list entries? This cannot be undone.`)) return;
        await apiFetch(`/api/removed/${a.discogs_id}`, { method: "DELETE" });
        loadRemoved();
        loadStats();
      });
      box.appendChild(row);
    });
  } catch (err) {
    box.innerHTML = `<p class="muted">Failed to load: ${escHtml(err.message)}</p>`;
  }
}

const LLM_STATUS = {
  online:         { text: "Online",        cls: "stat-ok" },
  offline:        { text: "Offline",       cls: "stat-bad" },
  model_missing:  { text: "Model missing", cls: "stat-warn" },
  not_configured: { text: "Not set up",    cls: "stat-info" },
};

async function loadLlmStatus() {
  const grid = el("llm-status-grid");
  const btn = el("btn-check-llm");
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  grid.innerHTML = "<p class='muted'>Checking…</p>";
  try {
    const { services } = await apiFetch("/api/debug/llm-status");
    grid.innerHTML = services.map(s => `
      <div class="debug-stat-card ${LLM_STATUS[s.status].cls}">
        <div class="stat-value">${LLM_STATUS[s.status].text}</div>
        <div class="stat-label">${escHtml(s.name)}</div>
        <small class="muted llm-detail">${escHtml(s.model)}<br>${escHtml(s.detail)}</small>
      </div>
    `).join("");
  } catch (err) {
    grid.innerHTML = `<p class="muted">Failed to check services: ${escHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
  }
}

el("btn-check-llm").addEventListener("click", loadLlmStatus);

// Each row: label, stat, and the status class for one collection's counts.
const HEALTH_ROWS = [
  ["Total albums",    "total_albums",    () => "stat-info"],
  ["Total tracks",    "total_tracks",    () => "stat-info"],
  ["With lyrics",     "with_lyrics",     h => h.with_lyrics === h.total_tracks ? "stat-ok" : "stat-warn"],
  ["No lyrics",       "no_lyrics",       h => h.no_lyrics === 0 ? "stat-ok" : "stat-warn"],
  ["Pending lyrics",  "pending_lyrics",  h => h.pending_lyrics === 0 ? "stat-ok" : "stat-warn"],
  ["With summary",    "with_summary",    h => h.with_summary === h.with_lyrics ? "stat-ok" : "stat-warn"],
  ["With tags",       "with_tags",       h => h.with_tags === h.with_summary ? "stat-ok" : "stat-warn"],
  ["Pending summary", "pending_summary", h => h.pending_summary === 0 ? "stat-ok" : "stat-warn"],
  ["Stuck (no data)", "stuck_summary",   h => h.stuck_summary === 0 ? "stat-ok" : "stat-bad"],
];
const HEALTH_COLUMNS = [["vinyl", "Vinyl"], ["cd", "CD"], ["all", "All"]];

async function loadDebugHealth() {
  const box = el("debug-health");
  try {
    const health = await apiFetch("/api/debug/health");
    const head = HEALTH_COLUMNS.map(([, name]) => `<th scope="col">${name}</th>`).join("");
    const rows = HEALTH_ROWS.map(([label, key, cls]) => `
      <tr>
        <th scope="row">${label}</th>
        ${HEALTH_COLUMNS.map(([media]) =>
          `<td class="${cls(health[media])}">${health[media][key]}</td>`).join("")}
      </tr>`).join("");
    box.innerHTML = `
      <table class="health-table">
        <thead><tr><td></td>${head}</tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  } catch (err) {
    box.innerHTML = `<p class="muted">Failed to load health data: ${escHtml(err.message)}</p>`;
  }
}

el("btn-reset-stuck").addEventListener("click", async () => {
  const result = el("reset-stuck-result");
  result.textContent = "Resetting…";
  try {
    const r = await apiFetch("/api/debug/reset-stuck", { method: "POST" });
    result.textContent = `Reset ${r.reset} track(s). Re-run Summarise to process them.`;
    loadDebugHealth();
  } catch (err) {
    result.textContent = `Error: ${err.message}`;
  }
});

el("dbg-btn-summarise-ollama").addEventListener("click", () => {
  startJob("summarise", () => apiFetch("/api/summarise", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_type: "ollama", batch: 20 }),
  }));
});

el("dbg-btn-backfill-casual").addEventListener("click", () => {
  startJob("summarise_backfill_casual", () => apiFetch("/api/summarise", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_type: "ollama", batch: 20, mode: "backfill_casual" }),
  }));
});


el("dbg-btn-lyrics-new").addEventListener("click", () => {
  startJob("fetch_lyrics", () => apiFetch("/api/fetch-lyrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batch: 50 }),
  }));
});

el("dbg-btn-lyrics-failed").addEventListener("click", () => {
  startJob("fetch_lyrics", () => apiFetch("/api/fetch-lyrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batch: 50, retry_failed: true }),
  }));
});

el("dbg-btn-lyrics-all").addEventListener("click", () => {
  if (!confirm("Re-fetch every track? Lyrics that are no longer found will be cleared.")) return;
  startJob("fetch_lyrics", () => apiFetch("/api/fetch-lyrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batch: 50, retry_all: true }),
  }));
});

el("dbg-btn-sync").addEventListener("click", () => {
  startJob("sync", () => apiFetch("/api/sync", { method: "POST" }));
});

el("dbg-btn-enrich").addEventListener("click", () => {
  startJob("enrich", () => apiFetch("/api/enrich", { method: "POST" }));
});

el("dbg-btn-fetch-singles").addEventListener("click", () => {
  startJob("fetch_singles", () => apiFetch("/api/fetch-singles", { method: "POST" }));
});

el("dbg-btn-reset-singles").addEventListener("click", () => {
  startJob("fetch_singles", () => apiFetch("/api/fetch-singles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reset: true }),
  }));
});

el("dbg-btn-reset-all-singles").addEventListener("click", () => {
  if (!confirm("Delete all singles data and start again?")) return;
  startJob("fetch_singles", () => apiFetch("/api/fetch-singles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reset_all: true }),
  }));
});

// ── Tag merge ─────────────────────────────────

el("btn-suggest-merges").addEventListener("click", async () => {
  const btn = el("btn-suggest-merges");
  const resultsEl = el("tag-merge-results");
  const model = el("tag-merge-model").value;

  btn.setAttribute("aria-busy", "true");
  btn.disabled = true;
  resultsEl.innerHTML = "<p class='muted'>Asking AI to analyse tags…</p>";

  try {
    const data = await apiFetch("/api/tags/suggest-merges", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_type: model }),
    });

    if (data.error) {
      resultsEl.innerHTML = `<p style="color:var(--pico-color-red-500,#ef4444)">${escHtml(data.error)}</p>`;
      return;
    }

    const suggestions = data.suggestions || [];
    if (!suggestions.length) {
      resultsEl.innerHTML = "<p class='muted'>No near-duplicate tags found.</p>";
      return;
    }

    resultsEl.innerHTML = "";
    const list = document.createElement("div");
    list.className = "tag-merge-list";

    suggestions.forEach(s => {
      const row = document.createElement("div");
      row.className = "tag-merge-row";
      row.innerHTML = `
        <div class="tag-merge-info">
          <span class="tag-pill">${escHtml(s.remove)}</span>
          <span class="tag-merge-arrow">→</span>
          <span class="tag-pill">${escHtml(s.keep)}</span>
          <span class="tag-merge-reason">${escHtml(s.reason)}</span>
        </div>
        <div class="tag-merge-actions">
          <button class="outline btn-do-merge">Merge</button>
          <button class="outline secondary btn-skip-merge">Skip</button>
        </div>
      `;

      row.querySelector(".btn-do-merge").addEventListener("click", async () => {
        const mergeBtn = row.querySelector(".btn-do-merge");
        mergeBtn.setAttribute("aria-busy", "true");
        mergeBtn.disabled = true;
        try {
          const result = await apiFetch("/api/tags/merge", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ keep: s.keep, remove: s.remove }),
          });
          row.innerHTML = `<span class="muted">✓ Merged "${escHtml(s.remove)}" → "${escHtml(s.keep)}" (${result.merged_count} track(s) updated)</span>`;
          loadFacets();
        } catch (err) {
          mergeBtn.removeAttribute("aria-busy");
          mergeBtn.disabled = false;
          row.querySelector(".tag-merge-reason").textContent = `Error: ${err.message}`;
        }
      });

      row.querySelector(".btn-skip-merge").addEventListener("click", () => {
        row.remove();
        if (!list.querySelector(".tag-merge-row")) {
          resultsEl.innerHTML = "<p class='muted'>All suggestions reviewed.</p>";
        }
      });

      list.appendChild(row);
    });

    resultsEl.appendChild(list);
  } catch (err) {
    resultsEl.innerHTML = `<p style="color:var(--pico-color-red-500,#ef4444)">Error: ${escHtml(err.message)}</p>`;
  } finally {
    btn.removeAttribute("aria-busy");
    btn.disabled = false;
  }
});

// ── Group tags ────────────────────────────────

el("btn-group-tags").addEventListener("click", async () => {
  const btn = el("btn-group-tags");
  const resultsEl = el("tag-group-results");
  const model = el("tag-group-model").value;

  btn.setAttribute("aria-busy", "true");
  btn.disabled = true;
  resultsEl.innerHTML = "<p class='muted'>Asking AI to group tags…</p>";

  try {
    const data = await apiFetch("/api/group-tags", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_type: model }),
    });

    if (data.error) {
      resultsEl.innerHTML = `<p style="color:var(--pico-color-red-500,#ef4444)">${escHtml(data.error)}</p>`;
      return;
    }

    const jobId = data.job_id;
    resultsEl.innerHTML = "<p class='muted'>Job started — polling for output…</p>";

    const poll = setInterval(async () => {
      try {
        const job = await apiFetch(`/api/job/${jobId}`);
        const lines = escHtml(job.output || "").replace(/\n/g, "<br>");
        resultsEl.innerHTML = `<pre style="font-size:0.8rem;white-space:pre-wrap">${lines}</pre>`;
        if (job.status === "done" || job.status === "error" || job.status === "stopped") {
          clearInterval(poll);
          btn.removeAttribute("aria-busy");
          btn.disabled = false;
          loadFacets();
        }
      } catch (_) {}
    }, 2000);
  } catch (err) {
    resultsEl.innerHTML = `<p style="color:var(--pico-color-red-500,#ef4444)">Error: ${escHtml(err.message)}</p>`;
    btn.removeAttribute("aria-busy");
    btn.disabled = false;
  }
});

// ── Vinyl / CD switch ─────────────────────────

document.querySelectorAll(".media-switch button").forEach(btn => {
  btn.setAttribute("aria-pressed", String(btn.dataset.media === media));
  btn.addEventListener("click", () => {
    if (btn.dataset.media === media) return;
    localStorage.setItem("media", btn.dataset.media);
    location.href = `/?media=${btn.dataset.media}`;   // filters belong to one collection
  });
});

// ── Init ──────────────────────────────────────

(async () => {
  history.replaceState(null, "", toUrl(state));
  loadStats();
  loadFacets();
  render();

  // Follow a job that is already running (after a reload, or the daily update).
  const { job_id: running } = await apiFetch("/api/jobs/active");
  if (running) {
    currentJobId = running;
    showJobBanner("Running…");
    pollJob(running);
  }
})();
