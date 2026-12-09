const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaults } = require('../../src/store.cjs');

test('reads and writes EPUB notes, highlights and bookmarks at their source locations', async ({}, testInfo) => {
  const { zipSync, unzipSync, strToU8, strFromU8 } = await import('../../src/vendor/fflate/fflate.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yomitoki-annotations-'));
  const initial = defaults();
  initial.settings.showReadingKana = false;
  fs.writeFileSync(path.join(directory, 'library.json'), JSON.stringify(initial));
  const source = path.join(directory, '長い日本語の書名で表示を確認するための電子書籍.epub');
  const output = path.join(directory, '批注付き.epub');
  const chapter = 'OEBPS/chapter0.xhtml';
  const embedded = 'META-INF/annotations.json';
  const files = unzipSync(fs.readFileSync(path.join(__dirname, '../fixtures/ebooks/epub3-japanese-ruby.epub')));
  const title = '長い日本語の書名で表示を確認するための電子書籍';
  files['OEBPS/content.opf'] = strToU8(strFromU8(files['OEBPS/content.opf']).replace('epub3-japanese-ruby</dc:title>', `${title}</dc:title>`));
  files[chapter] = strToU8(strFromU8(files[chapter]).replace('<body>', '<body><p id="anchor">😀 沖縄の空</p>'));
  const annotation = {
    type: 'Annotation', created: '2026-12-03T00:00:00Z', motivation: 'highlighting',
    target: { source: chapter, selector: [{ type: 'CssSelector', value: '#anchor',
      refinedBy: { type: 'TextPositionSelector', start: 2, end: 4 } }] }
  };
  const unsupported = { ...annotation, id: 'urn:example:audio', body: { type: 'Audio', id: 'voice.mp3' } };
  files[embedded] = [strToU8(JSON.stringify({
    '@context': 'https://www.w3.org/ns/epub-anno.jsonld', id: 'urn:example:annotations', type: 'AnnotationSet',
    about: {}, items: [{ ...annotation, id: 'urn:example:note',
      body: { type: 'TextualBody', value: 'PRIVATE_ANNOTATION_TO_REMOVE' } }, unsupported]
  })), { level: 0 }];
  files.mimetype = [files.mimetype, { level: 0 }];
  const original = zipSync(files);
  fs.writeFileSync(source, original);
  let app;
  try {
    app = await electron.launch({
      ...(process.env.YOMITOKI_EXECUTABLE ? { executablePath: process.env.YOMITOKI_EXECUTABLE, args: [] } : { args: [path.join(__dirname, '../..')] }),
      env: { ...process.env, YOMITOKI_DATA_DIRECTORY: directory },
    });
    const page = await app.firstWindow();
    const reader = page.locator('#reader');
    const importFile = async file => {
      await app.evaluate(({ dialog }, file) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
      }, file);
      await page.locator('#import').click();
      await expect(page.locator('#import')).toBeEnabled();
    };
    const select = text => reader.evaluate((reader, text) => {
      const node = reader.firstChild;
      const start = node.textContent.indexOf(text);
      if (start < 0) throw new Error('No text to select');
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    }, text);
    const menu = async label => {
      await page.locator('#reading-more').click();
      await page.getByRole('button', { name: label, exact: true }).click();
    };
    const readMarks = () => page.evaluate(() =>
      Array.from(CSS.highlights.get('epub-annotation') ?? [], range => range.toString()));
    await importFile(source);
    await expect(page.locator('#book-title')).toHaveText(title);
    await expect.poll(readMarks).toContain('沖縄');
    await expect(page.locator('#status')).toContainText('1 条内嵌批注');
    await page.locator('#notes-tab').click();
    const privateNote = page.locator('.note-card').filter({ hasText: 'PRIVATE_ANNOTATION_TO_REMOVE' });
    await expect(privateNote).toContainText('沖縄');
    page.once('dialog', dialog => dialog.accept());
    await privateNote.getByRole('button', { name: '删除' }).click();
    await page.locator('#reading-tab').click();

    await select('喫茶店に入った');
    await menu('写笔记');
    await page.locator('#note-body').fill('保留的笔记');
    await page.locator('#save-note').click();
    await expect.poll(readMarks).toContain('喫茶店に入った');
    await select('東京');
    await menu('高亮所选文字');
    await expect.poll(readMarks).toContain('東京');
    await select('沖縄');
    await menu('添加书签');

    for (const [width, height] of [[1220, 800], [900, 600]]) {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
      await page.locator('#reading-more').click();
      await expect(page.locator('#export-epub')).toBeInViewport();
      await expect(page.locator('#selection-toolbar')).toBeHidden();
      await page.screenshot({ path: testInfo.outputPath(`epub-menu-${width}.png`) });
      await page.locator('#reading-more').click();
    }
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, output);
    await menu('导出含批注的 EPUB…');
    await expect(page.locator('#status')).toContainText('已导出含批注的 EPUB');
    expect(fs.readFileSync(source).equals(original)).toBe(true);
    const data = fs.readFileSync(output);
    expect(data.includes(Buffer.from('PRIVATE_ANNOTATION_TO_REMOVE'))).toBe(false);
    const copy = unzipSync(data);
    expect(strFromU8(copy[chapter])).toBe(strFromU8(files[chapter]));
    const items = JSON.parse(strFromU8(copy[embedded])).items;
    expect(items).toHaveLength(4);
    expect(items).toContainEqual(unsupported);
    expect(items.find(item => item.body?.value === '保留的笔记').target.source).toBe(chapter);
    expect(items.filter(item => item.motivation === 'bookmarking')).toHaveLength(1);

    await importFile(output);
    await expect.poll(readMarks).toEqual(['喫茶店に入った', '東京']);
    await importFile(output);
    await page.locator('#notes-tab').click();
    await expect(page.locator('.note-card')).toHaveCount(3);
    await expect(page.locator('.note-card').filter({ hasText: '保留的笔记' })).toContainText('喫茶店に入った');
    const bookmark = page.locator('.note-card').filter({ hasText: '书签' });
    await bookmark.getByRole('button', { name: '第 1 节' }).click();
    expect(await page.evaluate(async () => {
      const state = await window.yomitoki.call('state');
      const book = state.books.find(book => book.id === state.current);
      return book.pages[book.page].slice(book.readingOffset, book.readingOffset + 2);
    })).toBe('沖縄');
  } finally {
    await app?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
