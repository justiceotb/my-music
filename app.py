"""
app.py - Flask web UI for the music collection.

Run locally:
    python app.py

Or via Docker (see docker-compose.yml). Environment variables:
    DISCOGS_TOKEN     - for the Sync action
    ANTHROPIC_API_KEY - for Claude summarise mode (optional)
    OLLAMA_HOST       - Ollama server URL (default http://localhost:11434)
    OLLAMA_MODEL      - Ollama model name (default llama3)
    DB_PATH           - SQLite path (default music.db)
"""
import hmac
import json
import os
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Lock, Thread

from flask import Flask, Response, jsonify, render_template, request, send_file

from db import (
    MEDIA_TYPES, init_db, get_connection, media_clause, resolve_track_id, resolve_track_ids,
)
from version import __version__

app = Flask(__name__)

DB_PATH = os.environ.get("DB_PATH", "music.db")
CLAUDE_MODEL = "claude-haiku-4-5-20251001"

# Simple in-process job tracker so the UI can poll status
_jobs: dict[str, dict] = {}
_procs: dict[str, subprocess.Popen] = {}


# Jobs that write across the whole library: only one may run at a time.
_LIBRARY_JOBS = {
    "update", "sync", "enrich", "fetch_lyrics", "fetch_singles",
    "summarise", "summarise_backfill_casual",
}
_jobs_lock = Lock()


class JobBusy(Exception):
    pass


@app.errorhandler(JobBusy)
def _job_busy(ex):
    return jsonify({"error": f"Already running: {ex}. Wait for it to finish or stop it."}), 409


def _running(job_id: str) -> bool:
    return _jobs.get(job_id, {}).get("status") == "running"


def _run_job(job_id: str, cmd: list[str]) -> None:
    try:
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, bufsize=1
        )
        _procs[job_id] = proc
        for line in proc.stdout:
            _jobs[job_id]["output"] += line
            sys.stdout.write(f"[{job_id}] {line}")
            sys.stdout.flush()
        proc.wait()
        if _jobs[job_id]["status"] != "stopped":
            _jobs[job_id]["status"] = "done" if proc.returncode == 0 else "error"
    except Exception as ex:
        if _jobs[job_id]["status"] != "stopped":
            _jobs[job_id]["status"] = "error"
        _jobs[job_id]["output"] += str(ex)
    finally:
        _procs.pop(job_id, None)


def _start_job(job_id: str, cmd: list[str]) -> None:
    rivals = _LIBRARY_JOBS if job_id in _LIBRARY_JOBS else {job_id}
    with _jobs_lock:
        busy = next((j for j in rivals if _running(j)), None)
        if busy:
            raise JobBusy(busy)
        _jobs[job_id] = {"status": "running", "output": ""}
    Thread(target=_run_job, args=(job_id, cmd), daemon=True).start()


# ──────────────────────────────────────────────
# UI
# ──────────────────────────────────────────────

@app.before_request
def _require_password():
    """Optional HTTP Basic login, on when APP_PASSWORD is set. Any username is accepted."""
    password = os.environ.get("APP_PASSWORD")
    if not password or request.path == "/healthz":
        return None
    auth = request.authorization
    given = (auth.password or "") if auth else ""
    if not hmac.compare_digest(given.encode(), password.encode()):
        return Response("Password required", 401, {"WWW-Authenticate": 'Basic realm="My Music"'})
    # The browser re-sends the login automatically, so refuse writes started by another site.
    if request.method not in ("GET", "HEAD", "OPTIONS") and \
            request.headers.get("Sec-Fetch-Site") == "cross-site":
        return Response("Cross-site request refused", 403)
    return None


@app.route("/healthz")
def healthz():
    return "ok"


def _media() -> str:
    """Which collection the request is for. Vinyl and CD are never mixed."""
    media = request.args.get("media")
    return media if media in MEDIA_TYPES else "vinyl"


@app.route("/")
def index():
    return render_template("index.html", version=__version__)


# ──────────────────────────────────────────────
# API - data
# ──────────────────────────────────────────────

def _style_clause(styles: list) -> str:
    """Albums (alias a) having any of the given styles. Pair with params=styles."""
    marks = ",".join("?" * len(styles))
    return ("EXISTS (SELECT 1 FROM album_styles s WHERE s.album_id = a.discogs_id "
            f"AND s.kind = 'style' AND s.name IN ({marks}))")


@app.route("/api/styles")
def api_styles():
    """Styles in the current collection with the number of albums in each."""
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT s.name, COUNT(*) AS count FROM album_styles s "
        "JOIN albums a ON a.discogs_id = s.album_id "
        f"WHERE s.kind = 'style' AND {media_clause(_media())} "
        "GROUP BY s.name ORDER BY count DESC, s.name COLLATE NOCASE"
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


