"""Vinyl and CD collections are separate views over the same tables."""
import pytest

from db import get_connection, media_clause, resolve_track_id
from tests.test_app import app_module, client, flask_app  # noqa: F401  (fixtures)


def _add(db_path, discogs_id, fmt, title="So What"):
    conn = get_connection(db_path)
    conn.execute(
        "INSERT INTO albums (discogs_id, title, year, artists_sort, styles, format, notes, imported_at) "
        "VALUES (?, 'X', 2000, 'Davis, Miles', '', ?, '', 'now')", (discogs_id, fmt))
    cur = conn.execute(
        "INSERT INTO tracks (album_id, position, title, artists, theme_tags) "
        "VALUES (?, '1', ?, 'Miles Davis', ?)", (discogs_id, title, '["cdonly"]'))
    conn.commit()
    conn.close()
    return cur.lastrowid


@pytest.mark.parametrize("fmt, vinyl, cd", [
    ("Vinyl LP Album", True, False),
    ("CD Album", False, True),
    ("CDr Single", False, True),
    ("SACD Hybrid", False, True),
    ("Vinyl LP CD Album", True, True),
    ("Cassette Album", True, False),
    ("", True, False),
    (None, True, False),
])
def test_media_classification(tmp_db, fmt, vinyl, cd):
    _add(tmp_db, 10, fmt)
    conn = get_connection(tmp_db)
    for media, expected in (("vinyl", vinyl), ("cd", cd)):
        n = conn.execute(f"SELECT COUNT(*) FROM albums a WHERE {media_clause(media)}").fetchone()[0]
        assert n == int(expected), media
    conn.close()


def test_api_never_mixes_media(client, seeded_db):
    cd_track = _add(seeded_db, 10, "CD Album")

    assert client.get("/api/stats").get_json()["albums"] == 2
    assert client.get("/api/stats?media=cd").get_json()["albums"] == 1
    assert [a["discogs_id"] for a in client.get("/api/albums?media=cd").get_json()] == [10]
    assert client.get("/api/tracks?media=vinyl").get_json()["total"] == 3
    assert client.get("/api/tracks?media=cd").get_json()["total"] == 1
    assert "cdonly" not in [t["tag"] for t in client.get("/api/tags").get_json()]
    assert [t["tag"] for t in client.get("/api/tags?media=cd").get_json()] == ["cdonly"]

    list_id = client.post("/api/lists", json={"name": "L"}).get_json()["id"]
    client.post(f"/api/lists/{list_id}/tracks/{cd_track}")
    assert client.get("/api/lists").get_json()[0]["track_count"] == 0
    assert client.get("/api/lists?media=cd").get_json()[0]["track_count"] == 1
    assert client.get(f"/api/lists/{list_id}/tracks").get_json() == []
    assert len(client.get(f"/api/lists/{list_id}/tracks?media=cd").get_json()) == 1


def test_resolve_track_id_stays_in_media(seeded_db):
    cd_track = _add(seeded_db, 10, "CD Album")
    conn = get_connection(seeded_db)
    assert resolve_track_id(conn, "So What", "Miles Davis", "cd") == cd_track
    assert resolve_track_id(conn, "So What", "Miles Davis", "vinyl") != cd_track
    conn.close()


def test_health_counts_each_media(client, seeded_db):
    _add(seeded_db, 10, "CD Album")
    _add(seeded_db, 11, "Vinyl LP CD Album")

    health = client.get("/api/debug/health").get_json()
    assert [health[m]["total_albums"] for m in ("all", "vinyl", "cd")] == [4, 3, 2]
    assert [health[m]["total_tracks"] for m in ("all", "vinyl", "cd")] == [5, 4, 2]
    assert health["cd"]["with_tags"] == 2
    assert health["cd"]["pending_lyrics"] == 2
    assert health["cd"]["with_summary"] == 0
