const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaults } = require('../../src/store.cjs');

test('filters Shikken highlights independently of ruby and preserves saved-word priority', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yomitoki-jlpt-'));
  const library = defaults();
  const text = '😀駅で本を開いた。ドアが開いた。学校でご飯を食べた。すみません。東京へ。';
  library.books[0].pages = [text.repeat(16)];
  library.words.push({ id: '駅\nえき', definition: { head: '駅', reading: 'えき' }, examples: [] });
  fs.writeFileSync(path.join(directory, 'library.json'), JSON.stringify(library));
  let app;
  try {
    app = await electron.launch({
      ...(process.env.YOMITOKI_EXECUTABLE ? { executablePath: process.env.YOMITOKI_EXECUTABLE, args: [] } : { args: [path.join(__dirname, '../..')] }),
      env: { ...process.env, YOMITOKI_DATA_DIRECTORY: directory },
    });
    const page = await app.firstWindow();
    const reader = page.locator('#reader');
    const highlights = () => reader.evaluate(reader => [...(CSS.highlights.get('jlpt-core') ?? [])].map(range => {
      const prefix = document.createRange();
      prefix.selectNodeContents(reader);
      prefix.setEnd(range.startContainer, range.startOffset);
      const fragment = prefix.cloneContents();
      for (const ruby of fragment.querySelectorAll('rt')) ruby.remove();
      return [fragment.textContent.length, range.toString()];
    }));

    await expect(reader.locator('.saved-word').first()).toHaveText(/駅/);
    expect(await highlights()).toEqual([]);
    await page.locator('#settings-button').click();
    await expect(page.getByRole('checkbox', { name: 'N5' })).toBeDisabled();
    await page.getByRole('checkbox', { name: '高亮 JLPT 核心词汇' }).check();
    for (const level of ['N4', 'N3', 'N2', 'N1']) await page.getByRole('checkbox', { name: level }).uncheck();
    await page.getByRole('button', { name: '关闭设置' }).click();
    await expect.poll(highlights).toContainEqual([text.lastIndexOf('開') + 1, 'い']);
    expect(await highlights()).not.toContainEqual([text.indexOf('開'), '開']);
    expect((await highlights()).every(([, word]) => !/駅|東京|えき/.test(word))).toBe(true);

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600));
    await page.locator('#settings-button').click();
    await expect(page.getByRole('checkbox', { name: 'N5' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'N4' })).not.toBeChecked();
    await page.locator('#reading-kana').uncheck();
    await page.getByRole('button', { name: '关闭设置' }).click();
    await expect(reader.locator('ruby')).toHaveCount(0);
    await expect.poll(highlights).toContainEqual([text.lastIndexOf('開'), '開い']);
    expect((await highlights()).some(([start]) => start === text.indexOf('開'))).toBe(false);
    await expect(reader).toHaveText(text.repeat(16));

    await page.locator('#open-reading-search').click();
    await page.locator('#reading-query').fill('学校');
    await page.locator('#reading-query').press('Enter');
    await expect.poll(() => page.evaluate(() => CSS.highlights.get('reading-match')?.size)).toBe(1);
    expect(await page.evaluate(() =>
      CSS.highlights.get('reading-match').priority > CSS.highlights.get('jlpt-core').priority)).toBe(true);
    await page.getByRole('button', { name: '关闭搜索' }).click();
    expect((await highlights()).some(([start, word]) => start === text.indexOf('学校') && word.includes('学校'))).toBe(true);

    await page.locator('#settings-button').click();
    await page.getByRole('checkbox', { name: 'N5' }).uncheck();
    await expect.poll(highlights).toEqual([]);
    await page.getByRole('checkbox', { name: 'N3' }).check();
    await expect.poll(highlights).toContainEqual([text.indexOf('すみません'), 'すみません']);
    expect((await highlights()).some(([start]) => start === text.indexOf('で'))).toBe(false);
    await page.getByRole('checkbox', { name: '高亮 JLPT 核心词汇' }).uncheck();
    await expect.poll(highlights).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'library.json'))).settings)
      .toMatchObject({ highlightJLPTWords: false, jlptHighlightLevels: [3], showReadingKana: false });
  } finally {
    await app?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('imports SRT and preserves original selection offsets with reading aids enabled', async ({}, testInfo) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yomitoki-reading-aids-'));
  const library = defaults();
  library.words.push({ id: '駅\nえき', definition: { head: '駅', reading: 'えき' }, examples: [] });
  fs.writeFileSync(path.join(directory, 'library.json'), JSON.stringify(library));
  const subtitle = path.join(directory, '雨上がりの長い字幕ファイルを使った表示確認.srt');
  const line = '駅まで歩いた。';
  fs.writeFileSync(subtitle, `1\r\n00:00:01,000 --> 00:00:03,000\r\n<i>${line.repeat(25)}</i>\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nまた明日。\r\n`);
  let app;
  try {
    app = await electron.launch({
      ...(process.env.YOMITOKI_EXECUTABLE ? { executablePath: process.env.YOMITOKI_EXECUTABLE, args: [] } : { args: [path.join(__dirname, '../..')] }),
      env: { ...process.env, YOMITOKI_DATA_DIRECTORY: directory },
    });
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, subtitle);
    await page.locator('#import').click();
    const reader = page.locator('#reader');
    await expect(reader).toContainText('また明日');
    await expect(reader).not.toContainText('00:00');
    await expect(reader.locator('.saved-word').first()).toContainText('駅');
    await page.locator('#settings-button').click();
    await expect(page.locator('#reading-kana')).toBeChecked();
    await expect(reader.locator('ruby.saved-word rt').first()).toHaveText('えき');
    await page.getByRole('button', { name: '关闭设置' }).click();
    for (const [width, height] of [[1220, 800], [900, 600]]) {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
      await reader.locator('ruby.saved-word').first().evaluate(ruby => {
        const range = document.createRange();
        range.selectNodeContents(ruby);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        const data = new DataTransfer();
        document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, cancelable: true }));
        if (data.getData('text/plain') !== '駅') throw new Error('Copy included reading annotations');
        document.dispatchEvent(new Event('selectionchange'));
      });
      const dictionary = page.locator('#selection-toolbar').getByRole('button', { name: '词典释义', exact: true });
      await expect(dictionary).toHaveText('');
      await expect(dictionary).toHaveAttribute('title', '词典释义');
      await page.screenshot({path: testInfo.outputPath('word-toolbar-' + width + '.png')});
      await dictionary.click();
      await expect(page.locator('#detail-body h2')).toHaveText('駅');
      expect(await reader.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`reading-aids-${width}.png`) });
    }
    const first = reader.locator('ruby.saved-word').first();
    for (const [wholeBook, kana] of [[false,'うまや'],[true,'やど']]) {
      await first.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node.firstChild);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      });
      await expect(page.locator('#selection-toolbar')).toBeVisible();
      await expect(page.locator('#selection-toolbar button')).toHaveCount(3);
      await first.click({button:'right'});
      await page.locator('#reading-context-edit').click();
      await expect(page.locator('#reading-book-scope')).not.toBeChecked();
      await page.getByLabel('假名读音').fill(kana);
      if (wholeBook) await page.locator('#reading-book-scope').check();
      await page.locator('#reading-form button.primary').click();
      await expect(first.locator('rt')).toHaveText(kana);
      await expect(reader.locator('ruby.saved-word rt').nth(1)).toHaveText(wholeBook ? kana : 'えき');
    }
    await page.locator('#settings-button').click();
    await page.locator('#highlight-saved').uncheck();
    await expect(reader.locator('.saved-word')).toHaveCount(0);
    await expect(reader.locator('ruby').first()).toBeVisible();
    await page.locator('#reading-kana').uncheck();
    await expect(reader.locator('ruby')).toHaveCount(0);
  } finally {
    if (app) await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('original ruby survives whitespace, pagination, repeated words and reimport after a correction', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yomitoki-ruby-'));
  const fixture = path.join(__dirname,'../fixtures/ebooks/epub3-japanese-ruby.epub');
  const { zipSync, unzipSync, strToU8 } = await import('../../src/vendor/fflate/fflate.mjs');
  const files = unzipSync(fs.readFileSync(fixture));
  files['OEBPS/chapter0.xhtml'] = strToU8('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>'
    + '本文。'.repeat(375) + '</p><p>😀　明日と<ruby>明日<rt>みらい</rt></ruby>と'
    + '<ruby><rb>東</rb><rb>京</rb><rt>とう</rt><rt>きょう</rt></ruby>。</p></body></html>');
  const file = path.join(directory,'原書.epub');
  fs.writeFileSync(file,zipSync(files));
  const launch = () => electron.launch({
    ...(process.env.YOMITOKI_EXECUTABLE ? {executablePath:process.env.YOMITOKI_EXECUTABLE,args:[]} : {args:[path.join(__dirname,'../..')]}),
    env:{...process.env,YOMITOKI_DATA_DIRECTORY:directory}
  });
  let app;
  try {
    app = await launch();
    let page = await app.firstWindow();
    const importBook = async () => {
      await app.evaluate(({dialog},file) => {dialog.showOpenDialog = async () => ({canceled:false,filePaths:[file]});},file);
      return page.evaluate(() => window.yomitoki.call('import'));
    };
    const s = await importBook();
    const book = s.books.find(b => b.id === s.current);
    expect(book.pages[1]).toBe('😀　明日と明日と東京。');
    const notes = book.sourceReadings[1];
    expect(notes.map(n => [n.start,n.surface,n.kana])).toEqual([[6,'明日','みらい'],[9,'東','とう'],[10,'京','きょう']]);
    await page.evaluate(id => window.yomitoki.call('navigate',{bookID:id,page:1}),book.id);
    const readings = async () => (await page.evaluate(id => window.yomitoki.call('reading-annotations',{bookID:id,page:1}),book.id)).readings;
    expect(await readings()).toContainEqual(expect.objectContaining({start:6,kana:'みらい'}));
    await page.evaluate(id => window.yomitoki.call('save-reading',{bookID:id,page:1,start:6,end:8,surface:'明日',kana:'あした'}),book.id);
    await importBook();
    await app.close(); app = await launch(); page = await app.firstWindow();
    const restored = await readings();
    expect(restored).toContainEqual(expect.objectContaining({start:6,kana:'あした'}));
    expect(restored).toContainEqual(expect.objectContaining({start:9,kana:'とう'}));
  } finally {
    if (app) await app.close();
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
