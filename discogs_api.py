"""
discogs_api.py - Make a Discogs client wait out the rate limit instead of failing.

Discogs counts requests over a rolling minute and answers 429 when there are too
many, including requests made by anything else using the same token or address.
"""
import time

RATE_LIMIT_WAIT = 60  # seconds, the length of the Discogs window
RATE_LIMIT_RETRIES = 3


def wait_on_rate_limit(client):
    """Retry every request made by this discogs_client.Client that gets a 429."""
    # discogs_client has no retry hook, so wrap the method all its requests go through.
    fetch = client._fetcher.fetch

    def patient_fetch(*args, **kwargs):
        content, status = fetch(*args, **kwargs)
        for _ in range(RATE_LIMIT_RETRIES):
            if status != 429:
                break
            print(f"  Discogs rate limit reached, waiting {RATE_LIMIT_WAIT}s", flush=True)
            time.sleep(RATE_LIMIT_WAIT)
            content, status = fetch(*args, **kwargs)
        return content, status

    client._fetcher.fetch = patient_fetch
    return client
