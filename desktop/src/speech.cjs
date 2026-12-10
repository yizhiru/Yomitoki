const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const voicevoxVoices = require('./voicevox-voices.json');

const engines = ['voicevox'];

// One warm worker per selected engine. During a download, keep only the most
// recent waiting utterance so rapidly browsing words never fills a speech queue.
function createLocalSpeech(executable, cache, notify) {
  const workers = new Map();
  const states = new Map();
  function status(engine) {
    return (
      states.get(engine) ?? {
        state: existsSync(path.join(cache, engine, 'ready.json')) ? 'ready' : 'missing',
      }
    );
  }
  function update(engine, value) {
    states.set(engine, value);
    notify(engine, value);
  }
  function open(engine, warm = false) {
    const args = [path.join(cache, engine)];
    if (warm) args.push('--warm');
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const worker = { child, active: null, next: null };
    workers.set(engine, worker);
    function closed() {
      if (workers.get(engine) !== worker) return;
      workers.delete(engine);
      clearTimeout(worker.timer);
      for (const request of [worker.active, worker.next])
        request?.reject(new Error('朗读引擎已退出，请重试。'));
      update(engine, { state: 'error', message: '朗读引擎已退出，请重试。' });
      child.kill();
    }
    function armTimer() {
      clearTimeout(worker.timer);
      worker.timer = setTimeout(closed, 600_000);
    }
    child.on('error', closed);
    child.on('exit', closed);
    child.stdin.on('error', closed);
    child.stderr.on('data', (chunk) => console.warn('[speech]', chunk.toString().trimEnd()));
    worker.send = (request) => {
      worker.active = request;
      armTimer();
      child.stdin.write(JSON.stringify({ text: request.text, style: request.style }) + '\n');
    };
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!worker.active || workers.get(engine) !== worker) return;
      try {
        const message = JSON.parse(line);
        if (message.pcm) {
          const pcm = Buffer.from(message.pcm, 'base64');
          if (!pcm.length || pcm.length % 2 || pcm.length > 1024 * 1024) throw new Error('Invalid PCM');
          armTimer();
          worker.active.onAudio(new Uint8Array(pcm));
          return;
        }
        if (message.state && message.state !== 'complete') {
          armTimer();
          update(engine, message);
          return;
        }
        if (message.error) {
          update(engine, { state: 'error', message: message.error });
          worker.active.reject(new Error(message.error));
        } else if (message.state === 'complete') {
          update(engine, { state: 'ready' });
          worker.active.resolve(null);
        } else {
          const wav = Buffer.from(message.wav, 'base64');
          if (
            wav.length < 44 ||
            wav.length > 64 * 1024 * 1024 ||
            wav.toString('ascii', 0, 4) !== 'RIFF' ||
            wav.toString('ascii', 8, 12) !== 'WAVE'
          )
            throw new Error('Invalid waveform');
          if (status(engine).state !== 'ready') update(engine, { state: 'ready' });
          worker.active.resolve(wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.length));
        }
        clearTimeout(worker.timer);
        worker.active = null;
        const next = worker.next;
        worker.next = null;
        if (next) worker.send(next);
      } catch {
        closed();
      }
    });
    return worker;
  }
  return {
    statuses: () => Object.fromEntries(engines.map((engine) => [engine, status(engine)])),
    warm() {
      if (!workers.has('voicevox') && existsSync(path.join(cache, 'voicevox', 'ready.json')))
        open('voicevox', true);
    },
    async synthesize(engine, text, style = voicevoxVoices[0].id, onAudio) {
      if (
        !engines.includes(engine) ||
        typeof text !== 'string' ||
        !text.trim() ||
        text.length > 8000
      )
        throw new Error('无效的朗读请求（最多 8000 字符）。');
      if (engine === 'voicevox' && !voicevoxVoices.some((voice) => voice.id === style))
        throw new Error('无效的 VOICEVOX 角色。');
      const worker = workers.get(engine) ?? open(engine);
      if (['missing', 'error'].includes(status(engine).state))
        update(engine, { state: 'preparing' });
      return new Promise((resolve, reject) => {
        const request = { text, style: engine === 'voicevox' ? style : undefined, resolve, reject, onAudio };
        if (!worker.active) worker.send(request);
        else {
          worker.next?.reject(new Error('已切换朗读内容。'));
          worker.next = request;
        }
      });
    },
    stop() {
      // Playback happens in the renderer. Only unfinished synthesis needs cancelling.
      if (workers.get('voicevox')?.active) this.close();
    },
    close() {
      const current = [...workers.values()];
      workers.clear();
      for (const worker of current) {
        clearTimeout(worker.timer);
        worker.active?.reject(new Error('已停止朗读。'));
        worker.next?.reject(new Error('已停止朗读。'));
        worker.child.kill();
      }
      states.clear();
    },
  };
}
module.exports = { createLocalSpeech };
