"""Prepare pinned VOICEVOX runtime files for the desktop build."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

from assets import VOICEVOX_MODELS, digest, download

CORE_VERSION = "0.17.1"
RUNTIME_VERSION = "1.23.2"
CORE_RELEASE = f"https://github.com/VOICEVOX/voicevox_core/releases/download/{CORE_VERSION}"
RUNTIME_RELEASE = f"https://github.com/VOICEVOX/onnxruntime-builder/releases/download/voicevox_onnxruntime-{RUNTIME_VERSION}"

# Official CPU release assets and their GitHub SHA-256 digests.
TARGETS = {
    ("darwin", "arm64"): (
        "macosx_11_0_arm64", "1c3a1c01aa41e560f704c4888d3fb93bf1ee1393cc5ee8417e2a6bd8ca26e2ef",
        "osx-arm64", "010bdb42fefb4ca73429c0d8d3df2cb20a3b6ca0affebac3c05dc450b9fe338d",
    ),
    ("darwin", "x64"): (
        "macosx_10_12_x86_64", "3ce7429d88482a6554b1005bcfe53359df6234666c78a6ea29dbc818a70a7120",
        "osx-x86_64", "48d86ebd4a588e179c3e7e91741c76b5cf7606b30fd250eee2cf62857e8fca0e",
    ),
    ("win32", "x64"): (
        "win_amd64", "faaac91e7b19c32d60fcbd4f38b91681e576ec3de01330aa3f37c33ae05db6d1",
        "win-x64", "1bf9635d1c0ffd4e7345e0f628cecbabde65782c73c5051d52a52e7edf7ce11c",
    ),
    ("linux", "arm64"): (
        "manylinux_2_34_aarch64", "42b41ac52cefb6736b3c7cffa74884f4d04ce6463a62ad528b6f7394ed348182",
        "linux-arm64", "02cf370ce89c80b3ca7e0d7ab01f2bda89f9325975957e744e0cb684dd364901",
    ),
    ("linux", "x64"): (
        "manylinux_2_34_x86_64", "82f50527485c938381fb42c5959b0ae0decb8f6d6885ca8cf408ca0762f47013",
        "linux-x64", "0860cfbd5a80201b1bf95cae13ca2db8dc01f32f5674cc8193146047a9212fdb",
    ),
}


def verified_asset(directory, name, release, checksum):
    target = directory / name
    if not target.is_file() or digest(target) != checksum:
        with tempfile.TemporaryDirectory(dir=directory) as temporary:
            part = Path(temporary) / name
            print(f"Downloading {name}", flush=True)
            download(f"{release}/{name}", part, checksum)
            os.replace(part, target)
    return target


def main(directory, platform, arch):
    target = TARGETS.get((platform, arch))
    if target is None:
        raise ValueError(f"No VOICEVOX CPU runtime for {platform}/{arch}")
    wheel_tag, wheel_sha, runtime_tag, runtime_sha = target
    downloads = directory / "voicevox-downloads"
    downloads.mkdir(parents=True, exist_ok=True)
    wheel = verified_asset(
        downloads, f"voicevox_core-{CORE_VERSION}-cp310-abi3-{wheel_tag}.whl", CORE_RELEASE, wheel_sha,
    )
    runtime_name = f"voicevox_onnxruntime-{runtime_tag}-{RUNTIME_VERSION}"
    runtime = verified_asset(downloads, f"{runtime_name}.tgz", RUNTIME_RELEASE, runtime_sha)
    terms = verified_asset(
        downloads, "TERMS.txt", VOICEVOX_MODELS,
        "9c0caf98b31ef82e3686e8fca39d53c85965059d2206be3c83efc3751d32c83a",
    )
    subprocess.run([sys.executable, "-m", "pip", "install", "--disable-pip-version-check", str(wheel)], check=True)
    from voicevox_core.blocking import Onnxruntime

    bundle = directory / "voicevox-runtime"
    bundle.mkdir(exist_ok=True)
    library = Onnxruntime.LIB_RECOMMENDED_VERSIONED_FILENAME
    with tarfile.open(runtime, "r:gz") as archive:
        for member in (f"lib/{library}", "TERMS.txt", "third-party-notices.html"):
            with archive.extractfile(f"{runtime_name}/{member}") as source:
                with (bundle / Path(member).name).open("wb") as dest:
                    shutil.copyfileobj(source, dest)
    shutil.copyfile(terms, bundle / "model-terms.txt")


if __name__ == "__main__":
    main(Path(sys.argv[1]), *sys.argv[2:])
