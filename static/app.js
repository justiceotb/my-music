/* app.js - Music collection UI */

const state = {
  q: "",
  albumId: null,
  tag: null,
  filter: null,
  page: 1,
  trackSort: "artist",
  albumSort: "artist",
  themeFilter: null,
  styles: new Set(),
};

// Which collection is on screen. Vinyl and CD are never shown together.
const media = localStorage.getItem("media") === "cd" ? "cd" : "vinyl";

let jobPollTimer = null;
let currentJobId = null;

// ── Utility ──────────────────────────────────

function el(id) { return document.getElementById(id); }

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

async function apiFetch(url, opts = {}) {
  const target = new URL(url, location.origin);
  target.searchParams.set("media", media);
  const res = await fetch(target, opts);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

// ── Stats ─────────────────────────────────────

async function loadStats() {
  try {
    const s = await apiFetch("/api/stats");
    el("stats-display").textContent =
      `${s.albums} albums · ${s.tracks} tracks · ${s.lyrics_found} lyrics · ${s.summarised} summarised`;
  } catch (_) {}
}

// ── Albums sidebar ────────────────────────────

async function loadStyles() {
  const container = el("styles");
  try {
    const styles = await apiFetch("/api/styles");
    container.innerHTML = styles.length ? "" : "<p><small>No styles yet. Run Sync Discogs to load them.</small></p>";
    styles.forEach(({ name, count }) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tag-pill";
      btn.textContent = `${name} (${count})`;
      btn.setAttribute("aria-pressed", String(state.styles.has(name)));
      btn.classList.toggle("active", state.styles.has(name));
      btn.addEventListener("click", () => {
        if (!state.styles.delete(name)) state.styles.add(name);
        btn.classList.toggle("active", state.styles.has(name));
        btn.setAttribute("aria-pressed", String(state.styles.has(name)));
        state.page = 1;
        state.albumId = null;
        updateResetBtn();
        loadAlbums();
        loadTracks();
      });
      container.appendChild(btn);
    });
  } catch (_) {}
}

function styleQuery() {
  return [...state.styles].map(s => `&style=${encodeURIComponent(s)}`).join("");
}

async function loadAlbums() {
  const albums = await apiFetch(`/api/albums?sort=${state.albumSort}${styleQuery()}`);
  el("album-count").textContent = `(${albums.length})`;
  const ul = el("albums");
  ul.innerHTML = '<li data-id="" class="active">All albums</li>';
  albums.forEach(a => {
    const li = document.createElement("li");
    li.dataset.id = a.discogs_id;
    const artist = a.artists_sort ? `${a.artists_sort} - ` : "";
    li.textContent = `${artist}${a.title} (${a.year || "?"})`;
    ul.appendChild(li);
  });
  ul.onclick = e => {
    const li = e.target.closest("li");
    if (!li) return;
    ul.querySelectorAll("li").forEach(x => x.classList.remove("active"));
    li.classList.add("active");
    state.albumId = li.dataset.id ? Number(li.dataset.id) : null;
    state.page = 1;
    updateResetBtn();
    loadTracks();
  };
}

// ── Tag cloud ─────────────────────────────────

let allTags = [];
let tagsSort = "count-desc";

function renderTags() {
  const container = el("tags");
  container.innerHTML = "";

  const sorted = [...allTags].sort((a, b) => {
    if (tagsSort === "count-asc")  return a.count - b.count;
    if (tagsSort === "alpha")      return a.tag.localeCompare(b.tag);
    return b.count - a.count; // count-desc default
  });

  sorted.forEach(({ tag, count }) => {
    const span = document.createElement("span");
    span.className = "tag-pill";
    if (state.tag === tag) span.classList.add("active");
    span.textContent = `${tag} (${count})`;
    span.addEventListener("click", () => {
      if (state.tag === tag) {
        state.tag = null;
        span.classList.remove("active");
      } else {
        container.querySelectorAll(".tag-pill").forEach(x => x.classList.remove("active"));
        state.tag = tag;
        span.classList.add("active");
      }
      state.page = 1;
      updateResetBtn();
      loadTracks();
    });
    container.appendChild(span);
  });
}

async function loadTags() {
  try {
    allTags = await apiFetch("/api/tags");
    const total = el("tags-total");
    if (total) total.textContent = `${allTags.length} unique tags`;

    document.querySelectorAll(".tags-sort").forEach(btn => {
      btn.addEventListener("click", () => {
        tagsSort = btn.dataset.sort;
        document.querySelectorAll(".tags-sort").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        renderTags();
      });
    });

    renderTags();
  } catch (_) {}
}

