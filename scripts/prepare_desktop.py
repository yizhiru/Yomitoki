#!/usr/bin/env python3
"""Prepare the offline dictionary, reading annotations and speech resources."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".build/data"
OUTPUT = ROOT / "desktop/.build/resources"
DICTIONARY_SHA = "809d104fe3c1e0ab328ff265bdc52b5eed1f9b669088fd199ef4e713812958a3"


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1048576), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def download(url, target, expected):
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = target.with_suffix(".download")
        try:
            # curl handles redirects/retries consistently on Windows and macOS.
            subprocess.run(["curl", "--fail", "--location", "--retry", "3", "--connect-timeout", "20",
                            "--max-time", "600", "--output", str(partial), url], check=True)
            if digest(partial) != expected:
                raise RuntimeError("Checksum mismatch: " + target.name)
            partial.replace(target)
        finally:
            partial.unlink(missing_ok=True)
    if digest(target) != expected:
        raise RuntimeError("Checksum mismatch: " + target.name)


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    from bundle_speech import bundle as bundle_speech
    bundle_speech(OUTPUT)
    from bundle_readings import bundle
    bundle(OUTPUT)
    CACHE.mkdir(parents=True, exist_ok=True)
    database = CACHE / ("jmdict-" + DICTIONARY_SHA + ".sqlite")
    if not database.exists():
        archive = CACHE / "jmdict.tgz"
        version = "3.6.2%2B20261026175559"
        download(f"https://github.com/scriptin/jmdict-simplified/releases/download/{version}/jmdict-eng-{version}.json.tgz", archive, DICTIONARY_SHA)
        subprocess.run([sys.executable, str(ROOT / "scripts/build_dictionary.py"), str(archive), str(database)], check=True)
    shutil.copyfile(database, OUTPUT / "jmdict.sqlite")
    shutil.copyfile(ROOT / "Resources/zh.tsv", OUTPUT / "zh.tsv")
    shutil.copyfile(ROOT / "Resources/AppIcon.png", OUTPUT / "AppIcon.png")
    shutil.copytree(ROOT / "Resources/Dictionary", OUTPUT / "Dictionary", dirs_exist_ok=True)


if __name__ == "__main__":
    main()
