# My Music Meaning — v0.17.3

A local, searchable database of vinyl records and CDs enriched with lyrics and AI-generated thematic summaries. Built with Python, SQLite, Flask, and Docker.

## Features

- Imports your Discogs collection into a SQLite database (incremental - safe to re-run)
- Waits a minute and retries when Discogs rate-limits a request, instead of failing the update
- Fills in missing artists on the next update, and clears the lyrics, summaries and singles of those tracks so they are looked up again with the right artist
- **Browse by album**: a cover-art grid that opens into each record's tracks by side (or disc), plus Songs and Lists views
- **Combined filters**: search, style (several at once), decade, format, tag and status can be used together, each shown as a removable pill. The page address records the view and filters, so reload, Back and bookmarks work. Discogs styles and genres are stored one per row; run an update once after upgrading to load styles and covers for records you already have
- **Optional password**: set `APP_PASSWORD` and the browser asks for it (any username). Without it the app is open to anyone who can reach it. Use HTTPS if it is reachable from outside your network, since Basic authentication does not encrypt the password itself
- **Update library**: one button imports new records, fetches lyrics, summarises (Ollama) and finds singles, with stage and progress; only one library job runs at a time. Set `AUTO_UPDATE_HOUR` (0-23, UTC in Docker) to run it daily
- **Removed records**: records that have left your Discogs collection are listed in Maintenance and deleted only when you confirm
- **Recently added** sort, based on the date each record joined your collection
- **Phone-friendly layout**: a one-row header on phones and one button size across the app
- **Separate Vinyl and CD views**: a switch in the header shows one collection at a time, including its albums, tracks, tags, counts and list contents; the choice is remembered in the browser. A release is a CD when its Discogs format includes CD, CDr or SACD; everything else is under Vinyl, and mixed vinyl + CD releases appear in both
- Fetches lyrics via syncedlyrics (lrclib, netease) for every track — no API token required; lrclib timeout increased to 30s
- Generates 3–5 sentence thematic summaries and tag lists (e.g. `["longing", "travel", "alcohol"]`) using a local Ollama LLM or Claude
- **Custom Lists**: create named song lists to curate tracks you want to hear or find on vinyl; add songs via the "+ List" popover on any track card or in the detail modal; list view shows each song with album name, sortable by added order / song title / album; inline rename and delete with confirmation; "in list" badge on track cards
- Tag themes: AI groups ~1300 individual tags into ~20–30 broad themes (Mood, Instrumentation, Era, etc.); a dropdown above the tag cloud filters to tags in a selected theme
- Tag Review & Merge tool in Debug view: asks the local AI (Ollama or Claude) to identify near-duplicate tags (plurals, synonyms, spelling variants) and lets you merge them in one click
- Singles tracking: `fetch_singles.py` searches Discogs for single releases of album tracks and records whether each track was the **A-side or B-side** of the single, along with the flip-side title; when an A-side is found, any matching B-side tracks in the collection are automatically given their own singles record; track cards display "A-side single" or "B-side single" badges; the track detail modal shows each single release with a clickable link to the flip-side track if it exists in the collection; duplicate single entries (same A-side, B-sides, and year across multiple pressings) are deduplicated in display; use `--reset` to re-check tracks with no singles found, `--reset-all` to wipe and re-fetch everything (useful after schema upgrades), or `--backfill-bsides` to retroactively create B-side records from existing A-side data
- Per-track "Fetch Lyrics" and "Summarise" buttons in the track detail modal
- Song list shows current page and total pages with First/Last/±10 jump buttons
- All background tasks (sync, lyrics, summarise) are triggerable from the UI; Discogs artist disambiguation suffixes (e.g. "Alice Cooper (2)") are stripped before lyric searches
- Debug & Maintenance page with database health stats, an LLM service check and per-script run buttons

## Project Structure

```
my-music/
├── db.py                 # Shared DB helpers (schema, connection, transactions)
├── discogs_api.py        # Waits and retries when Discogs rate-limits a request
├── import_discogs.py     # Discogs → SQLite importer
├── update_library.py     # Import, lyrics, summaries and singles in one run
├── fetch_lyrics_synced.py  # syncedlyrics fetcher - lrclib/netease, no token required
├── fetch_singles.py      # Discogs single-release finder — records b-sides for album tracks
├── summarise.py          # AI thematic summariser (Ollama or Claude)
├── group_tags.py         # AI tag grouper — assigns tags to broad themes
├── app.py                # Flask web UI + REST API
├── templates/index.html  # Responsive single-page UI (Pico CSS)
├── static/app.js         # UI logic
├── static/app.css        # Styles
├── version.py            # Single source of truth for semver (imported by all modules)
├── tests/                # Local pytest suite (no Docker, no real tokens)
│   ├── conftest.py       # Shared fixtures (tmp_db, seeded_db)
│   ├── test_db.py
│   ├── test_fetch_lyrics.py
│   ├── test_summarise.py
│   ├── test_import_discogs.py
│   ├── test_enrich_discogs.py
│   └── test_app.py
├── requirements-dev.txt  # pytest + pytest-mock (dev only)
├── Dockerfile
├── docker-compose.yml
├── requirements.txt
└── .env.example
```

