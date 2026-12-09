"""Bundle only VOICEVOX code, CPU runtime and notices, without voice models."""
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "Resources/Speech"
PINS = ["pyinstaller==6.22.3", "certifi==2026.11.20"]


def bundle(target):
    cache = ROOT / ".build/speech-helper" / sys.platform / platform.machine()
    cache.mkdir(parents=True, exist_ok=True)
    stamp = hashlib.sha256(str(PINS).encode())
    for file in [Path(__file__), *sorted(SOURCE.glob("*.py")), SOURCE / "NOTICE.txt"]:
        stamp.update(file.read_bytes())
    stamp = stamp.hexdigest()
    built = cache / "dist/voicevox-worker"
    exe = "voicevox-worker.exe" if os.name == "nt" else "voicevox-worker"
    if not (built / exe).is_file() or not (cache / "version").is_file() or (cache / "version").read_text() != stamp:
        python = os.environ.get("VOICEVOX_BUILD_PYTHON")
        if not python:
            env = cache / "venv"
            if not env.exists():
                subprocess.run([sys.executable, "-m", "venv", str(env)], check=True)
            python = str(env / ("Scripts/python.exe" if os.name == "nt" else "bin/python"))
        subprocess.run([python, "-m", "pip", "install", *PINS], check=True)
        arch = {"aarch64": "arm64", "AMD64": "x64", "x86_64": "x64"}.get(platform.machine(), platform.machine())
        subprocess.run([python, str(SOURCE / "prepare_voicevox.py"), str(cache), sys.platform, arch], check=True)
        runtime = cache / "voicevox-runtime"
        libraries = [file for file in runtime.iterdir() if file.suffix in (".dll", ".so", ".dylib") or ".so." in file.name]
        assert len(libraries) == 1
        args = [python, "-m", "PyInstaller", "--noconfirm", "--onedir", "--name", "voicevox-worker",
                "--collect-all", "voicevox_core", "--collect-all", "certifi",
                "--add-binary", f"{libraries[0]}:voicevox-runtime",
                "--add-data", f"{SOURCE / 'NOTICE.txt'}:licenses"]
        for file in runtime.iterdir():
            if file not in libraries:
                args += ["--add-data", f"{file}:licenses/voicevox"]
        subprocess.run([*args, str(SOURCE / "worker.py")], cwd=cache, check=True)
        # PyInstaller's explicit allowlist never includes user caches or build downloads.
        assert not any(p.suffix in (".vvm", ".onnx", ".dic", ".gguf") for p in built.rglob("*"))
        (cache / "version").write_text(stamp)
    destination = Path(target) / "voicevox-worker"
    if (destination / "build-id").is_file() and (destination / "build-id").read_text() == stamp and (destination / exe).is_file():
        return
    if destination.exists():
        shutil.rmtree(destination)
    shutil.copytree(built, destination, symlinks=True)
    (destination / "build-id").write_text(stamp)


if __name__ == "__main__":
    bundle(sys.argv[1])
