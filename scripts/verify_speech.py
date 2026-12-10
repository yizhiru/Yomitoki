#!/usr/bin/env python3
"""Verify the packaged VOICEVOX worker using models outside the application."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import wave


def verify_stream(executable, cache):
    text = ("雨が上がったので傘を閉じて駅前の小さな喫茶店に入ると、窓際の席に座っていた友人が、"
            "読みかけの本をそっと閉じながら、久しぶりに会った私に笑顔で手を振り、雨宿りをしながら"
            "二人でよく歩いた川沿いの道が今も昔と変わらずきれいだと、懐かしそうに話してくれた。")
    request = json.dumps({"text": text, "style": 2}) + "\n"
    previous = None
    for _ in range(2):
        result = subprocess.run([str(executable), str(cache)], input=request, capture_output=True,
                                text=True, encoding="utf-8", check=True, timeout=180)
        events = [json.loads(line) for line in result.stdout.splitlines()]
        assert events[-1].get("state") == "complete" and not any("error" in e for e in events)
        blocks = [base64.b64decode(e["pcm"], validate=True) for e in events if "pcm" in e]
        assert len(blocks) > 1 and all(len(block) % 2 == 0 for block in blocks)
        audio = b"".join(blocks)
        assert len(audio) > 1024 * 1024
        if previous is not None:
            assert previous == audio and not any(e.get("state") == "synthesizing" for e in events)
        previous = audio
    print("Verified long VOICEVOX stream and sample-identical replay in a fresh worker.")


def verify(resources, cache):
    runtime = resources.resolve() / 'voicevox-worker'
    executable = runtime / ('voicevox-worker.exe' if sys.platform == 'win32' else 'voicevox-worker')
    assert executable.is_file(), 'Packaged speech worker is missing'
    assert not any(file.suffix in {'.vvm', '.onnx', '.dic'} for file in runtime.rglob('*')), 'Speech model data must not be bundled'
    cache = cache.resolve()
    assert cache != runtime and runtime not in cache.parents, 'Model cache must be outside the installation'
    voices = [2, 3, 8, 10]
    styles = [*voices, voices[0]]
    requests = ''.join(json.dumps({'text': '日本語の本を読みましょう。', 'style': style}) + '\n' for style in styles)
    result = subprocess.run([str(executable), str(cache)], input=requests, capture_output=True, text=True, encoding='utf-8', timeout=600)
    assert result.returncode == 0, result.stderr[-4000:]
    digests = []
    synthesized = []
    synthesizing = False
    for line in result.stdout.splitlines():
        message = json.loads(line)
        assert 'error' not in message, str(message) + '\n' + result.stderr[-4000:]
        if message.get('state') == 'synthesizing':
            synthesizing = True
        if 'wav' not in message:
            continue
        data = base64.b64decode(message['wav'], validate=True)
        assert data[:4] == b'RIFF' and data[8:12] == b'WAVE'
        with wave.open(io.BytesIO(data), 'rb') as audio:
            assert audio.getnchannels() == 1 and audio.getsampwidth() == 2
            assert audio.getframerate() == 24000 and audio.getnframes() > 1000
        digest = hashlib.sha256(data).hexdigest()
        digests.append(digest)
        synthesized.append(synthesizing)
        synthesizing = False
        print(f'VOICEVOX style {styles[len(digests) - 1]}: {len(data)} WAV bytes, SHA256 {digest}', flush=True)
    assert len(set(digests[:len(voices)])) == len(voices), 'Each role must synthesize a distinct waveform'
    assert synthesized == [True] * len(voices) + [False] and digests[-1] == digests[0], 'Replay must reuse the matching voice'
    verify_stream(executable, cache)
    print('Passed packaged VOICEVOX synthesis for all four roles; models are stored outside the application.')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('resources', type=Path)
    parser.add_argument('--cache', type=Path)
    arguments = parser.parse_args()
    if arguments.cache:
        verify(arguments.resources, arguments.cache)
    else:
        with tempfile.TemporaryDirectory(prefix='yomitoki-speech-verification-') as cache:
            verify(arguments.resources, Path(cache))


if __name__ == '__main__':
    main()
