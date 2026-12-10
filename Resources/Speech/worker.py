"""VOICEVOX CPU worker, adapted from Kanji Islands. Models live in user data."""
from contextlib import redirect_stdout
from collections import OrderedDict
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import traceback
import wave
from assets import install


def emit(**message):
    print(json.dumps(message), flush=True)


def load_voicevox():
    from voicevox_core.blocking import Onnxruntime, OpenJtalk, Synthesizer, VoiceModelFile
    runtime = Path(getattr(sys, "_MEIPASS", Path(__file__).parent)) / "voicevox-runtime"
    synthesizer = Synthesizer(
        Onnxruntime.load_once(filename=str(runtime / Onnxruntime.LIB_RECOMMENDED_VERSIONED_FILENAME)),
        OpenJtalk(str(Path("dictionary").resolve())), acceleration_mode="CPU", cpu_num_threads=4,
    )
    with VoiceModelFile.open("0.vvm") as model:
        synthesizer.load_voice_model(model)
    return synthesizer


# Bump the namespace if the model, query settings, or PCM format change.
STREAM_CACHE = Path("audio-core0171-model0-speed090-v1")
CACHE_BYTES = 32 * 1024 * 1024
PCM_RATE = 24000
REPLAY_BLOCK = 32768


def cached_audio(path):
    try:
        if not 0 < path.stat().st_size <= CACHE_BYTES:
            return None
        audio = path.read_bytes()
        if len(audio) % 2:
            return None
        os.utime(path, None)
        return audio
    except OSError:
        return None


def save_audio(path, audio):
    temporary = None
    try:
        STREAM_CACHE.mkdir(exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=STREAM_CACHE, delete=False) as out:
            temporary = Path(out.name)
            out.write(audio)
        os.replace(temporary, path)
        entries = [(p.stat(), p) for p in STREAM_CACHE.glob("*.pcm")]
        size = sum(stat.st_size for stat, _ in entries)
        for remaining, (stat, old) in enumerate(sorted(entries, key=lambda item: item[0].st_mtime_ns)):
            if size <= CACHE_BYTES and len(entries) - remaining <= 256:
                break
            old.unlink(missing_ok=True)
            size -= stat.st_size
    except OSError:
        pass  # Playback also works with a read-only or full cache directory.
    finally:
        if temporary is not None and temporary.exists():
            try:
                temporary.unlink()
            except OSError:
                pass


def stream_piece(text, style, get_engine):
    key = hashlib.sha256(f"{style}\0{text}".encode()).hexdigest()
    complete = STREAM_CACHE / (key + ".pcm")
    audio = cached_audio(complete)
    if audio is not None:
        for start in range(0, len(audio), REPLAY_BLOCK):
            yield audio[start:start + REPLAY_BLOCK]
        return

    # Commit the first block before playing it. An interrupted first listen can
    # replay that prefix and resume the decoder at the matching sample position.
    prefix_path = STREAM_CACHE / (key + ".head.pcm")
    prefix = cached_audio(prefix_path) or b""
    if prefix:
        yield prefix
    engine = get_engine()
    emit(state="synthesizing")
    with redirect_stdout(sys.stderr):
        query = engine.create_audio_query(text, style)
        query.speed_scale = 0.9
        stream = engine.streaming_synthesis(query, style, start_offset=len(prefix) / (2 * PCM_RATE),
                                            segment_length=0.7)
    result = bytearray(prefix)
    with stream:
        header = next(stream)
        with wave.open(io.BytesIO(header)) as wav:
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (PCM_RATE, 1, 2):
                raise ValueError("Unexpected streaming PCM format")
        for block in stream:
            if not block:
                continue
            if not result:
                save_audio(prefix_path, block)
            result.extend(block)
            yield block
    if not result:
        raise ValueError("Empty speech")
    save_audio(complete, result)
    if complete.is_file():
        try:
            prefix_path.unlink(missing_ok=True)
        except OSError:
            pass


def speech_parts(text):
    for sentence in re.findall(r"[^。！？!?\n]+[。！？!?]?|[。！？!?]", text):
        for start in range(0, len(sentence), 220):
            yield sentence[start:start + 220]


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    cache = Path(sys.argv[1]).resolve()
    cache.mkdir(parents=True, exist_ok=True)
    os.chdir(cache)
    engine = None
    if "--warm" in sys.argv[2:] and Path("ready.json").is_file():
        try:
            install("voicevox", lambda *_: None, allow_download=False)
            with redirect_stdout(sys.stderr):
                engine = load_voicevox()
        except Exception:
            # A real request can repair missing assets and report any failure.
            traceback.print_exc(file=sys.stderr)
    def get_engine():
        nonlocal engine
        if engine is None:
            install("voicevox", lambda done, total: emit(state="downloading", done=done, total=total))
            with redirect_stdout(sys.stderr):
                engine = load_voicevox()
        return engine

    recent = OrderedDict()
    for line in sys.stdin:
        try:
            request = json.loads(line)
            text, style = request["text"], request.get("style", 2)
            if not isinstance(text, str) or not 0 < len(text.strip()) <= 8000 or style not in (2, 3, 8, 10):
                raise ValueError("Invalid speech request")
            parts = list(speech_parts(text.strip()))
            if not parts:
                raise ValueError("No pronounceable text")
            if len(text.strip()) >= 24 or len(parts) > 1:
                total = 0
                for part in parts:
                    for block in stream_piece(part, style, get_engine):
                        total += len(block)
                        if total > 64 * 1024 * 1024:
                            raise ValueError("Audio too large")
                        emit(pcm=base64.b64encode(block).decode("ascii"))
                emit(state="complete")
                continue
            key = (style, parts[0])
            if key not in recent:
                engine = get_engine()
                emit(state="synthesizing")
                with redirect_stdout(sys.stderr):
                    query = engine.create_audio_query(parts[0], style)
                    query.speed_scale = 0.9
                    wav = engine.synthesis(query, style)
                recent[key] = base64.b64encode(wav).decode("ascii")
                if len(recent) > 24:
                    recent.popitem(last=False)
            recent.move_to_end(key)
            emit(wav=recent[key])
        except Exception:
            traceback.print_exc(file=sys.stderr)
            emit(error="朗读失败，请重试。" if engine else "语音资源准备失败，请检查网络和磁盘空间后重试。")


if __name__ == "__main__":
    main()