# Discogs format tokens offered as a filter.
FORMATS = ["LP", '12"', '10"', '7"', "EP", "Single", "Compilation"]

_TRACK_FILTERS = {
    "has_lyrics": "(t.lyrics IS NOT NULL AND t.lyrics_source NOT IN ('not_found', 'error'))",
    "no_lyrics": "(t.lyrics_source IN ('not_found', 'error') OR t.lyrics_source IS NULL)",
    "has_tags": "(t.theme_tags IS NOT NULL AND t.theme_tags != '[]')",
    "owned_singles": "a.format LIKE '%Single%'",
    "released_as_single": "EXISTS (SELECT 1 FROM track_singles s WHERE s.track_id = t.id)",
}


def _album_filters() -> tuple[list, list]:
    """Conditions on albums (alias a) from the request: media, style, decade, format."""
    clauses, params = [media_clause(_media())], []
    styles = request.args.getlist("style")
    if styles:
        clauses.append(_style_clause(styles))
        params.extend(styles)
    decade = request.args.get("decade", type=int)
    if decade:
        clauses.append("a.year BETWEEN ? AND ?")
        params.extend([decade, decade + 9])
    fmt = request.args.get("format")
    if fmt in FORMATS:
        clauses.append("(' ' || COALESCE(a.format, '') || ' ') LIKE ?")
        params.append(f"% {fmt} %")
    return clauses, params


def _track_filters() -> tuple[list, list]:
    """Conditions on tracks (alias t, joined to albums a): search, tag, status."""
    clauses, params = [], []
    q = (request.args.get("q") or "").strip()
    if q:
        columns = ("t.title", "t.artists", "a.title", "a.artists_sort", "t.lyrics", "t.summary")
        clauses.append("(" + " OR ".join(f"{c} LIKE ?" for c in columns) + ")")
        params.extend([f"%{q}%"] * len(columns))
    tags = [t.strip() for t in request.args.getlist("tag") if t.strip()]
    if tags:
        # theme_tags is a JSON array stored as text; LIKE is good enough for tags.
        # Several tags match any of them, as styles do.
        clauses.append("(" + " OR ".join(["t.theme_tags LIKE ?"] * len(tags)) + ")")
        params.extend(f'%"{tag}"%' for tag in tags)
    status = _TRACK_FILTERS.get((request.args.get("filter") or "").strip())
    if status:
        clauses.append(status)
    return clauses, params


@app.route("/api/facets")
def api_facets():
    """Decades and formats present in the current collection, with album counts."""
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        f"SELECT year, format FROM albums a WHERE {media_clause(_media())}"
    ).fetchall()
    conn.close()
    decades: dict[int, int] = {}
    formats = dict.fromkeys(FORMATS, 0)
    for row in rows:
        if row["year"]:
            decade = row["year"] // 10 * 10
            decades[decade] = decades.get(decade, 0) + 1
        padded = f" {row['format'] or ''} "
        for fmt in FORMATS:
            formats[fmt] += f" {fmt} " in padded
    return jsonify({
        "decades": [{"name": d, "count": c} for d, c in sorted(decades.items())],
        "formats": [{"name": f, "count": c} for f, c in formats.items() if c],
    })


@app.route("/api/albums/<int:discogs_id>")
def api_album(discogs_id: int):
    conn = get_connection(DB_PATH)
    album = conn.execute("SELECT * FROM albums WHERE discogs_id = ?", (discogs_id,)).fetchone()
    if not album:
        conn.close()
        return jsonify({"error": "Not found"}), 404
    result = dict(album)
    result["style_list"] = [r["name"] for r in conn.execute(
        "SELECT name FROM album_styles WHERE album_id = ? AND kind = 'style' ORDER BY name",
        (discogs_id,),
    )]
    result["tracks"] = [dict(r) for r in conn.execute(
        """SELECT t.id, t.position, t.title, t.artists, t.summary_casual,
                  (SELECT GROUP_CONCAT(DISTINCT side) FROM track_singles s WHERE s.track_id = t.id) AS single_sides
           FROM tracks t WHERE t.album_id = ? ORDER BY t.id""",
        (discogs_id,),
    )]
    conn.close()
    return jsonify(result)