async function loadThemes() {
  try {
    const themes = await apiFetch("/api/themes");
    if (!themes.length) return;

    const sel = el("theme-filter");
    themes.forEach(({ theme, tag_count }) => {
      const opt = document.createElement("option");
      opt.value = theme;
      opt.textContent = `${theme} (${tag_count})`;
      sel.appendChild(opt);
    });
    el("theme-filter-row").classList.remove("hidden");

    sel.addEventListener("change", async () => {
      state.themeFilter = sel.value || null;
      const url = state.themeFilter
        ? `/api/tags?theme=${encodeURIComponent(state.themeFilter)}`
        : "/api/tags";
      try {
        allTags = await apiFetch(url);
        const total = el("tags-total");
        if (total) total.textContent = `${allTags.length} unique tags`;
        renderTags();
      } catch (_) {}
    });
  } catch (_) {}
}

// ── Tracks ────────────────────────────────────

async function loadTracks() {
  const params = new URLSearchParams({ page: state.page, sort: state.trackSort });
  if (state.q)       params.set("q", state.q);
  if (state.albumId) params.set("album_id", state.albumId);
  if (state.tag)     params.set("tag", state.tag);
  if (state.filter)  params.set("filter", state.filter);
  state.styles.forEach(s => params.append("style", s));

  const data = await apiFetch(`/api/tracks?${params}`);
  renderTracks(data);
}

