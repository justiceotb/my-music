"""
update_library.py - Run the whole library update in one go.

Stages: import from Discogs, fetch lyrics, summarise, find singles. Each stage
only handles what is still pending, and a failed stage does not stop the rest.

    python update_library.py --db music.db
"""
import argparse
import os

from fetch_lyrics_synced import fetch_lyrics
from fetch_singles import fetch_singles
from import_discogs import import_collection
from summarise import summarise

CLAUDE_MODEL = "claude-haiku-4-5-20251001"


def update_library(token: str, db_path: str, model_type: str = "ollama",
                   ollama_model: str = "llama3", ollama_host: str = "http://localhost:11434") -> list:
    """Run every stage; return the names of the stages that failed."""
    stages = [
        ("Import from Discogs", lambda: import_collection(token, db_path)),
        ("Lyrics", lambda: fetch_lyrics(db_path, 50, ["lrclib", "netease"])),
        ("Summaries", lambda: summarise(db_path, 20, model_type, ollama_model, ollama_host, CLAUDE_MODEL)),
        ("Singles", lambda: fetch_singles(token, db_path, 20)),
    ]
    failed = []
    for number, (name, run) in enumerate(stages, 1):
        print(f"== Stage {number}/{len(stages)}: {name} ==", flush=True)
        try:
            run()
        except (Exception, SystemExit) as ex:
            print(f"! {name} failed: {ex}", flush=True)
            failed.append(name)
    print(f"Update finished. Failed stages: {', '.join(failed) or 'none'}", flush=True)
    return failed


def main() -> None:
    parser = argparse.ArgumentParser(description="Import new records and process them")
    parser.add_argument("--token", default=os.environ.get("DISCOGS_TOKEN"))
    parser.add_argument("--db", default="music.db")
    parser.add_argument("--model-type", choices=["ollama", "claude"], default="ollama")
    args = parser.parse_args()
    if not args.token:
        raise SystemExit("Discogs token required: --token or DISCOGS_TOKEN env var")
    failed = update_library(
        args.token, args.db, args.model_type,
        os.environ.get("OLLAMA_MODEL", "llama3"),
        os.environ.get("OLLAMA_HOST", "http://localhost:11434"),
    )
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