@app.route("/api/albums")
def api_albums():
    sort = request.args.get("sort", "artist")
    order = {
        "artist": "artists_sort COLLATE NOCASE, year",
        "album":  "title COLLATE NOCASE",
        "year":   "year, artists_sort COLLATE NOCASE",
        "added":  "COALESCE(date_added, imported_at) DESC",
    }.get(sort, "artists_sort COLLATE NOCASE, year")
    clauses, params = _album_filters()
    track_clauses, track_params = _track_filters()
    if track_clauses:
        clauses.append(
            "EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = a.discogs_id AND "
            + " AND ".join(track_clauses) + ")"
        )
        params += track_params
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT discogs_id, title, year, artists_sort, cover_url FROM albums a "
        f"WHERE {' AND '.join(clauses)} ORDER BY {order}",
        params,
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/stats")
def api_stats():
    conn = get_connection(DB_PATH)
    in_media = media_clause(_media())
    tracks = f"SELECT COUNT(*) FROM tracks t JOIN albums a ON a.discogs_id = t.album_id WHERE {in_media}"
    stats = {
        "albums": conn.execute(f"SELECT COUNT(*) FROM albums a WHERE {in_media}").fetchone()[0],
        "tracks": conn.execute(tracks).fetchone()[0],
        "lyrics_found": conn.execute(
            f"{tracks} AND t.lyrics IS NOT NULL AND t.lyrics_source NOT IN ('not_found', 'error')"
        ).fetchone()[0],
        "summarised": conn.execute(
            f"{tracks} AND t.ai_processed_at IS NOT NULL AND t.summary != ''"
        ).fetchone()[0],
    }
    conn.close()
    return jsonify(stats)


@app.route("/api/tracks")
def api_tracks():
    album_id = request.args.get("album_id", type=int)
    page = request.args.get("page", 1, type=int)
    sort = request.args.get("sort", "artist")
    per_page = 50

    conn = get_connection(DB_PATH)

    clauses, params = _album_filters()
    track_clauses, track_params = _track_filters()
    clauses += track_clauses
    params += track_params
    if album_id:
        clauses.append("t.album_id = ?")
        params.append(album_id)

    where = "WHERE " + " AND ".join(clauses)

    singles_join = """
        LEFT JOIN (
            SELECT track_id,
                   COUNT(*) as singles_count,
                   GROUP_CONCAT(bsides, '|||') as singles_bsides,
                   GROUP_CONCAT(side, '|||') as singles_sides
            FROM track_singles
            GROUP BY track_id
        ) ts ON ts.track_id = t.id
    """

    track_order = {
        "artist": "a.artists_sort COLLATE NOCASE, a.year, t.id",
        "album":  "a.title COLLATE NOCASE, t.id",
        "year":   "a.year, a.artists_sort COLLATE NOCASE, t.id",
        "song":   "t.title COLLATE NOCASE, a.artists_sort COLLATE NOCASE",
        "added":  "COALESCE(a.date_added, a.imported_at) DESC, t.id",
    }.get(sort, "a.artists_sort COLLATE NOCASE, a.year, t.id")

    total = conn.execute(
        f"""SELECT COUNT(*) FROM tracks t
            JOIN albums a ON a.discogs_id = t.album_id
            {singles_join}
            {where}""",
        params,
    ).fetchone()[0]

    rows = conn.execute(
        f"""
        SELECT t.id, t.title, t.position, t.artists,
               a.title as album, a.artists_sort, a.year,
               a.format as album_format,
               t.lyrics_source, t.summary, t.theme_tags,
               t.ai_processed_at,
               ts.singles_count, ts.singles_bsides, ts.singles_sides,
               CASE WHEN EXISTS (SELECT 1 FROM list_tracks lt WHERE lt.track_id = t.id) THEN 1 ELSE 0 END as in_list
        FROM tracks t
        JOIN albums a ON a.discogs_id = t.album_id
        {singles_join}
        {where}
        ORDER BY {track_order}
        LIMIT ? OFFSET ?
        """,
        params + [per_page, (page - 1) * per_page],
    ).fetchall()
    conn.close()

    return jsonify({
        "total": total,
        "page": page,
        "per_page": per_page,
        "tracks": [dict(r) for r in rows],
    })



@app.route("/api/track/<int:track_id>")
def api_track(track_id: int):
    conn = get_connection(DB_PATH)
    row = conn.execute(
        """
        SELECT t.*, a.title as album, a.artists_sort, a.year, a.styles, a.format as album_format
        FROM tracks t JOIN albums a ON a.discogs_id = t.album_id
        WHERE t.id = ?
        """,
        (track_id,),
    ).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "Not found"}), 404
    result = dict(row)
    result["style_list"] = [r["name"] for r in conn.execute(
        "SELECT name FROM album_styles WHERE album_id = ? AND kind = 'style' ORDER BY name",
        (row["album_id"],),
    )]
    artist = row["artists_sort"] or row["artists"] or ""
    singles_rows = conn.execute(
        "SELECT DISTINCT single_title, aside, bsides, side, year FROM track_singles WHERE track_id = ? ORDER BY year",
        (track_id,),
    ).fetchall()
    enriched = []
    for s in singles_rows:
        entry = dict(s)
        if s["side"] == "A" and s["bsides"]:
            bside_titles = json.loads(s["bsides"])
            entry["bside_track_ids"] = resolve_track_ids(conn, bside_titles, artist, _media())
        elif s["side"] == "B" and s["aside"]:
            aside_id = resolve_track_id(conn, s["aside"], artist, _media())
            entry["aside_track_id"] = aside_id
        enriched.append(entry)
    result["singles"] = enriched
    conn.close()
    return jsonify(result)