function renderTracks({ tracks, total, page, per_page }) {
  const pages = Math.ceil(total / per_page);
  el("result-info").textContent = pages > 1
    ? `${total} tracks found — page ${page} of ${pages}`
    : `${total} tracks found`;

  const container = el("tracks");
  container.innerHTML = "";

  if (!tracks.length) {
    const filtered = state.q || state.albumId || state.tag || state.filter || state.styles.size;
    const label = media === "cd" ? "CDs" : "vinyl";
    container.innerHTML = filtered
      ? "<p>No tracks found.</p>"
      : `<p>No ${label} yet. Add releases to your Discogs collection, then choose Actions → Sync Discogs.</p>`;
    el("pagination").innerHTML = "";
    return;
  }

  tracks.forEach(t => {
    const card = document.createElement("article");
    card.className = "track-card";
    card.dataset.id = t.id;

    const tagsHtml = t.theme_tags
      ? JSON.parse(t.theme_tags).map(tag =>
          `<span class="tag-pill" data-tag="${tag}">${tag}</span>`
        ).join("")
      : "";

    const lyricsBadge = t.lyrics_source && !["not_found", "error"].includes(t.lyrics_source)
      ? '<span class="badge badge-found">lyrics</span>'
      : (t.lyrics_source === "not_found" || t.lyrics_source === "error")
        ? '<span class="badge badge-missing">no lyrics</span>'
        : "";

    const aiBadge = t.ai_processed_at
      ? '<span class="badge badge-ai">summarised</span>'
      : "";

    const tagsBadge = t.theme_tags && JSON.parse(t.theme_tags).length
      ? '<span class="badge badge-tags">tags</span>'
      : "";

    const isOwnedSingle = t.album_format && t.album_format.includes("Single");
    let ownedSingleBadge = "";
    if (isOwnedSingle && t.position) {
      if (t.position.toUpperCase().startsWith("A"))
        ownedSingleBadge = '<span class="badge badge-aside">A-side</span>';
      else if (t.position.toUpperCase().startsWith("B"))
        ownedSingleBadge = '<span class="badge badge-bside">B-side</span>';
    }

    let releasedAsSingleBadge = "";
    if (t.singles_count) {
      const sides = (t.singles_sides || "").split("|||").filter(Boolean);
      const hasA = sides.includes("A");
      const hasB = sides.includes("B");
      if (hasA) releasedAsSingleBadge += '<span class="badge badge-aside">A-side single</span>';
      if (hasB) releasedAsSingleBadge += '<span class="badge badge-bside">B-side single</span>';
      if (!hasA && !hasB) releasedAsSingleBadge = '<span class="badge badge-released-single">released as single</span>';
    }

    const inListBadge = t.in_list ? '<span class="badge badge-list">in list</span>' : "";

    let bsidesHtml = "";
    if (t.singles_bsides) {
      const allBsides = [...new Set(t.singles_bsides.split("|||")
        .flatMap(s => { try { return JSON.parse(s); } catch { return []; } })
        .filter(Boolean))];
      if (allBsides.length)
        bsidesHtml = `<p class="track-bsides">B-sides: ${allBsides.map(escHtml).join(", ")}</p>`;
    }

    const trackArtist = t.artists || t.artists_sort || "";
    card.innerHTML = `
      <h4>${escHtml(t.title)}</h4>
      <div class="track-meta">
        ${trackArtist ? escHtml(trackArtist) + ' &mdash; ' : ''}${escHtml(t.album)} (${t.year || "?"})
        ${t.position ? `&middot; ${escHtml(t.position)}` : ""}
      </div>
      <div class="track-chips">${lyricsBadge}${aiBadge}${tagsBadge}${ownedSingleBadge}${releasedAsSingleBadge}${inListBadge}</div>
      ${t.summary ? `<p class="track-summary">${escHtml(t.summary.slice(0, 200))}…</p>` : ""}
      ${bsidesHtml}
      <div class="track-tags">${tagsHtml}</div>
    `;

    // "+ List" button per card
    const listBtnWrap = document.createElement("div");
    listBtnWrap.className = "track-card-list-popover-wrap";
    listBtnWrap.style.cssText = "position:relative;display:inline-block;margin-top:0.3rem";
    const listBtn = document.createElement("button");
    listBtn.className = "track-card-list-btn";
    listBtn.textContent = "+ List";
    listBtnWrap.appendChild(listBtn);
    card.appendChild(listBtnWrap);
    attachCardListPopover(listBtn, t.id);

    // Tag pill clicks within card
    card.querySelectorAll(".tag-pill[data-tag]").forEach(pill => {
      pill.addEventListener("click", e => {
        e.stopPropagation();
        state.tag = pill.dataset.tag;
        state.page = 1;
        document.querySelectorAll("#tags .tag-pill").forEach(x => {
          x.classList.toggle("active", x.textContent.startsWith(state.tag));
        });
        updateResetBtn();
        loadTracks();
      });
    });

    card.addEventListener("click", () => openModal(t.id));
    container.appendChild(card);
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
    btn.addEventListener("click", () => { state.page = p; loadTracks(); });
    return btn;
  };

  pag.appendChild(mkBtn("« First", 1, page === 1));
  if (pages > 10 && page > 10) pag.appendChild(mkBtn("−10", page - 10));
  pag.appendChild(mkBtn("‹ Prev", page - 1, page === 1));

  const start = Math.max(1, page - 2);
  const end   = Math.min(pages, page + 2);
  for (let p = start; p <= end; p++) {
    const btn = mkBtn(p, p, p === page);
    if (p === page) btn.classList.add("active");
    pag.appendChild(btn);
  }

  pag.appendChild(mkBtn("Next ›", page + 1, page === pages));
  if (pages > 10 && page <= pages - 10) pag.appendChild(mkBtn("+10", page + 10));
  pag.appendChild(mkBtn("Last »", pages, page === pages));
}

// ── Modal ─────────────────────────────────────

let currentModalTrackId = null;

async function openModal(trackId) {
  currentModalTrackId = trackId;
  const t = await apiFetch(`/api/track/${trackId}`);
  el("modal-title").textContent = t.title;
  el("modal-meta").textContent =
    `${t.artists_sort || t.artists || ""} - ${t.album} (${t.year || "?"})`;

  const link = el("modal-discogs-link");
  if (t.album_id) {
    link.href = `https://www.discogs.com/release/${t.album_id}`;
    link.classList.remove("hidden");
  } else {
    link.classList.add("hidden");
  }

  el("modal-styles").textContent = (t.style_list || []).join(" · ");

  const tagsArr = t.theme_tags ? JSON.parse(t.theme_tags) : [];
  el("modal-tags").innerHTML = tagsArr
    .map(tag => `<span class="tag-pill">${escHtml(tag)}</span>`)
    .join("");

  el("modal-summary").textContent = t.summary || "(No summary yet)";
  const casualEl = el("modal-casual");
  if (t.summary_casual) {
    casualEl.textContent = `"${t.summary_casual}"`;
    casualEl.style.display = "";
  } else {
    casualEl.style.display = "none";
  }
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

  el("track-modal").showModal();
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
  if (!currentModalTrackId) return;
  el("track-modal").close();
  const jobId = `fetch_lyrics_${currentModalTrackId}`;
  startJob(jobId, () => apiFetch(`/api/fetch-lyrics/${currentModalTrackId}`, { method: "POST" }));
});

