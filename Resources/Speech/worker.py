"""VOICEVOX CPU worker, adapted from Kanji Islands. Models live in user data."""
from contextlib import redirect_stdout
import base64
import io
import json
import os
from pathlib import Path
import re
import sys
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


def synthesize(engine, text, style):
    # Bound each query and join PCM rather than concatenating WAV containers.
    parts = re.findall(r"[^。！？!?\n]+[。！？!?]?|[。！？!?]", text)
    pcm = []
    params = None
    for sentence in parts:
        for start in range(0, len(sentence), 220):
            emit(state="synthesizing")
            with redirect_stdout(sys.stderr):
                query = engine.create_audio_query(sentence[start:start + 220], style)
                query.speed_scale = 0.9
                audio = engine.synthesis(query, style)
            with wave.open(io.BytesIO(audio), "rb") as wav:
                current = (wav.getnchannels(), wav.getsampwidth(), wav.getframerate())
                if params is not None and current != params:
                    raise ValueError("Inconsistent waveform")
                params = current
                pcm.append(wav.readframes(wav.getnframes()))
    if not params:
        raise ValueError("No pronounceable text")
    result = io.BytesIO()
    with wave.open(result, "wb") as wav:
        wav.setparams((*params, 0, "NONE", "not compressed"))
        wav.writeframes(b"".join(pcm))
    return result.getvalue()


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    cache = Path(sys.argv[1]).resolve()
    cache.mkdir(parents=True, exist_ok=True)
    os.chdir(cache)
    engine = None
    for line in sys.stdin:
        try:
            request = json.loads(line)
            text, style = request["text"], request.get("style", 2)
            if not isinstance(text, str) or not 0 < len(text.strip()) <= 8000 or style not in (2, 3, 8, 10):
                raise ValueError("Invalid speech request")
            if engine is None:
                install("voicevox", lambda done, total: emit(state="downloading", done=done, total=total))
                with redirect_stdout(sys.stderr):
                    engine = load_voicevox()
            audio = synthesize(engine, text.strip(), style)
            if len(audio) > 64 * 1024 * 1024:
                raise ValueError("Audio too large")
            emit(wav=base64.b64encode(audio).decode("ascii"))
        except Exception:
            traceback.print_exc(file=sys.stderr)
            emit(error="朗读失败，请重试。" if engine else "语音资源准备失败，请检查网络和磁盘空间后重试。")


if __name__ == "__main__":
    main()