@app.route("/api/tags")
def api_tags():
    """Return all distinct theme tags sorted by frequency. Optional ?theme= filter."""
    theme = (request.args.get("theme") or "").strip()

    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT t.theme_tags FROM tracks t JOIN albums a ON a.discogs_id = t.album_id "
        f"WHERE t.theme_tags IS NOT NULL AND t.theme_tags != '' AND {media_clause(_media())}"
    ).fetchall()

    counts: dict[str, int] = {}
    for row in rows:
        try:
            for tag in json.loads(row["theme_tags"]):
                counts[tag] = counts.get(tag, 0) + 1
        except Exception:
            pass

    if theme:
        theme_tags_set = {
            r["tag"] for r in conn.execute(
                "SELECT tag FROM tag_themes WHERE theme = ?", (theme,)
            ).fetchall()
        }
        sorted_tags = sorted(
            ((t, c) for t, c in counts.items() if t in theme_tags_set),
            key=lambda x: -x[1],
        )
    else:
        sorted_tags = sorted(counts.items(), key=lambda x: -x[1])

    themes = dict(conn.execute("SELECT tag, theme FROM tag_themes").fetchall())
    conn.close()
    return jsonify([{"tag": t, "count": c, "theme": themes.get(t)} for t, c in sorted_tags])


@app.route("/api/themes")
def api_themes():
    """Return all tag themes sorted by number of tags."""
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT theme, COUNT(*) as tag_count FROM tag_themes GROUP BY theme ORDER BY theme COLLATE NOCASE"
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


# ──────────────────────────────────────────────
# API - actions (run background scripts)
# ──────────────────────────────────────────────

def _update_command() -> list[str]:
    return [sys.executable, "update_library.py", "--db", DB_PATH]


@app.route("/api/update", methods=["POST"])
def api_update():
    if not os.environ.get("DISCOGS_TOKEN"):
        return jsonify({"error": "DISCOGS_TOKEN not set"}), 400
    _start_job("update", _update_command())
    return jsonify({"job_id": "update"})


@app.route("/api/jobs/active")
def api_active_job():
    active = next((j for j in list(_jobs) if j in _LIBRARY_JOBS and _running(j)), None)
    return jsonify({"job_id": active})


def _seconds_until(hour: int, now: datetime) -> float:
    target = now.replace(hour=hour, minute=0, second=0, microsecond=0)
    if target <= now:
        target += timedelta(days=1)
    return (target - now).total_seconds()


def _nightly_update(hour: int) -> None:
    while True:
        time.sleep(_seconds_until(hour, datetime.now()))
        if os.environ.get("DISCOGS_TOKEN"):
            try:
                _start_job("update", _update_command())
            except JobBusy as ex:
                print(f"Nightly update skipped, already running: {ex}", flush=True)


# ── removed records ──

