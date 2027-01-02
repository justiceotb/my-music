"""
fetch_singles.py - Search Discogs to find which album tracks were also released
                   as commercial singles, and record the b-side titles.

Only processes tracks on non-single albums (albums whose format does not contain
"Single" — those we already own as singles and are handled by the UI directly).

Resumable: skips tracks where singles_checked_at IS NOT NULL.

Multiple single releases for the same track are supported; each gets its own row
in track_singles.

Usage:
    python fetch_singles.py --token YOUR_DISCOGS_TOKEN
    python fetch_singles.py --token YOUR_DISCOGS_TOKEN --db music.db --batch 20
"""
import argparse
import json
import os
import re
import time
from datetime import datetime, timezone
from itertools import islice

import discogs_client

from db import MEDIA_TYPES, init_db, get_connection, transaction, resolve_track_id
from discogs_api import wait_on_rate_limit
from version import __version__

_ARTIST_SUFFIX = re.compile(r"\s*\(\d+\)\s*$")


def clean_artist(artist: str) -> str:
    """Strip Discogs disambiguation suffixes like 'The Cure (2)'."""
    return _ARTIST_SUFFIX.sub("", artist).strip()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def title_in_release(release_title: str, track_title: str) -> bool:
    """True if track_title matches any segment of a release title.

    Handles common Discogs single title formats:
      - "Heroes / V-2 Schneider"  (A-side / B-side slash notation)
      - "David Bowie - Heroes"    (Artist - Title prefix)
    """
    needle = track_title.strip().lower()
    candidates = re.split(r"\s*/\s*|\s+[-–]\s+", release_title)
    return any(c.strip().lower() == needle for c in candidates) \
        or release_title.strip().lower() == needle


def reset_singles(db_path: str) -> None:
    """Clear singles_checked_at for tracks that have no singles recorded.

    Tracks that were marked checked but found nothing are almost certainly
    victims of the v0.9.0 slice bug — reset them so they get re-processed.
    """
    init_db(db_path)
    with transaction(db_path) as conn:
        conn.execute(
            """
            UPDATE tracks SET singles_checked_at = NULL
            WHERE id NOT IN (SELECT DISTINCT track_id FROM track_singles)
            """
        )
        cleared = conn.execute(
            "SELECT changes()"
        ).fetchone()[0]
    print(f"Cleared {cleared} tracks for re-checking.", flush=True)


def reset_all_singles(db_path: str) -> None:
    """Delete all track_singles data and reset singles_checked_at for every track.

    Use this to re-fetch all singles data from scratch (e.g. after schema changes
    that added new columns like side/aside).
    """
    init_db(db_path)
    with transaction(db_path) as conn:
        conn.execute("DELETE FROM track_singles")
        conn.execute("UPDATE tracks SET singles_checked_at = NULL")
        cleared = conn.execute("SELECT changes()").fetchone()[0]
    print(f"Deleted all singles data and cleared {cleared} tracks for re-fetching.", flush=True)


def _backfill_bside_record(conn, db_path: str, aside_row: dict) -> int:
    """Given an A-side track_singles row, insert records for any B-side tracks
    that exist in our collection but don't yet have a singles entry for this release."""
    bsides_json = aside_row["bsides"]
    if not bsides_json:
        return 0
    bside_titles = json.loads(bsides_json)

    artist_row = conn.execute(
        "SELECT COALESCE(t.artists, a.artists_sort) AS artist "
        "FROM tracks t JOIN albums a ON a.discogs_id = t.album_id "
        "WHERE t.id = ?",
        (aside_row["track_id"],),
    ).fetchone()
    artist = artist_row["artist"] if artist_row else None

    count = 0
    ts = now_iso()
    # Look in each collection separately so a song owned on both gets a record on both.
    for btitle, media in ((b, m) for b in bside_titles for m in MEDIA_TYPES):
        btrack_id = resolve_track_id(conn, btitle, artist, media)
        if btrack_id is None:
            continue
        exists = conn.execute(
            "SELECT 1 FROM track_singles WHERE track_id = ? AND discogs_release_id = ?",
            (btrack_id, aside_row["discogs_release_id"]),
        ).fetchone()
        if exists:
            continue
        with transaction(db_path) as wconn:
            wconn.execute(
                """
                INSERT INTO track_singles
                    (track_id, discogs_release_id, single_title, aside, bsides, side, year, fetched_at)
                VALUES (?, ?, ?, ?, ?, 'B', ?, ?)
                """,
                (
                    btrack_id,
                    aside_row["discogs_release_id"],
                    aside_row["single_title"],
                    aside_row["aside"],
                    aside_row["bsides"],
                    aside_row["year"],
                    ts,
                ),
            )
            wconn.execute(
                "UPDATE tracks SET singles_checked_at = ? WHERE id = ? AND singles_checked_at IS NULL",
                (ts, btrack_id),
            )
        count += 1
    return count


def backfill_bside_singles(db_path: str) -> int:
    """Walk all existing A-side track_singles rows and ensure each B-side that
    exists in our tracks table has a corresponding track_singles record."""
    init_db(db_path)
    conn = get_connection(db_path)
    rows = conn.execute(
        "SELECT id, track_id, discogs_release_id, single_title, aside, bsides, side, year "
        "FROM track_singles WHERE side = 'A' AND bsides IS NOT NULL"
    ).fetchall()
    total = 0
    for row in rows:
        total += _backfill_bside_record(conn, db_path, dict(row))
    conn.close()
    return total


