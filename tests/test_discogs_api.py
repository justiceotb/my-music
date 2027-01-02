from unittest.mock import patch

import discogs_client
import pytest
from discogs_client.exceptions import HTTPError

from discogs_api import RATE_LIMIT_RETRIES, wait_on_rate_limit

LIMITED = (b'{"message": "You are making requests too quickly."}', 429)
OK = (b'{"id": 1}', 200)


def _client(responses):
    d = discogs_client.Client("test/1.0", user_token="t")
    replies = iter(responses)
    d._fetcher.fetch = lambda *args, **kwargs: next(replies)
    return wait_on_rate_limit(d)


@patch("discogs_api.time.sleep")
def test_429_is_waited_out(sleep):
    d = _client([LIMITED, LIMITED, OK])
    assert d._get("https://api.discogs.com/releases/1") == {"id": 1}
    assert sleep.call_count == 2


@patch("discogs_api.time.sleep")
def test_gives_up_if_still_limited(sleep):
    d = _client([LIMITED] * (RATE_LIMIT_RETRIES + 1))
    with pytest.raises(HTTPError):
        d._get("https://api.discogs.com/releases/1")
    assert sleep.call_count == RATE_LIMIT_RETRIES