@app.route("/api/removed")
def api_removed():
    """Albums that have left the Discogs collection and await a decision."""
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT discogs_id, title, artists_sort, year FROM albums a "
        f"WHERE removed_at IS NOT NULL AND {media_clause(_media())} ORDER BY title"
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/removed/<int:discogs_id>", methods=["DELETE"])
def api_removed_delete(discogs_id: int):
    conn = get_connection(DB_PATH)
    flagged = conn.execute(
        "SELECT 1 FROM albums WHERE discogs_id = ? AND removed_at IS NOT NULL", (discogs_id,)
    ).fetchone()
    if not flagged:
        conn.close()
        return jsonify({"error": "Album is not flagged as removed"}), 404
    in_album = "track_id IN (SELECT id FROM tracks WHERE album_id = ?)"
    conn.execute(f"DELETE FROM list_tracks WHERE {in_album}", (discogs_id,))
    conn.execute(f"DELETE FROM track_singles WHERE {in_album}", (discogs_id,))
    conn.execute("DELETE FROM tracks WHERE album_id = ?", (discogs_id,))
    conn.execute("DELETE FROM albums WHERE discogs_id = ?", (discogs_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/sync", methods=["POST"])
def api_sync():
    token = os.environ.get("DISCOGS_TOKEN")
    if not token:
        return jsonify({"error": "DISCOGS_TOKEN not set"}), 400
    job_id = "sync"
    _start_job(job_id, [sys.executable, "import_discogs.py", "--token", token, "--db", DB_PATH])
    return jsonify({"job_id": job_id})


@app.route("/api/enrich", methods=["POST"])
def api_enrich():
    token = os.environ.get("DISCOGS_TOKEN")
    if not token:
        return jsonify({"error": "DISCOGS_TOKEN not set"}), 400
    job_id = "enrich"
    _start_job(job_id, [sys.executable, "enrich_discogs.py", "--token", token, "--db", DB_PATH])
    return jsonify({"job_id": job_id})


@app.route("/api/fetch-singles", methods=["POST"])
def api_fetch_singles():
    data = request.get_json(silent=True) or {}
    if data.get("reset_all"):
        _start_job("fetch_singles", [sys.executable, "fetch_singles.py",
                                      "--reset-all", "--db", DB_PATH])
        return jsonify({"job_id": "fetch_singles"})
    if data.get("reset"):
        _start_job("fetch_singles", [sys.executable, "fetch_singles.py",
                                      "--reset", "--db", DB_PATH])
        return jsonify({"job_id": "fetch_singles"})
    if data.get("backfill_bsides"):
        _start_job("fetch_singles", [sys.executable, "fetch_singles.py",
                                      "--backfill-bsides", "--db", DB_PATH])
        return jsonify({"job_id": "fetch_singles"})
    token = os.environ.get("DISCOGS_TOKEN")
    if not token:
        return jsonify({"error": "DISCOGS_TOKEN not set"}), 400
    batch = str(data.get("batch", 20))
    _start_job("fetch_singles", [sys.executable, "fetch_singles.py",
                                  "--token", token, "--db", DB_PATH, "--batch", batch])
    return jsonify({"job_id": "fetch_singles"})


@app.route("/api/fetch-lyrics/<int:track_id>", methods=["POST"])
def api_fetch_lyrics_track(track_id: int):
    job_id = f"fetch_lyrics_{track_id}"
    _start_job(job_id, [sys.executable, "fetch_lyrics_synced.py", "--db", DB_PATH, "--track-id", str(track_id)])
    return jsonify({"job_id": job_id})


@app.route("/api/fetch-lyrics", methods=["POST"])
def api_fetch_lyrics():
    job_id = "fetch_lyrics"
    data = request.json or {}
    batch = str(data.get("batch", 50))
    retry_all = data.get("retry_all", False)
    retry_failed = data.get("retry_failed", False)
    cmd = [sys.executable, "fetch_lyrics_synced.py", "--db", DB_PATH, "--batch", batch]
    if retry_all:
        cmd.append("--retry-all")
    elif retry_failed:
        cmd.append("--retry-failed")
    _start_job(job_id, cmd)
    return jsonify({"job_id": job_id})


@app.route("/api/summarise/<int:track_id>", methods=["POST"])
def api_summarise_track(track_id: int):
    data = request.json or {}
    model_type = data.get("model_type", "ollama")
    if model_type == "claude" and not os.environ.get("ANTHROPIC_API_KEY"):
        return jsonify({"error": "ANTHROPIC_API_KEY not set"}), 400
    ollama_model = data.get("ollama_model", os.environ.get("OLLAMA_MODEL", "llama3"))
    ollama_host = os.environ.get("OLLAMA_HOST", "http://localhost:11434")
    job_id = f"summarise_{track_id}"
    cmd = [
        sys.executable, "summarise.py",
        "--model-type", model_type,
        "--ollama-model", ollama_model,
        "--ollama-host", ollama_host,
        "--db", DB_PATH,
        "--track-id", str(track_id),
    ]
    _start_job(job_id, cmd)
    return jsonify({"job_id": job_id})


@app.route("/api/summarise", methods=["POST"])
def api_summarise():
    data = request.json or {}
    model_type = data.get("model_type", "ollama")
    ollama_model = data.get("ollama_model", os.environ.get("OLLAMA_MODEL", "llama3"))
    ollama_host = os.environ.get("OLLAMA_HOST", "http://localhost:11434")
    batch = str(data.get("batch", 20))
    mode = data.get("mode", "")

    if model_type == "claude" and not os.environ.get("ANTHROPIC_API_KEY"):
        return jsonify({"error": "ANTHROPIC_API_KEY not set"}), 400

    cmd = [
        sys.executable, "summarise.py",
        "--model-type", model_type,
        "--ollama-model", ollama_model,
        "--ollama-host", ollama_host,
        "--db", DB_PATH,
        "--batch", batch,
    ]
    if mode == "backfill_casual":
        cmd.append("--backfill-casual")
        job_id = "summarise_backfill_casual"
    else:
        job_id = "summarise"

    _start_job(job_id, cmd)
    return jsonify({"job_id": job_id})


@app.route("/api/group-tags", methods=["POST"])
def api_group_tags():
    data = request.json or {}
    model_type = data.get("model_type", "ollama")
    ollama_model = data.get("ollama_model", os.environ.get("OLLAMA_MODEL", "llama3"))
    ollama_host = os.environ.get("OLLAMA_HOST", "http://localhost:11434")
    chunk = str(data.get("chunk", 200))
    if model_type == "claude" and not os.environ.get("ANTHROPIC_API_KEY"):
        return jsonify({"error": "ANTHROPIC_API_KEY not set"}), 400
    cmd = [
        sys.executable, "group_tags.py",
        "--model-type", model_type,
        "--ollama-model", ollama_model,
        "--ollama-host", ollama_host,
        "--db", DB_PATH,
        "--chunk", chunk,
    ]
    job_id = "group_tags"
    _start_job(job_id, cmd)
    return jsonify({"job_id": job_id})


@app.route("/api/job/<job_id>")
def api_job_status(job_id: str):
    job = _jobs.get(job_id)
    if not job:
        return jsonify({"status": "not_started"})
    return jsonify(job)


@app.route("/api/stop/<job_id>", methods=["POST"])
def api_stop_job(job_id: str):
    proc = _procs.get(job_id)
    if proc:
        proc.terminate()
        if job_id in _jobs:
            _jobs[job_id]["status"] = "stopped"
        return jsonify({"ok": True})
    return jsonify({"ok": False, "reason": "not running"})


# ──────────────────────────────────────────────
# API - lists
# ──────────────────────────────────────────────

def _now_utc() -> str:
    return datetime.now(timezone.utc).isoformat()


@app.route("/api/lists")
def api_lists():
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        f"""SELECT l.id, l.name, l.created_at,
                  COUNT(m.track_id) as track_count
           FROM lists l
           LEFT JOIN (
               SELECT lt.list_id, lt.track_id FROM list_tracks lt
               JOIN tracks t ON t.id = lt.track_id
               JOIN albums a ON a.discogs_id = t.album_id
               WHERE {media_clause(_media())}
           ) m ON m.list_id = l.id
           GROUP BY l.id
           ORDER BY l.name COLLATE NOCASE"""
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/lists", methods=["POST"])
def api_lists_create():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "name is required"}), 400
    conn = get_connection(DB_PATH)
    cur = conn.execute(
        "INSERT INTO lists (name, created_at) VALUES (?, ?)",
        (name, _now_utc()),
    )
    conn.commit()
    list_id = cur.lastrowid
    row = conn.execute("SELECT id, name, created_at FROM lists WHERE id = ?", (list_id,)).fetchone()
    conn.close()
    return jsonify({**dict(row), "track_count": 0}), 201