el("modal-btn-summarise-ollama").addEventListener("click", () => {
  if (!currentModalTrackId) return;
  el("track-modal").close();
  const jobId = `summarise_${currentModalTrackId}`;
  startJob(jobId, () => apiFetch(`/api/summarise/${currentModalTrackId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_type: "ollama" }),
  }));
});


// ── Search ────────────────────────────────────

el("search").addEventListener("input", debounce(e => {
  state.q = e.target.value.trim();
  state.page = 1;
  loadTracks();
}, 300));

// ── Sidebar tabs ──────────────────────────────

document.querySelectorAll(".sidebar-tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".sidebar-tab-btn").forEach(b => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".sidebar-tab-panel").forEach(p => p.classList.toggle("hidden", p.dataset.panel !== tab));
  });
});

// ── Filter chips ─────────────────────────────

function updateResetBtn() {
  const active = state.filter || state.tag || state.albumId || state.styles.size;
  el("btn-reset-filters").classList.toggle("hidden", !active);
}

document.querySelectorAll(".filter-chip").forEach(chip => {
  chip.addEventListener("click", () => {
    const val = chip.dataset.filter;
    if (state.filter === val) {
      state.filter = null;
      chip.classList.remove("active");
    } else {
      document.querySelectorAll(".filter-chip").forEach(c => c.classList.remove("active"));
      state.filter = val;
      chip.classList.add("active");
    }
    state.page = 1;
    updateResetBtn();
    loadTracks();
  });
});

el("btn-reset-filters").addEventListener("click", () => {
  state.filter = null;
  state.tag = null;
  state.albumId = null;
  state.styles.clear();
  state.page = 1;
  loadStyles();
  loadAlbums();
  document.querySelectorAll(".filter-chip").forEach(c => c.classList.remove("active"));
  document.querySelectorAll("#tags .tag-pill").forEach(x => x.classList.remove("active"));
  document.querySelectorAll("#albums li").forEach(li => li.classList.toggle("active", li.dataset.id === ""));
  updateResetBtn();
  loadTracks();
});

// ── Sort ──────────────────────────────────────

el("sort-select").addEventListener("change", e => {
  state.trackSort = e.target.value;
  state.page = 1;
  loadTracks();
});

el("album-sort-select").addEventListener("change", e => {
  state.albumSort = e.target.value;
  loadAlbums();
});

// ── Actions ───────────────────────────────────

function startJob(jobId, fetchFn) {
  fetchFn().then(() => {
    currentJobId = jobId;
    showJobBanner("Running…");
    pollJob(jobId);
  }).catch(err => alert(`Error: ${err.message}`));
}

el("btn-update").addEventListener("click", () => {
  startJob("update", () => apiFetch("/api/update", { method: "POST" }));
});

el("btn-sync").addEventListener("click", e => {
  e.preventDefault();
  startJob("sync", () => apiFetch("/api/sync", { method: "POST" }));
});

el("btn-enrich").addEventListener("click", e => {
  e.preventDefault();
  startJob("enrich", () => apiFetch("/api/enrich", { method: "POST" }));
});

el("btn-lyrics-new").addEventListener("click", e => {
  e.preventDefault();
  startJob("fetch_lyrics", () => apiFetch("/api/fetch-lyrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batch: 50 }),
  }));
});

el("btn-lyrics-failed").addEventListener("click", e => {
  e.preventDefault();
  startJob("fetch_lyrics", () => apiFetch("/api/fetch-lyrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batch: 50, retry_failed: true }),
  }));
});

el("btn-lyrics-all").addEventListener("click", e => {
  e.preventDefault();
  startJob("fetch_lyrics", () => apiFetch("/api/fetch-lyrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batch: 50, retry_all: true }),
  }));
});

el("btn-summarise-ollama").addEventListener("click", e => {
  e.preventDefault();
  startJob("summarise", () => apiFetch("/api/summarise", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_type: "ollama", batch: 20 }),
  }));
});

el("btn-backfill-casual").addEventListener("click", e => {
  e.preventDefault();
  startJob("summarise_backfill_casual", () => apiFetch("/api/summarise", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model_type: "ollama", batch: 20, mode: "backfill_casual" }),
  }));
});

el("btn-fetch-singles").addEventListener("click", e => {
  e.preventDefault();
  startJob("fetch_singles", () => apiFetch("/api/fetch-singles", { method: "POST" }));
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
        loadStats();
        loadTracks();
        loadTags();
        loadAlbums();
        loadStyles();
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

// ── Debug view ────────────────────────────────

let debugVisible = false;

function showDebugView() {
  debugVisible = true;
  el("debug-view").classList.remove("hidden");
  document.querySelector(".layout").classList.add("hidden");
  el("btn-debug").classList.add("active");
  loadDebugHealth();
  loadRemoved();
}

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

function hideDebugView() {
  debugVisible = false;
  el("debug-view").classList.add("hidden");
  document.querySelector(".layout").classList.remove("hidden");
  el("btn-debug").classList.remove("active");
}

el("btn-debug").addEventListener("click", () => {
  if (debugVisible) hideDebugView(); else showDebugView();
});

el("btn-debug-back").addEventListener("click", hideDebugView);

async function loadDebugHealth() {
  const grid = el("debug-health-grid");
  try {
    const h = await apiFetch("/api/debug/health");
    const cards = [
      { label: "Total tracks",   value: h.total_tracks,    cls: "stat-info" },
      { label: "Total albums",   value: h.total_albums,    cls: "stat-info" },
      { label: "With lyrics",    value: h.with_lyrics,     cls: h.with_lyrics  === h.total_tracks ? "stat-ok" : "stat-warn" },
      { label: "No lyrics",      value: h.no_lyrics,       cls: h.no_lyrics    === 0 ? "stat-ok" : "stat-warn" },
      { label: "Pending lyrics", value: h.pending_lyrics,  cls: h.pending_lyrics === 0 ? "stat-ok" : "stat-warn" },
      { label: "With summary",   value: h.with_summary,    cls: h.with_summary === h.with_lyrics ? "stat-ok" : "stat-warn" },
      { label: "With tags",      value: h.with_tags,       cls: h.with_tags    === h.with_summary ? "stat-ok" : "stat-warn" },
      { label: "Pending summary",value: h.pending_summary, cls: h.pending_summary === 0 ? "stat-ok" : "stat-warn" },
      { label: "Stuck (no data)",value: h.stuck_summary,   cls: h.stuck_summary  === 0 ? "stat-ok" : "stat-bad" },
    ];
    grid.innerHTML = cards.map(({ label, value, cls }) => `
      <div class="debug-stat-card ${cls}">
        <div class="stat-value">${value}</div>
        <div class="stat-label">${label}</div>
      </div>
    `).join("");
  } catch (err) {
    grid.innerHTML = `<p class="muted">Failed to load health data: ${escHtml(err.message)}</p>`;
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
  startJob("fetch_singles", () => apiFetch("/api/fetch-singles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reset_all: true }),
  }));
});

// ── Helpers ───────────────────────────────────

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ── Sidebar toggle (mobile) ───────────────────

const sidebarToggle = el("sidebar-toggle");
if (sidebarToggle) {
  const doToggle = () => {
    const aside = document.querySelector("aside");
    const open = aside.classList.toggle("sidebar-open");
    aside.style.display = open ? "block" : "";
    sidebarToggle.setAttribute("aria-expanded", String(open));
  };
  sidebarToggle.addEventListener("click", doToggle);
}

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
          <button class="outline btn-do-merge" style="font-size:0.8rem;padding:0.2rem 0.6rem;margin:0">Merge</button>
          <button class="outline secondary btn-skip-merge" style="font-size:0.8rem;padding:0.2rem 0.6rem;margin:0">Skip</button>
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
          loadTags();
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
          // Reload themes dropdown
          const themeSel = el("theme-filter");
          themeSel.innerHTML = '<option value="">All themes</option>';
          el("theme-filter-row").classList.add("hidden");
          loadThemes();
        }
      } catch (_) {}
    }, 2000);
  } catch (err) {
    resultsEl.innerHTML = `<p style="color:var(--pico-color-red-500,#ef4444)">Error: ${escHtml(err.message)}</p>`;
    btn.removeAttribute("aria-busy");
    btn.disabled = false;
  }
});

// ── Lists ─────────────────────────────────────

let allLists = [];
let currentListId = null;
let currentListSort = "added";
let currentListTracks = [];

async function loadLists() {
  try {
    allLists = await apiFetch("/api/lists");
    renderListsSidebar();
  } catch (_) {}
}

function renderListsSidebar() {
  const ul = el("lists-sidebar");
  ul.innerHTML = "";
  if (!allLists.length) {
    ul.innerHTML = '<li style="font-size:0.82rem;color:var(--pico-muted-color);padding:0.3rem 0.5rem">No lists yet</li>';
    return;
  }
  allLists.forEach(list => {
    const li = document.createElement("li");
    li.className = "list-sidebar-item" + (currentListId === list.id ? " active" : "");
    li.innerHTML = `
      <span class="list-sidebar-name">${escHtml(list.name)}</span>
      <span class="list-sidebar-count">${list.track_count}</span>
    `;
    li.addEventListener("click", () => openListView(list.id));
    ul.appendChild(li);
  });
}

async function openListView(listId) {
  currentListId = listId;
  currentListSort = "added";
  document.querySelectorAll(".sidebar-tab-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === "lists"));
  document.querySelectorAll(".sidebar-tab-panel").forEach(p => p.classList.toggle("hidden", p.dataset.panel !== "lists"));
  renderListsSidebar();
  el("track-list-view").classList.add("hidden");
  el("list-detail-view").classList.remove("hidden");
  document.querySelectorAll(".list-sort-btn").forEach(b => b.classList.toggle("active", b.dataset.listSort === "added"));
  await refreshListDetail();
}

function closeListView() {
  currentListId = null;
  el("list-detail-view").classList.add("hidden");
  el("track-list-view").classList.remove("hidden");
  renderListsSidebar();
}

async function refreshListDetail() {
  const list = allLists.find(l => l.id === currentListId);
  if (!list) return;
  el("list-detail-title").textContent = list.name;
  el("list-rename-form").classList.add("hidden");
  try {
    currentListTracks = await apiFetch(`/api/lists/${currentListId}/tracks`);
    renderListDetailTracks();
  } catch (_) {}
}

function sortedListTracks() {
  const tracks = [...currentListTracks];
  if (currentListSort === "title") {
    tracks.sort((a, b) => a.title.localeCompare(b.title));
  } else if (currentListSort === "album") {
    tracks.sort((a, b) => a.album_title.localeCompare(b.album_title));
  }
  return tracks;
}

function renderListDetailTracks() {
  const container = el("list-detail-tracks");
  const tracks = sortedListTracks();
  if (!tracks.length) {
    container.innerHTML = '<div class="list-empty-state">No songs yet.<br>Add songs using the <strong>+ List</strong> button on any track.</div>';
    return;
  }
  container.innerHTML = "";
  tracks.forEach(t => {
    const row = document.createElement("div");
    row.className = "list-track-row";
    const artist = t.artists || t.artists_sort || "";
    row.innerHTML = `
      <div class="list-track-info">
        <div class="list-track-title">${escHtml(t.title)}</div>
        <div class="list-track-meta">${artist ? escHtml(artist) + ' &mdash; ' : ''}${escHtml(t.album_title)} (${t.year || "?"})${t.track_position ? ' &middot; ' + escHtml(t.track_position) : ''}</div>
      </div>
      <button class="list-track-remove" title="Remove from list">&times;</button>
    `;
    row.querySelector(".list-track-title").addEventListener("click", () => openModal(t.track_id));
    row.querySelector(".list-track-remove").addEventListener("click", async () => {
      await apiFetch(`/api/lists/${currentListId}/tracks/${t.track_id}`, { method: "DELETE" });
      currentListTracks = currentListTracks.filter(x => x.track_id !== t.track_id);
      const list = allLists.find(l => l.id === currentListId);
      if (list) list.track_count = Math.max(0, list.track_count - 1);
      renderListsSidebar();
      renderListDetailTracks();
    });
    container.appendChild(row);
  });
}

el("btn-new-list").addEventListener("click", () => {
  el("new-list-form").classList.remove("hidden");
  el("new-list-name").focus();
});

el("btn-new-list-cancel").addEventListener("click", () => {
  el("new-list-form").classList.add("hidden");
  el("new-list-name").value = "";
});

el("btn-new-list-save").addEventListener("click", async () => {
  const name = el("new-list-name").value.trim();
  if (!name) return;
  try {
    const newList = await apiFetch("/api/lists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    allLists.push(newList);
    allLists.sort((a, b) => a.name.localeCompare(b.name));
    el("new-list-form").classList.add("hidden");
    el("new-list-name").value = "";
    renderListsSidebar();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
});

el("new-list-name").addEventListener("keydown", e => {
  if (e.key === "Enter") el("btn-new-list-save").click();
  if (e.key === "Escape") el("btn-new-list-cancel").click();
});

el("btn-list-back").addEventListener("click", closeListView);

el("btn-list-rename").addEventListener("click", () => {
  el("list-rename-form").classList.remove("hidden");
  el("list-rename-input").value = el("list-detail-title").textContent;
  el("list-rename-input").focus();
});

el("btn-list-rename-cancel").addEventListener("click", () => {
  el("list-rename-form").classList.add("hidden");
});

el("btn-list-rename-save").addEventListener("click", async () => {
  const name = el("list-rename-input").value.trim();
  if (!name) return;
  try {
    await apiFetch(`/api/lists/${currentListId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const list = allLists.find(l => l.id === currentListId);
    if (list) list.name = name;
    el("list-detail-title").textContent = name;
    el("list-rename-form").classList.add("hidden");
    renderListsSidebar();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
});

el("list-rename-input").addEventListener("keydown", e => {
  if (e.key === "Enter") el("btn-list-rename-save").click();
  if (e.key === "Escape") el("btn-list-rename-cancel").click();
});

el("btn-list-delete").addEventListener("click", async () => {
  const list = allLists.find(l => l.id === currentListId);
  if (!list) return;
  if (!confirm(`Delete list "${list.name}"? This cannot be undone.`)) return;
  try {
    await apiFetch(`/api/lists/${currentListId}`, { method: "DELETE" });
    allLists = allLists.filter(l => l.id !== currentListId);
    closeListView();
  } catch (err) {
    alert(`Error: ${err.message}`);
  }
});

document.querySelectorAll(".list-sort-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    currentListSort = btn.dataset.listSort;
    document.querySelectorAll(".list-sort-btn").forEach(b => b.classList.toggle("active", b === btn));
    renderListDetailTracks();
  });
});

