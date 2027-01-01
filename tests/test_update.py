"""The one-button update, its safeguards, and removed-record handling."""
import sys
from datetime import datetime
from importlib.util import find_spec
from unittest.mock import MagicMock, patch

if find_spec("syncedlyrics") is None:  # network client, never called in these tests
    for name in ("syncedlyrics", "syncedlyrics.providers", "syncedlyrics.providers.base"):
        sys.modules.setdefault(name, MagicMock())

from db import get_connection
from fetch_lyrics_synced import fetch_lyrics
from import_discogs import import_collection
from tests.test_app import app_module, client, flask_app  # noqa: F401  (fixtures)
from update_library import update_library


def _discogs(MockClient, items):
    me = MagicMock()
    me.collection_folders[0].releases = items
    MockClient.return_value.identity.return_value = me


def _item(rid, tracklist):
    item = MagicMock()
    item.release.id = rid
    item.release.title = f"R{rid}"
    item.release.year = 2000
    item.release.artists_sort = "X"
    item.release.styles = []
    item.release.formats = []
    item.notes = []
    type(item.release).tracklist = property(lambda self: tracklist())
    return item


def _ids(db, sql):
    conn = get_connection(db)
    out = [r[0] for r in conn.execute(sql)]
    conn.close()
    return out


@patch("update_library.fetch_singles")
@patch("update_library.summarise", side_effect=SystemExit("model down"))
@patch("update_library.fetch_lyrics")
@patch("update_library.import_collection")
def test_failed_stage_does_not_stop_the_rest(imp, lyr, summ, singles):
    assert update_library("t", "x.db") == ["Summaries"]
    singles.assert_called_once()


@patch("fetch_lyrics_synced.time.sleep")
@patch("fetch_lyrics_synced.search", return_value=None)
def test_retry_failed_terminates(search, _sleep, seeded_db):
    conn = get_connection(seeded_db)
    conn.execute("UPDATE tracks SET lyrics_source = 'not_found'")
    conn.commit()
    conn.close()
    fetch_lyrics(seeded_db, 2, retry_failed=True)
    assert search.call_count == 3


@patch("import_discogs.time.sleep")
@patch("import_discogs.discogs_client.Client")
def test_failed_tracklist_is_not_saved(MockClient, _sleep, tmp_db):
    def boom():
        raise RuntimeError("429")
    _discogs(MockClient, [_item(5, boom)])
    import_collection("t", tmp_db)
    assert _ids(tmp_db, "SELECT discogs_id FROM albums") == []


@patch("import_discogs.time.sleep")
@patch("import_discogs.discogs_client.Client")
def test_missing_albums_are_flagged_then_deleted_on_request(MockClient, _sleep, client, seeded_db):
    _discogs(MockClient, [_item(1, list)])
    import_collection("t", seeded_db)
    assert _ids(seeded_db, "SELECT discogs_id FROM albums WHERE removed_at IS NOT NULL") == [2]
    assert [a["discogs_id"] for a in client.get("/api/removed").get_json()] == [2]
    assert client.delete("/api/removed/1").status_code == 404
    assert client.delete("/api/removed/2").status_code == 200
    assert _ids(seeded_db, "SELECT discogs_id FROM albums") == [1]
    assert _ids(seeded_db, "SELECT id FROM tracks WHERE album_id = 2") == []


@patch("import_discogs.time.sleep")
@patch("import_discogs.discogs_client.Client")
def test_empty_listing_flags_nothing(MockClient, _sleep, seeded_db):
    _discogs(MockClient, [])
    import_collection("t", seeded_db)
    assert _ids(seeded_db, "SELECT discogs_id FROM albums WHERE removed_at IS NOT NULL") == []


def test_second_library_job_is_refused(client, app_module):
    app_module._jobs["update"] = {"status": "running", "output": ""}
    assert client.get("/api/jobs/active").get_json() == {"job_id": "update"}
    assert client.post("/api/fetch-lyrics", json={}).status_code == 409


def test_seconds_until(app_module):
    assert app_module._seconds_until(3, datetime(2027, 1, 1, 2, 0)) == 3600
    assert app_module._seconds_until(3, datetime(2027, 1, 1, 3, 0)) == 86400
