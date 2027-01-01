"""Styles are stored individually and can be filtered on."""
from unittest.mock import MagicMock, patch

from db import get_connection, set_album_styles
from import_discogs import import_collection
from tests.test_app import client, flask_app  # noqa: F401  (fixtures)


def _tag(db_path, album_id, styles):
    conn = get_connection(db_path)
    set_album_styles(conn, album_id, styles)
    conn.commit()
    conn.close()


def test_styles_filter(client, seeded_db):
    _tag(seeded_db, 1, ["Art Rock", "Pop Rock"])
    _tag(seeded_db, 2, ["Modal"])
    names = {s["name"] for s in client.get("/api/styles").get_json()}
    assert names == {"Art Rock", "Pop Rock", "Modal"}
    assert client.get("/api/tracks?style=Art+Rock").get_json()["total"] == 2
    assert client.get("/api/tracks?style=Art+Rock&style=Modal").get_json()["total"] == 3
    assert [a["discogs_id"] for a in client.get("/api/albums?style=Modal").get_json()] == [2]
    assert client.get("/api/styles?media=cd").get_json() == []


@patch("import_discogs.time.sleep")
@patch("import_discogs.discogs_client.Client")
def test_sync_backfills_existing_albums_without_waiting(MockClient, mock_sleep, seeded_db):
    item = MagicMock()
    item.data = {"date_added": "2026-01-02T03:04:05"}
    item.release.id = 1
    item.release.data = {"styles": ["New Wave", "Synth-pop"], "genres": ["Electronic"], "cover_image": "http://x/c.jpg"}
    me = MagicMock()
    me.collection_folders[0].releases = [item]
    MockClient.return_value.identity.return_value = me

    import_collection("t", seeded_db)

    conn = get_connection(seeded_db)
    rows = conn.execute("SELECT kind, name FROM album_styles WHERE album_id = 1").fetchall()
    album = conn.execute("SELECT cover_url, date_added FROM albums WHERE discogs_id = 1").fetchone()
    conn.close()
    assert {tuple(r) for r in rows} == {("style", "New Wave"), ("style", "Synth-pop"), ("genre", "Electronic")}
    assert tuple(album) == ("http://x/c.jpg", "2026-01-02T03:04:05")
    mock_sleep.assert_not_called()
