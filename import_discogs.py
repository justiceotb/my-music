"""
import_discogs.py - Pull vinyl collection from Discogs into music.db.

Usage:
    python import_discogs.py --token YOUR_DISCOGS_TOKEN
    python import_discogs.py --token YOUR_DISCOGS_TOKEN --db music.db

Incremental: albums already in the DB (by discogs_id) are not downloaded again,
so running this again only adds new releases. Albums no longer in the collection
are flagged (removed_at) for the user to review; nothing is deleted here.
"""
import argparse
import os
import re
import time
from datetime import datetime, timezone

import discogs_client

from version import __version__

from db import init_db, set_album_styles, transaction
from discogs_api import wait_on_rate_limit


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _data(obj) -> dict:
    """The raw JSON behind a discogs_client object, without triggering a fetch."""
    data = getattr(obj, "data", None)
    return data if isinstance(data, dict) else {}


def artist_name(artists) -> str:
    """Display name from a Discogs JSON artist list, without "(2)"-style suffixes.

    discogs_client has no artists_sort attribute, so the name comes from the raw data.
    """
    name = ""
    joiner = ""
    for artist in artists or []:
        part = re.sub(r"\s*\(\d+\)$", "", (artist.get("name") or "").strip())
        if not part:
            continue
        if name:
            name += ", " if joiner in ("", ",") else f" {joiner} "
        name += part
        joiner = (artist.get("join") or "").strip()
    return name


def backfill_artist(conn, rid: int, artist: str) -> None:
    """Fill in a missing artist, and redo whatever was looked up without it.

    A track with no artist was imported that way, so its lyrics and singles may
    have been searched by title alone and belong to somebody else's song.
    """
    if not artist:
        return
    conn.execute(
        "UPDATE albums SET artists_sort = ? WHERE discogs_id = ? AND COALESCE(artists_sort, '') = ''",
        (artist, rid),
    )
    blank = "album_id = ? AND COALESCE(artists, '') = ''"
    conn.execute(
        f"DELETE FROM track_singles WHERE track_id IN (SELECT id FROM tracks WHERE {blank})", (rid,)
    )
    conn.execute(
        f"""UPDATE tracks
            SET artists = ?, lyrics = NULL, lyrics_fetched_at = NULL, lyrics_source = NULL,
                summary = NULL, summary_casual = NULL, theme_tags = NULL,
                ai_processed_at = NULL, singles_checked_at = NULL
            WHERE {blank}""",
        (artist, rid),
    )


def refresh_album(conn, rid: int, item) -> None:
    """Update an existing album from the collection listing (no per-release request)."""
    info = _data(item.release)
    set_album_styles(conn, rid, info.get("styles"), info.get("genres"))
    conn.execute(
        """UPDATE albums
           SET cover_url  = COALESCE(NULLIF(?, ''), cover_url),
               date_added = COALESCE(NULLIF(?, ''), date_added),
               removed_at = NULL
           WHERE discogs_id = ?""",
        (info.get("cover_image"), _data(item).get("date_added"), rid),
    )
    backfill_artist(conn, rid, artist_name(info.get("artists")))


def add_tracks(conn, rid: int, release, artists_sort) -> int:
    added = 0
    for track in release.tracklist:
        track_artists = " ".join(a.name for a in track.artists).strip()
        conn.execute(
            "INSERT INTO tracks (album_id, position, title, artists) VALUES (?, ?, ?, ?)",
            (rid, track.position, track.title, track_artists or artists_sort or None),
        )
        added += 1
    return added


def flag_removed(db_path: str, present: set) -> int:
    """Flag albums missing from a complete collection listing."""
    if not present:  # an empty listing is more likely a fault than an emptied collection
        return 0
    with transaction(db_path) as conn:
        gone = [r[0] for r in conn.execute("SELECT discogs_id FROM albums") if r[0] not in present]
        conn.executemany(
            "UPDATE albums SET removed_at = ? WHERE discogs_id = ? AND removed_at IS NULL",
            [(now_iso(), rid) for rid in gone],
        )
    return len(gone)