def fetch_singles(token: str, db_path: str, batch_size: int) -> None:
    init_db(db_path)

    d = wait_on_rate_limit(discogs_client.Client(f"MusicEnrich/{__version__}", user_token=token))
    try:
        me = d.identity()
    except Exception as ex:
        raise SystemExit(f"Discogs auth failed: {ex}")

    print(f"Authenticated as {me.name}. Searching for singles…", flush=True)

    conn = get_connection(db_path)
    # Take the list once: a track whose search fails stays unchecked and must not be re-picked.
    rows = conn.execute(
        """
        SELECT t.id, t.title, t.artists, a.artists_sort
        FROM tracks t
        JOIN albums a ON a.discogs_id = t.album_id
        WHERE a.format NOT LIKE '%Single%'
          AND t.singles_checked_at IS NULL
        ORDER BY t.id
        """
    ).fetchall()
    conn.close()
    total = len(rows)
    print(f"{total} tracks to check", flush=True)

    track_num = 0
    total_found = 0
    total_none = 0
    consecutive = 0

    for start in range(0, total, batch_size):
        for row in rows[start:start + batch_size]:
            track_num += 1
            track_id = row["id"]
            title = row["title"]
            artist = clean_artist(row["artists"] or row["artists_sort"] or "")

            singles_found = 0
            try:
                results = d.search(title, type="release", format="Single", artist=artist)
                time.sleep(1.0)

                for result in islice(results, 5):
                    if not title_in_release(result.title, title):
                        continue
                    try:
                        release = d.release(result.id)
                        time.sleep(1.0)
                        tracklist = release.tracklist
                        track_side = None
                        aside = None
                        bsides = []
                        for tr in tracklist:
                            pos = (tr.position or "").upper()
                            tr_lower = tr.title.strip().lower()
                            title_lower = title.strip().lower()
                            if pos.startswith("A"):
                                if aside is None:
                                    aside = tr.title
                                if tr_lower == title_lower:
                                    track_side = "A"
                            elif pos.startswith("B"):
                                bsides.append(tr.title)
                                if tr_lower == title_lower:
                                    track_side = "B"
                        bsides_json = json.dumps(bsides)
                        inserted_at = now_iso()
                        with transaction(db_path) as wconn:
                            wconn.execute(
                                """
                                INSERT INTO track_singles
                                    (track_id, discogs_release_id, single_title,
                                     aside, bsides, side, year, fetched_at)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                                """,
                                (
                                    track_id,
                                    release.id,
                                    release.title,
                                    aside,
                                    bsides_json,
                                    track_side,
                                    release.year,
                                    inserted_at,
                                ),
                            )
                        if track_side == "A" and bsides:
                            read_conn = get_connection(db_path)
                            _backfill_bside_record(read_conn, db_path, {
                                "track_id": track_id,
                                "discogs_release_id": release.id,
                                "single_title": release.title,
                                "aside": aside,
                                "bsides": bsides_json,
                                "year": release.year,
                            })
                            read_conn.close()
                        singles_found += 1
                    except Exception as ex:
                        print(f"  ! Error fetching release {result.id}: {ex}", flush=True)

                consecutive = 0
            except Exception as ex:
                print(f"  ! Search error for {artist} - {title}: {ex}", flush=True)
                consecutive += 1
                if consecutive >= 5:
                    raise SystemExit("Stopping after 5 search errors in a row - is Discogs reachable?")
                continue  # leave unchecked so the next run retries it

            with transaction(db_path) as wconn:
                wconn.execute(
                    "UPDATE tracks SET singles_checked_at = ? WHERE id = ?",
                    (now_iso(), track_id),
                )

            if singles_found:
                total_found += 1
                print(f"  [{track_num}/{total}] ✓ {artist} - {title} ({singles_found} single(s))", flush=True)
            else:
                total_none += 1
                print(f"  [{track_num}/{total}] – {artist} - {title}", flush=True)

    print(f"\nDone. Found singles for: {total_found}, none found: {total_none}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Search Discogs to find which album tracks were released as singles"
    )
    parser.add_argument("--token", default=os.environ.get("DISCOGS_TOKEN"),
                        help="Discogs user token (or set DISCOGS_TOKEN env var)")
    parser.add_argument("--db", default="music.db", help="SQLite database path")
    parser.add_argument("--batch", type=int, default=20,
                        help="Tracks per batch (default 20; Discogs rate limits apply)")
    parser.add_argument("--reset", action="store_true",
                        help="Clear singles_checked_at for tracks with no singles found, then exit")
    parser.add_argument("--reset-all", action="store_true",
                        help="Delete ALL singles data and reset every track for re-fetching, then exit")
    parser.add_argument("--backfill-bsides", action="store_true",
                        help="Scan existing A-side records and create B-side track_singles entries for matching tracks, then exit")
    args = parser.parse_args()

    if args.reset_all:
        reset_all_singles(args.db)
        return

    if args.reset:
        reset_singles(args.db)
        return

    if args.backfill_bsides:
        n = backfill_bside_singles(args.db)
        print(f"Backfilled {n} B-side track_singles record(s).", flush=True)
        return

    if not args.token:
        raise SystemExit("Discogs token required: --token or DISCOGS_TOKEN env var")

    fetch_singles(args.token, args.db, args.batch)


if __name__ == "__main__":
    main()