## Database Schema

```sql
albums (discogs_id, title, year, artists_sort, styles, format, notes, imported_at, cover_url, date_added)

album_styles (album_id, kind, name)   -- one row per Discogs "style" or "genre"

tracks (id, album_id, position, title, artists,
        lyrics, lyrics_fetched_at, lyrics_source,   -- "syncedlyrics"|"lyrics_ovh"|"genius" (found) | "not_found" | "error" | NULL (unprocessed)
        summary, theme_tags,                         -- JSON array e.g. '["longing","travel"]'
        ai_processed_at)

tag_themes (tag, theme)  -- maps each tag to a broad AI-generated theme category

track_singles (id, track_id, discogs_release_id, single_title, bsides, year, fetched_at)
              -- one row per single release found for an album track; bsides is a JSON array

lists (id, name, created_at)
      -- user-created curated song lists

list_tracks (list_id, track_id, position, added_at)
            -- songs in each list; position supports future manual ordering
```

## Running tests locally

The test suite runs entirely without Docker, live APIs, or real tokens. All external services (Discogs, lyrics.ovh, Ollama, Claude) are mocked.

### Setup

**Option A - uv (recommended if you already have uv):**
```bash
uv venv
uv pip install -r requirements.txt -r requirements-dev.txt
.venv/Scripts/pytest tests/ -v      # Windows
# or
.venv/bin/pytest tests/ -v          # macOS/Linux
```

**Option B - standard pip:**
```bash
pip install -r requirements.txt -r requirements-dev.txt
pytest tests/ -v
```


## Quickstart (local)

```bash
pip install -r requirements.txt

# 1. Import your Discogs collection
python import_discogs.py --token YOUR_DISCOGS_TOKEN

# 2. Fetch lyrics (no token required)
python fetch_lyrics_synced.py

# 3. Summarise tracks that have lyrics (needs Ollama running locally)
python summarise.py

# 4. Open the UI
python app.py   # → http://localhost:5000
```

## Quickstart (Docker / Portainer)

```bash
cp .env.example .env   # fill in your tokens
docker compose up -d   # → http://localhost:5000
```

This stack uses an external Docker network named `proxy`. If that network does not already exist, create it before starting the stack:

```bash
docker network create proxy
```

The database is stored in `./data/music.db` on the host - created automatically on first run and persisted across container rebuilds.

> **Migrating from a previous install?** If you have an existing `./music.db` file, move it before restarting:
> ```bash
> mkdir -p data && mv music.db data/music.db
> ```

