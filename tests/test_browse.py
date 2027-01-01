"""Album browsing and combined filters."""
from db import get_connection
from tests.test_app import client, flask_app  # noqa: F401  (fixtures)


def _ids(client, query):
    return [a["discogs_id"] for a in client.get(f"/api/albums?{query}").get_json()]


def test_filters_combine(client):
    assert _ids(client, "decade=1960") == [1]
    assert _ids(client, "format=LP&decade=1950") == [2]
    assert _ids(client, "q=Something") == [1]
    assert _ids(client, "tag=jazz&decade=1960") == []
    assert _ids(client, "q=beatles&filter=has_lyrics") == [1]
    assert client.get("/api/tracks?decade=1960").get_json()["total"] == 2


def test_facets_and_album_detail(client, seeded_db):
    facets = client.get("/api/facets").get_json()
    assert facets["decades"] == [{"name": 1950, "count": 1}, {"name": 1960, "count": 1}]
    assert facets["formats"] == [{"name": "LP", "count": 2}]
    album = client.get("/api/albums/1").get_json()
    assert [t["position"] for t in album["tracks"]] == ["A1", "B1"]
    assert client.get("/api/albums/999").status_code == 404