// Add-to-list popover (modal)
let listPopoverVisible = false;

el("modal-btn-add-to-list").addEventListener("click", async e => {
  e.stopPropagation();
  const popover = el("modal-list-popover");
  if (listPopoverVisible) {
    popover.classList.add("hidden");
    listPopoverVisible = false;
    return;
  }
  listPopoverVisible = true;
  popover.classList.remove("hidden");
  popover.innerHTML = '<div class="list-popover-empty">Loading…</div>';

  try {
    const [lists, trackListIds] = await Promise.all([
      apiFetch("/api/lists"),
      apiFetch(`/api/track/${currentModalTrackId}/lists`),
    ]);
    allLists = lists;
    if (!lists.length) {
      popover.innerHTML = '<div class="list-popover-empty">No lists yet — create one in the Lists tab.</div>';
      return;
    }
    const trackListSet = new Set(trackListIds);
    popover.innerHTML = "";
    lists.forEach(list => {
      const item = document.createElement("div");
      item.className = "list-popover-item";
      const checked = trackListSet.has(list.id);
      item.innerHTML = `
        <input type="checkbox" id="lp-${list.id}" ${checked ? "checked" : ""} />
        <label for="lp-${list.id}">${escHtml(list.name)}</label>
      `;
      const cb = item.querySelector("input");
      cb.addEventListener("change", async () => {
        try {
          if (cb.checked) {
            await apiFetch(`/api/lists/${list.id}/tracks/${currentModalTrackId}`, { method: "POST" });
            list.track_count = (list.track_count || 0) + 1;
            trackListSet.add(list.id);
          } else {
            await apiFetch(`/api/lists/${list.id}/tracks/${currentModalTrackId}`, { method: "DELETE" });
            list.track_count = Math.max(0, (list.track_count || 1) - 1);
            trackListSet.delete(list.id);
          }
          renderListsSidebar();
          if (currentListId === list.id) refreshListDetail();
          loadTracks();
        } catch (_) {
          cb.checked = !cb.checked;
        }
      });
      popover.appendChild(item);
    });
  } catch (err) {
    popover.innerHTML = `<div class="list-popover-empty">Error: ${escHtml(err.message)}</div>`;
  }
});

