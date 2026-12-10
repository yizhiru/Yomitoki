"""Install only the selected voice's pinned data files in the user's cache."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import ssl
import tarfile
import tempfile
from time import monotonic, time
from urllib.request import urlopen

import certifi

VOICEVOX_MODELS = "https://github.com/VOICEVOX/voicevox_vvm/releases/download/0.17.1"
FILES = {"voicevox": [
    ("0.vvm", f"{VOICEVOX_MODELS}/0.vvm", 59308488, "ecd35374d4182cd883cba5040376f7f888cc6ba248b1c2f4cea07cdb34bb1318"),
    ("dictionary.tar.gz", "https://github.com/r9y9/open_jtalk/releases/download/v1.11.1/open_jtalk_dic_utf_8-1.11.tar.gz",
     23646843, "fe6ba0e43542cef98339abdffd903e062008ea170b04e7e2a35da805902f382a"),
]}
PREFIX = {"voicevox": "open_jtalk_dic_utf_8-1.11"}


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def download(url, part, checksum, size=None, progress=None):
    context = ssl.create_default_context()
    context.load_verify_locations(certifi.where())
    hasher = hashlib.sha256()
    with urlopen(url, timeout=45, context=context) as source, part.open("wb") as out:
        received, last = 0, 0
        while block := source.read(256 * 1024):
            received += len(block)
            if size is not None and received > size:
                raise ValueError("Unexpected download size")
            out.write(block)
            hasher.update(block)
            if progress and monotonic() - last >= 0.3:
                progress(received)
                last = monotonic()
    if hasher.hexdigest() != checksum or (size is not None and received != size):
        raise ValueError("Downloaded file failed its integrity check")


def install(engine, progress, *, allow_download=True):
    files = FILES[engine]
    total = sum(size for _, _, size, _ in files)
    done = 0
    prefix = PREFIX.get(engine)
    directory = Path("dictionary")
    receipt = Path("ready.json")
    if prefix:
        directory.mkdir(exist_ok=True)
    # Recover uncommitted files left by a power loss or a killed worker.
    for leftover in Path(".").glob("prepare-*"):
        if leftover.is_dir() and time() - leftover.stat().st_mtime > 86400:
            shutil.rmtree(leftover, ignore_errors=True)
    with tempfile.TemporaryDirectory(prefix=f"prepare-{os.getpid()}-", dir=".") as staging:
        stage = Path(staging)
        for name, url, size, checksum in files:
            dest = Path(name)
            if not (dest.is_file() and dest.stat().st_size == size and digest(dest) == checksum):
                if not allow_download:
                    raise FileNotFoundError(name)
                progress(done, total)
                part = stage / name
                download(url, part, checksum, size, lambda received: progress(done + received, total))
                os.replace(part, dest)
            done += size

        # Only extract immediate dictionary data files from the verified archive.
        # The UniDic source distribution also contains Python files outside dicdir.
        if not prefix:
            temp = stage / "ready.json"
            temp.write_text("{}")
            os.replace(temp, receipt)
            return
        try:
            inventory = json.loads(receipt.read_text())
            required = {"sys.dic", "unk.dic", "matrix.bin", "char.bin"}
            if required <= inventory.keys() and all(
                Path(n).name == n and digest(directory / n) == checksum
                for n, checksum in inventory.items()
            ):
                return
        except (FileNotFoundError, ValueError, AttributeError, TypeError):
            pass
        progress(total, total)
        inventory = {}
        with tarfile.open("dictionary.tar.gz", "r|gz") as archive:
            for member in archive:
                path = PurePosixPath(member.name)
                if not member.isfile() or str(path.parent) != prefix:
                    continue
                part = stage / path.name
                with part.open("wb") as out:
                    shutil.copyfileobj(archive.extractfile(member), out)
                os.replace(part, directory / path.name)
                inventory[path.name] = digest(directory / path.name)
        if not {"sys.dic", "unk.dic", "matrix.bin", "char.bin"} <= inventory.keys():
            raise ValueError("Dictionary is incomplete")
        temp = stage / "ready.json"
        temp.write_text(json.dumps(inventory))
        os.replace(temp, receipt)
