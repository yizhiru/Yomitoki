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


def verify(resources, cache):
    runtime = resources.resolve() / 'voicevox-worker'
    executable = runtime / ('voicevox-worker.exe' if sys.platform == 'win32' else 'voicevox-worker')
    assert executable.is_file(), 'Packaged speech worker is missing'
    assert not any(file.suffix in {'.vvm', '.onnx', '.dic'} for file in runtime.rglob('*')), 'Speech model data must not be bundled'
    cache = cache.resolve()
    assert cache != runtime and runtime not in cache.parents, 'Model cache must be outside the installation'
    voices = [2, 3, 8, 10]
    requests = ''.join(json.dumps({'text': '日本語の本を読みましょう。', 'style': style}) + '\n' for style in voices)
    result = subprocess.run([str(executable), str(cache)], input=requests, capture_output=True, text=True, encoding='utf-8', timeout=600)
    assert result.returncode == 0, result.stderr[-4000:]
    digests = []
    for line in result.stdout.splitlines():
        message = json.loads(line)
        assert 'error' not in message, str(message) + '\n' + result.stderr[-4000:]
        if 'wav' not in message:
            continue
        data = base64.b64decode(message['wav'], validate=True)
        assert data[:4] == b'RIFF' and data[8:12] == b'WAVE'
        with wave.open(io.BytesIO(data), 'rb') as audio:
            assert audio.getnchannels() == 1 and audio.getsampwidth() == 2
            assert audio.getframerate() == 24000 and audio.getnframes() > 1000
        digest = hashlib.sha256(data).hexdigest()
        digests.append(digest)
        print(f'VOICEVOX style {voices[len(digests) - 1]}: {len(data)} WAV bytes, SHA256 {digest}', flush=True)
    assert len(digests) == len(voices) and len(set(digests)) == len(voices), 'Each role must synthesize a distinct waveform'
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
