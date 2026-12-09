const { test } = require('node:test');
const assert = require('node:assert/strict');
const { meikyoExampleSpeech } = require('../src/renderer/example-speech.js');

test('Meikyo speech expands the headword and conjugated stem while preserving numeric ranges', () => {
  const expand = (text, heading, head, reading = head) => meikyoExampleSpeech(text, heading, { text: head, reading });
  assert.equal(expand('「にこやかに～」', 'ほほ‐え・む［微笑む］', '微笑む', 'ほほえむ'), '「にこやかに微笑む」');
  assert.equal(expand('「～・べた」', 'た・べる［食べる］⟨他下一⟩', '食べる', 'たべる'), '「食べた」');
  assert.equal(expand('「～・た」', 'いる［射る］⟨他上一⟩', '射る', 'いる'), '「射た」');
  assert.equal(expand('😀 3 ～ 5個の～、２０〜３０、~・べた', 'た・べる［食べる］', '食べる', 'たべる'), '😀 3 ～ 5個の食べる、２０〜３０、食べた');
  assert.equal(expand('「～・しく」', 'うつく・しい［美しい］', '美しい', 'うつくしい'), '「美しく」');
  assert.equal(expand('「普通の文章。」', 'た・べる［食べる］', '食べる'), '「普通の文章。」');
});