Point Portainer at `docker-compose.yml` and stack it from there.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `DISCOGS_TOKEN` | Yes (for sync) | Discogs user token - [get one here](https://www.discogs.com/settings/developers) |
| `ANTHROPIC_API_KEY` | Claude mode only | Anthropic API key |
| `OLLAMA_HOST` | No | Ollama URL (default `http://host.docker.internal:11434`) |
| `OLLAMA_MODEL` | No | Ollama model name (default `llama3`) |
| `AUTO_UPDATE_HOUR` | No | Hour (0-23, UTC in Docker) for a daily library update; unset turns it off |
| `APP_PASSWORD` | No | Password required to use the app; unset means no login |
| `DB_PATH` | No | SQLite path inside container (default `music.db`; Docker uses `/app/data/music.db`) |
| `TUNNEL_TOKEN` | Cloudflare only | Cloudflare Tunnel token; only used if the optional `cloudflared` service is enabled in `docker-compose.yml` |

## Script Reference

### `import_discogs.py`

Pulls your entire Discogs collection into `music.db`. Albums already present are not re-downloaded, but their styles, genres, cover and date-added are refreshed from the collection listing - safe to re-run after adding new records. Blank album and track artists are filled from the same listing; tracks that had none have their lyrics, summaries and singles cleared so the later stages look them up again.

```bash
python import_discogs.py --token TOKEN [--db music.db]
# or: DISCOGS_TOKEN=... python import_discogs.py
```

### `fetch_lyrics_ovh.py`

Fetches lyrics from [lyrics.ovh](https://github.com/NTag/lyrics.ovh) for all tracks where `lyrics_fetched_at IS NULL`. No API token required. Commits after every batch - fully resumable if interrupted.

```bash
python fetch_lyrics_ovh.py [--batch 50] [--db music.db]

# Ad-hoc lookup - no DB required, prints lyrics to stdout:
python fetch_lyrics_ovh.py --artist "Pink Floyd" --title "Comfortably Numb"
```

### `summarise.py`

Generates a thematic summary, tag list, and casual one-liner for every track that has lyrics but no AI summary yet. Resumable. Commits each track immediately after write (not end-of-batch), and strips markdown fences from model responses that ignore the JSON-only instruction.

Each track gets three AI-generated fields:
- `summary` — 3–5 sentence thematic analysis
- `theme_tags` — list of short tag strings
- `summary_casual` — one sentence how an 18-year-old would describe the song to a friend

```bash
# Ollama (default)
python summarise.py [--ollama-model llama3] [--ollama-host http://localhost:11434]

# Claude Haiku
ANTHROPIC_API_KEY=sk-ant-... python summarise.py --model-type claude

# Options
python summarise.py --batch 20 --db music.db

# Backfill casual line for tracks that already have a summary
python summarise.py --backfill-casual
```

### `group_tags.py`

Groups all distinct theme tags into broad AI-generated categories (Mood, Instrumentation, Era, etc.) and stores the mapping in `tag_themes`. Run after `summarise.py` has processed your tracks. Safe to re-run — existing assignments are replaced.

```bash
# Ollama (default)
python group_tags.py

# Claude Haiku
ANTHROPIC_API_KEY=sk-ant-... python group_tags.py --model-type claude

# Options
python group_tags.py --db music.db --chunk 200  # chunk for smaller-context models
```

The theme dropdown in the sidebar Tags panel becomes active once this has run. Selecting a theme narrows the tag cloud to only that theme's tags; clicking a tag still filters tracks normally.

### `enrich_discogs.py`

Back-fills missing album fields (`artists_sort`, `year`, `styles`, `format`) for albums already in the DB. Queries each album's Discogs release page and writes any newly found data. Falls back to building the artist name from the `artists` list when `artists_sort` is absent - which covers a large number of releases where Discogs only populates individual artist objects, not the sort field.

```bash
python enrich_discogs.py --token TOKEN [--db music.db]
# or: DISCOGS_TOKEN=... python enrich_discogs.py
```

### `all-songs.py` (original)

Exports your Discogs collection to an Excel spreadsheet.

```bash
python all-songs.py --token TOKEN [--file tracks.xlsx]
```

## Web UI

Open `http://localhost:5000` after starting the app.

- **Vinyl / CD switch** - choose which collection to view. After adding CDs on Discogs, run *Sync Discogs* to import them. Background actions and the Debug page cover both collections. Data endpoints accept `?media=vinyl` (default) or `?media=cd`

- **Albums / Songs / Lists tabs** - albums is the home view; click a cover for its tracks, click a track for summary, tags and lyrics
- **Filters** - search plus Style, Decade, Format, Themes and tags, and More (lyrics and singles status)
- **Themes and tags** - on a wide screen, themes (after `group_tags.py`) are listed beside their tags; search covers every theme, and several selected tags match any of them
- **Update library** - imports and processes new records; progress is shown in a banner with a **Stop** button
- **Maintenance ⚙** - whether Ollama and Claude are online (with the configured model available), database health (Vinyl, CD and All side by side; a mixed vinyl + CD release counts in both columns, so they can add up to more than All), records removed from Discogs, individual job buttons, tag merging and a database backup

## Cloudflare Tunnel (optional external access)

The `cloudflared` service is currently commented out in `docker-compose.yml`. To enable a Cloudflare Tunnel, uncomment that service block, set `TUNNEL_TOKEN` in your `.env` file, and redeploy:

```bash
# .env
TUNNEL_TOKEN=your_token_here

docker compose up -d
```

Because the tunnel is opt-in, external access is disabled by default. Apply a Zero Trust access policy in the Cloudflare dashboard (e.g. email OTP) to restrict who can reach the UI externally.

## Container Logs (Portainer)

All background job output (Discogs sync, lyrics fetch, summarise) is teed to the container's stdout so it appears in Portainer's log view in real time. Log lines are prefixed with the job ID, e.g. `[lyrics] 2026-01-01T00:00:00Z [DEBUG] …`.
