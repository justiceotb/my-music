"""Optional password protection."""
from tests.test_app import client, flask_app  # noqa: F401  (fixtures)


def test_open_without_password(client, monkeypatch):
    monkeypatch.delenv("APP_PASSWORD", raising=False)
    assert client.get("/api/stats").status_code == 200


def test_password_required(client, monkeypatch):
    monkeypatch.setenv("APP_PASSWORD", "test-only-value")
    assert client.get("/healthz").status_code == 200
    assert client.get("/api/stats").status_code == 401
    assert client.get("/api/stats", auth=("x", "wrong")).status_code == 401
    good = ("anyone", "test-only-value")
    assert client.get("/api/stats", auth=good).status_code == 200
    cross = client.post("/api/lists", json={"name": "x"}, auth=good,
                        headers={"Sec-Fetch-Site": "cross-site"})
    assert cross.status_code == 403