@app.route("/api/lists/<int:list_id>", methods=["PATCH"])
def api_lists_rename(list_id: int):
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "name is required"}), 400
    conn = get_connection(DB_PATH)
    conn.execute("UPDATE lists SET name = ? WHERE id = ?", (name, list_id))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/lists/<int:list_id>", methods=["DELETE"])
def api_lists_delete(list_id: int):
    conn = get_connection(DB_PATH)
    conn.execute("DELETE FROM list_tracks WHERE list_id = ?", (list_id,))
    conn.execute("DELETE FROM lists WHERE id = ?", (list_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/lists/<int:list_id>/tracks")
def api_list_tracks(list_id: int):
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        f"""SELECT t.id as track_id, t.title, t.artists, t.position as track_position,
                  a.title as album_title, a.discogs_id as album_discogs_id, a.year,
                  a.artists_sort,
                  lt.added_at, lt.position as list_position
           FROM list_tracks lt
           JOIN tracks t ON t.id = lt.track_id
           JOIN albums a ON a.discogs_id = t.album_id
           WHERE lt.list_id = ? AND {media_clause(_media())}
           ORDER BY lt.position, lt.added_at""",
        (list_id,),
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/lists/<int:list_id>/tracks/<int:track_id>", methods=["POST"])
def api_list_tracks_add(list_id: int, track_id: int):
    conn = get_connection(DB_PATH)
    # Get next position
    row = conn.execute(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM list_tracks WHERE list_id = ?",
        (list_id,),
    ).fetchone()
    next_pos = row[0]
    try:
        conn.execute(
            "INSERT INTO list_tracks (list_id, track_id, position, added_at) VALUES (?, ?, ?, ?)",
            (list_id, track_id, next_pos, _now_utc()),
        )
        conn.commit()
    except Exception:
        conn.close()
        return jsonify({"error": "Already in list"}), 409
    conn.close()
    return jsonify({"ok": True}), 201


@app.route("/api/lists/<int:list_id>/tracks/<int:track_id>", methods=["DELETE"])
def api_list_tracks_remove(list_id: int, track_id: int):
    conn = get_connection(DB_PATH)
    conn.execute(
        "DELETE FROM list_tracks WHERE list_id = ? AND track_id = ?",
        (list_id, track_id),
    )
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/track/<int:track_id>/lists")
def api_track_lists(track_id: int):
    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT list_id FROM list_tracks WHERE track_id = ?",
        (track_id,),
    ).fetchall()
    conn.close()
    return jsonify([r["list_id"] for r in rows])


# ──────────────────────────────────────────────
# API - debug / maintenance
# ──────────────────────────────────────────────

# Health counts over tracks (alias t), one column per stat.
_HEALTH_TRACK_COUNTS = {
    "total_tracks": "1",
    "pending_lyrics": "t.lyrics_source IS NULL",
    "pending_summary": "t.lyrics IS NOT NULL AND t.ai_processed_at IS NULL",
    "stuck_summary": "t.ai_processed_at IS NOT NULL AND (t.summary IS NULL OR t.summary = '')",
    "no_lyrics": "t.lyrics_source IN ('not_found', 'error')",
    "with_lyrics": "t.lyrics IS NOT NULL AND t.lyrics_source NOT IN ('not_found', 'error')",
    "with_summary": "t.ai_processed_at IS NOT NULL AND t.summary IS NOT NULL AND t.summary != ''",
    "with_tags": "t.theme_tags IS NOT NULL AND t.theme_tags != '[]' AND t.theme_tags != ''",
}


def _health_counts(conn, media: str | None) -> dict:
    """Health counts for one collection, or for everything when media is None."""
    columns = ", ".join(
        f"COUNT(CASE WHEN {condition} THEN 1 END) AS {name}"
        for name, condition in _HEALTH_TRACK_COUNTS.items()
    )
    join = f"JOIN albums a ON a.discogs_id = t.album_id WHERE {media_clause(media)}" if media else ""
    counts = dict(conn.execute(f"SELECT {columns} FROM tracks t {join}").fetchone())
    where = f"WHERE {media_clause(media)}" if media else ""
    counts["total_albums"] = conn.execute(f"SELECT COUNT(*) FROM albums a {where}").fetchone()[0]
    return counts


@app.route("/api/debug/health")
def api_debug_health():
    """Database health for everything and for each collection."""
    conn = get_connection(DB_PATH)
    data = {"all": _health_counts(conn, None)}
    data.update({media: _health_counts(conn, media) for media in MEDIA_TYPES})
    conn.close()
    return jsonify(data)


def _check_ollama() -> dict:
    """Is the Ollama server answering, and has it got the configured model?"""
    host = os.environ.get("OLLAMA_HOST", "http://localhost:11434").rstrip("/")
    model = os.environ.get("OLLAMA_MODEL", "llama3")
    result = {"name": "Ollama", "model": model}
    try:
        with urllib.request.urlopen(f"{host}/api/tags", timeout=5) as response:
            names = {m["name"] for m in json.load(response)["models"]}
    except Exception as ex:
        return {**result, "status": "offline", "detail": f"No answer from {host}: {ex}"}
    wanted = model if ":" in model else f"{model}:latest"
    if wanted not in names:
        return {**result, "status": "model_missing",
                "detail": f"Server is up at {host}, but the model is not pulled. Run: ollama pull {model}"}
    return {**result, "status": "online", "detail": f"Ready at {host}"}


def _check_claude() -> dict:
    """Is the Anthropic API reachable with this key? Looks up the model, which uses no tokens."""
    result = {"name": "Claude", "model": CLAUDE_MODEL}
    key = os.environ.get("ANTHROPIC_API_KEY")
    if not key:
        return {**result, "status": "not_configured", "detail": "ANTHROPIC_API_KEY not set"}
    try:
        import anthropic
        anthropic.Anthropic(api_key=key, timeout=5, max_retries=0).models.retrieve(CLAUDE_MODEL)
    except Exception as ex:
        return {**result, "status": "offline", "detail": str(ex)}
    return {**result, "status": "online", "detail": "API key accepted"}


@app.route("/api/debug/llm-status")
def api_debug_llm_status():
    with ThreadPoolExecutor(max_workers=2) as pool:
        checks = [pool.submit(_check_ollama), pool.submit(_check_claude)]
        return jsonify({"services": [check.result() for check in checks]})


@app.route("/api/tags/suggest-merges", methods=["POST"])
def api_suggest_tag_merges():
    """Ask the local AI to find near-duplicate tags and suggest merges."""
    data = request.json or {}
    model_type = data.get("model_type", "ollama")

    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT theme_tags FROM tracks WHERE theme_tags IS NOT NULL AND theme_tags != ''"
    ).fetchall()
    conn.close()

    counts: dict[str, int] = {}
    for row in rows:
        try:
            for tag in json.loads(row["theme_tags"]):
                counts[tag] = counts.get(tag, 0) + 1
        except Exception:
            pass

    if len(counts) < 2:
        return jsonify({"suggestions": []})

    tag_list = "\n".join(
        f"  {tag} ({count})"
        for tag, count in sorted(counts.items(), key=lambda x: -x[1])
    )

    prompt = (
        "You are a tag deduplication assistant for a music collection app.\n"
        "Here is a list of theme tags with their usage counts:\n\n"
        f"{tag_list}\n\n"
        "Identify tags that are near-duplicates: plurals of the same word, synonyms, or minor spelling variants.\n"
        'Return a JSON array of merge suggestions, each with:\n'
        '  {"keep": "the canonical form to keep", "remove": "the duplicate to eliminate", "reason": "brief explanation"}\n'
        "Only suggest high-confidence merges. Do not suggest merges for conceptually distinct tags.\n"
        "Respond ONLY with a valid JSON array. No markdown, no extra text."
    )

    try:
        if model_type == "claude":
            import anthropic
            key = os.environ.get("ANTHROPIC_API_KEY")
            if not key:
                return jsonify({"error": "ANTHROPIC_API_KEY not set"}), 400
            client = anthropic.Anthropic(api_key=key)
            response = client.messages.create(
                model=CLAUDE_MODEL,
                max_tokens=1024,
                messages=[{"role": "user", "content": prompt}],
            )
            raw = response.content[0].text.strip()
        else:
            from openai import OpenAI as _OpenAI
            ollama_host = os.environ.get("OLLAMA_HOST", "http://localhost:11434")
            ollama_model = os.environ.get("OLLAMA_MODEL", "llama3")
            client = _OpenAI(base_url=f"{ollama_host}/v1", api_key="ollama")
            response = client.chat.completions.create(
                model=ollama_model,
                messages=[{"role": "user", "content": prompt}],
                temperature=0.1,
            )
            raw = response.choices[0].message.content.strip()

        if raw.startswith("```"):
            raw = raw.split("\n", 1)[1]
            raw = raw.rsplit("```", 1)[0]

        suggestions = json.loads(raw.strip())
        return jsonify({"suggestions": suggestions})
    except Exception as ex:
        return jsonify({"error": str(ex)}), 500