document.addEventListener("click", e => {
  if (!listPopoverVisible) return;
  const popover = el("modal-list-popover");
  const btn = el("modal-btn-add-to-list");
  if (popover && !popover.contains(e.target) && e.target !== btn) {
    popover.classList.add("hidden");
    listPopoverVisible = false;
  }
});

el("track-modal").addEventListener("close", () => {
  el("modal-list-popover").classList.add("hidden");
  listPopoverVisible = false;
});

// Track card "+ List" popover
function attachCardListPopover(btn, trackId) {
  let cardPopoverEl = null;
  let cardPopoverVisible = false;
  const closeCardPopover = () => {
    if (cardPopoverEl) { cardPopoverEl.remove(); cardPopoverEl = null; }
    cardPopoverVisible = false;
  };

  btn.addEventListener("click", async e => {
    e.stopPropagation();
    if (cardPopoverVisible) { closeCardPopover(); return; }
    cardPopoverVisible = true;
    cardPopoverEl = document.createElement("div");
    cardPopoverEl.className = "list-popover";
    cardPopoverEl.style.cssText = "position:absolute;bottom:calc(100% + 0.4rem);right:0;z-index:50";
    cardPopoverEl.innerHTML = '<div class="list-popover-empty">Loading…</div>';
    btn.parentElement.style.position = "relative";
    btn.parentElement.appendChild(cardPopoverEl);
    cardPopoverEl.addEventListener("click", e => e.stopPropagation());

    try {
      const [lists, trackListIds] = await Promise.all([
        apiFetch("/api/lists"),
        apiFetch(`/api/track/${trackId}/lists`),
      ]);
      allLists = lists;
      const trackListSet = new Set(trackListIds);
      if (!lists.length) {
        cardPopoverEl.innerHTML = '<div class="list-popover-empty">No lists yet.</div>';
        return;
      }
      cardPopoverEl.innerHTML = "";
      lists.forEach(list => {
        const item = document.createElement("div");
        item.className = "list-popover-item";
        const uid = `cp-${list.id}-${trackId}`;
        item.innerHTML = `
          <input type="checkbox" id="${uid}" ${trackListSet.has(list.id) ? "checked" : ""} />
          <label for="${uid}">${escHtml(list.name)}</label>
        `;
        const cb = item.querySelector("input");
        cb.addEventListener("change", async () => {
          try {
            if (cb.checked) {
              await apiFetch(`/api/lists/${list.id}/tracks/${trackId}`, { method: "POST" });
              list.track_count = (list.track_count || 0) + 1;
              trackListSet.add(list.id);
            } else {
              await apiFetch(`/api/lists/${list.id}/tracks/${trackId}`, { method: "DELETE" });
              list.track_count = Math.max(0, (list.track_count || 1) - 1);
              trackListSet.delete(list.id);
            }
            renderListsSidebar();
            if (currentListId === list.id) refreshListDetail();
            // Update badge on this card
            const chips = btn.closest(".track-card")?.querySelector(".track-chips");
            if (chips) {
              const existing = chips.querySelector(".badge-list");
              if (trackListSet.size > 0 && !existing) {
                chips.insertAdjacentHTML("beforeend", '<span class="badge badge-list">in list</span>');
              } else if (trackListSet.size === 0 && existing) {
                existing.remove();
              }
            }
          } catch (_) { cb.checked = !cb.checked; }
        });
        cardPopoverEl.appendChild(item);
      });
    } catch (err) {
      if (cardPopoverEl) cardPopoverEl.innerHTML = `<div class="list-popover-empty">Error: ${escHtml(err.message)}</div>`;
    }
  });

  document.addEventListener("click", e => {
    if (!cardPopoverVisible || !cardPopoverEl) return;
    if (!cardPopoverEl.contains(e.target) && e.target !== btn) closeCardPopover();
  });
}

// ── Vinyl / CD switch ─────────────────────────

document.querySelectorAll(".media-switch button").forEach(btn => {
  btn.setAttribute("aria-pressed", String(btn.dataset.media === media));
  btn.addEventListener("click", () => {
    if (btn.dataset.media === media) return;
    localStorage.setItem("media", btn.dataset.media);
    location.reload();   // drops every filter and list view from the other collection
  });
});

// ── Init ──────────────────────────────────────

(async () => {
  await Promise.all([loadStats(), loadAlbums(), loadTags(), loadStyles(), loadLists()]);
  loadThemes();
  await loadTracks();

  // Keep following a job that was running before a reload.
  const { job_id: runningJob } = await apiFetch("/api/jobs/active");
  if (runningJob) {
    currentJobId = runningJob;
    showJobBanner("Running…");
    pollJob(runningJob);
  }
})();