def import_collection(token: str, db_path: str) -> None:
    init_db(db_path)

    d = wait_on_rate_limit(discogs_client.Client("MusicEnrich/1.0", user_token=token))
    try:
        me = d.identity()
    except Exception as ex:
        raise SystemExit(f"Discogs auth failed: {ex}")

    print(f"Authenticated as {me.name}. Fetching collection…")

    albums_added = 0
    albums_skipped = 0
    tracks_added = 0
    seen_release_ids: set[int] = set()

    # Load existing album IDs so we can skip efficiently
    from db import get_connection
    with get_connection(db_path) as conn:
        existing = {row[0] for row in conn.execute("SELECT discogs_id FROM albums")}
        # Albums saved without tracks by an earlier failed fetch get another try.
        trackless = {row[0] for row in conn.execute(
            "SELECT discogs_id FROM albums a "
            "WHERE NOT EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = a.discogs_id)"
        )}

    releases = me.collection_folders[0].releases
    try:
        releases.per_page = 100  # Discogs maximum: fewer listing requests
    except AttributeError:
        pass

    for release in releases:
        rid = release.release.id

        # Skip duplicates within the same Discogs collection response
        if rid in seen_release_ids:
            continue
        seen_release_ids.add(rid)

        if rid in existing:
            with transaction(db_path) as conn:
                refresh_album(conn, rid, release)
            if rid in trackless:
                time.sleep(1.0)
                try:
                    with transaction(db_path) as conn:
                        artists_sort = conn.execute(
                            "SELECT artists_sort FROM albums WHERE discogs_id = ?", (rid,)
                        ).fetchone()[0]
                        tracks_added += add_tracks(conn, rid, release.release, artists_sort)
                except Exception as ex:
                    print(f"  [retry next sync] tracklist for release {rid}: {ex}", flush=True)
            albums_skipped += 1
            continue

        time.sleep(1.0)  # only new releases need an extra request to Discogs
        print(f"  + {release.release.title} ({release.release.year})", flush=True)

        try:
            # Build format string
            discogs_format = ""
            for fmt in release.release.formats:
                name = fmt.get("name", "")
                descs = " ".join(fmt.get("descriptions", []))
                discogs_format = f"{discogs_format} {name} {descs}".strip()

            try:
                notes = release.notes[2]["value"]
            except Exception:
                notes = ""

            artists_sort = artist_name(_data(release.release).get("artists"))

            styles = " ".join(release.release.styles) if release.release.styles else ""

            with transaction(db_path) as conn:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO albums
                        (discogs_id, title, year, artists_sort, styles, format, notes, imported_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (rid, release.release.title, release.release.year,
                     artists_sort, styles, discogs_format, notes, now_iso()),
                )

                set_album_styles(
                    conn, rid, list(release.release.styles or []),
                    _data(release.release).get("genres"),
                )
                refresh_album(conn, rid, release)

                # A failure here rolls the album back, so the next sync fetches it again.
                tracks_added += add_tracks(conn, rid, release.release, artists_sort)

            albums_added += 1
        except Exception as ex:
            print(f"  [skip] release {rid} - {ex}", flush=True)
            continue

    removed = flag_removed(db_path, seen_release_ids)
    if removed:
        print(f"{removed} album(s) are no longer in your Discogs collection - review them in Maintenance.")

    print(
        f"\nDone. Albums added: {albums_added}, skipped: {albums_skipped}, "
        f"tracks added: {tracks_added}"
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Import Discogs vinyl collection into music.db"
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("DISCOGS_TOKEN"),
        required=not os.environ.get("DISCOGS_TOKEN"),
        help="Discogs API user token (or set DISCOGS_TOKEN env var)",
    )
    parser.add_argument("--db", default="music.db", help="SQLite database path")
    args = parser.parse_args()

    import_collection(args.token, args.db)


if __name__ == "__main__":
    main()