@app.route("/api/tags/merge", methods=["POST"])
def api_merge_tags():
    """Replace all occurrences of one tag with another across all tracks."""
    data = request.json or {}
    keep = (data.get("keep") or "").strip()
    remove = (data.get("remove") or "").strip()
    if not keep or not remove:
        return jsonify({"error": "keep and remove are required"}), 400
    if keep == remove:
        return jsonify({"error": "keep and remove must differ"}), 400

    conn = get_connection(DB_PATH)
    rows = conn.execute(
        "SELECT id, theme_tags FROM tracks WHERE theme_tags LIKE ?",
        (f'%"{remove}"%',),
    ).fetchall()

    merged_count = 0
    for row in rows:
        try:
            tags = json.loads(row["theme_tags"])
        except Exception:
            continue
        if remove not in tags:
            continue
        new_tags = [keep if t == remove else t for t in tags]
        # deduplicate while preserving order
        seen: set[str] = set()
        deduped = []
        for t in new_tags:
            if t not in seen:
                seen.add(t)
                deduped.append(t)
        conn.execute(
            "UPDATE tracks SET theme_tags = ? WHERE id = ?",
            (json.dumps(deduped), row["id"]),
        )
        merged_count += 1

    conn.commit()
    conn.close()
    return jsonify({"merged_count": merged_count, "keep": keep, "remove": remove})


@app.route("/api/debug/reset-stuck", methods=["POST"])
def api_debug_reset_stuck():
    conn = get_connection(DB_PATH)
    result = conn.execute(
        "UPDATE tracks SET ai_processed_at = NULL WHERE ai_processed_at IS NOT NULL AND (summary IS NULL OR summary = '')"
    )
    count = result.rowcount
    conn.commit()
    conn.close()
    return jsonify({"reset": count})


@app.route("/api/db/download")
def api_db_download():
    """Download the SQLite database file as a backup."""
    import datetime
    db_path = os.path.abspath(DB_PATH)
    if not os.path.exists(db_path):
        return jsonify({"error": "Database file not found"}), 404
    timestamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    download_name = f"music_backup_{timestamp}.db"
    return send_file(db_path, as_attachment=True, download_name=download_name)


# ──────────────────────────────────────────────

if __name__ == "__main__":
    init_db(DB_PATH)
    hour = os.environ.get("AUTO_UPDATE_HOUR", "").strip()
    if hour.isdigit() and int(hour) < 24:
        Thread(target=_nightly_update, args=(int(hour),), daemon=True).start()
    app.run(host="0.0.0.0", port=5000, debug=False)
