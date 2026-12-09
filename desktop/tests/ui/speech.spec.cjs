const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaults } = require('../../src/store.cjs');

test('word, selection and Meikyo speech use the selected voice, stop playback and fit narrow windows', async ({}, testInfo) => {
  test.setTimeout(180000);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'yomitoki-speech-ui-'));
  const initial = defaults(); initial.settings.showReadingKana = false;
  fs.writeFileSync(path.join(folder, 'library.json'), JSON.stringify(initial));
  const app = await electron.launch({
    ...(process.env.YOMITOKI_EXECUTABLE ? { executablePath: process.env.YOMITOKI_EXECUTABLE, args: [] } : { args: [path.join(__dirname, '../..')] }),
    env: { ...process.env, YOMITOKI_DATA_DIRECTORY: folder },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('#reader')).toContainText('微笑んだ', { timeout: 30000 });
    // Deterministic audio exercises the actual preload, WAV playback and CSP without downloading models in CI.
    await app.evaluate(({ ipcMain }) => {
      const original = ipcMain._invokeHandlers.get('yomitoki');
      global.speechRequests = [];
      const frames = 24000 * 5, wav = Buffer.alloc(44 + frames * 2);
      wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
      wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
      for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / 24000) * 1000), 44 + i * 2);
      ipcMain.removeHandler('yomitoki');
      ipcMain.handle('yomitoki', async (event, action, input) => {
        if (action === 'speech') { global.speechRequests.push(input); return { ok: true, value: new Uint8Array(wav) }; }
        if (action === 'speech-stop') return { ok: true, value: true };
        return original(event, action, input);
      });
    });
    await page.locator('#reader').evaluate(reader => {
      const start = reader.textContent.indexOf('微笑んだ');
      const range = document.createRange(); range.setStart(reader.firstChild, start); range.setEnd(reader.firstChild, start + 4);
      getSelection().removeAllRanges(); getSelection().addRange(range); document.dispatchEvent(new Event('selectionchange'));
    });
    await page.locator('#selection-toolbar').getByRole('button', { name: '词典释义', exact: true }).click();
    await page.getByRole('button', { name: '朗读单词', exact: true }).click();
    await expect(page.locator('#speech-message')).toHaveText('正在朗读');
    expect(await app.evaluate(() => global.speechRequests.at(-1))).toMatchObject({ text: 'ほほえむ', style: 2 });
    await page.locator('#speech-stop').click(); await expect(page.locator('#speech-status')).toBeHidden();
    await page.locator('#settings-button').click();
    await page.locator('#speech-voice').selectOption('3');
    await page.locator('#speech-preview').click();
    await expect(page.locator('#speech-credit')).toHaveText('VOICEVOX:ずんだもん');
    await expect(page.locator('#speech-message')).toHaveText('正在朗读');
    expect(await app.evaluate(() => global.speechRequests.at(-1))).toMatchObject({ style: 3 });
    await page.getByRole('button', { name: '关闭设置' }).click();
    await page.locator('#speech-stop').click();
    await page.locator('#reader').evaluate(reader => {
      const range = document.createRange(); range.selectNodeContents(reader);
      getSelection().removeAllRanges(); getSelection().addRange(range); document.dispatchEvent(new Event('selectionchange'));
    });
    const selected = await page.locator('#reader').textContent();
    await page.locator('#selection-toolbar').getByRole('button', { name: '朗读', exact: true }).click();
    await expect(page.locator('#speech-message')).toHaveText('正在朗读');
    expect(await app.evaluate(() => global.speechRequests.at(-1))).toMatchObject({ text: selected, style: 3 });
    await page.locator('#speech-stop').click();
    await page.evaluate(() => {
      document.getElementById('detail-body').replaceChildren(definitionBody({ head: '食べる', reading: 'たべる', english: '', chinese: '', pos: [],
        dictionaryName: '明鏡日汉双解辞典', dictionaryText: 'た・べる［食べる］⟨他下一⟩\n①\n食事をする。\n/ 吃饭。\n▲ 「昨日～・べた。」\n昨天吃过了。' }));
      showReadingDetail();
    });
    for (const [width, height] of [[1220, 800], [900, 600]]) {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
      const example = page.getByRole('button', { name: '朗读例句', exact: true });
      await expect(example).toBeVisible();
      await example.click();
      await expect(page.locator('#speech-message')).toHaveText('正在朗读');
      expect(await app.evaluate(() => global.speechRequests.at(-1))).toMatchObject({ text: '「昨日食べた。」', style: 3 });
      await expect(page.locator('.example-japanese')).toHaveText('「昨日～・べた。」');
      await example.scrollIntoViewIfNeeded();
      const exampleBox = await example.boundingBox();
      const statusBox = await page.locator('#speech-status').boundingBox();
      expect(exampleBox.y + exampleBox.height).toBeLessThanOrEqual(statusBox.y);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`speech-${width}.png`) });
      await page.locator('#speech-stop').click();
    }
  } finally { await app.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});
