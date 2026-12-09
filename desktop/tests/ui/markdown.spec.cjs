const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaults } = require('../../src/store.cjs');

test('formats Markdown and uses the rendered text for selection, notes and search', async ({}, testInfo) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'yomitoki-markdown-'));
  const library = defaults();
  library.settings.showReadingKana = false;
  const file = path.join(folder, '雨上がりの喫茶店について書いた長い読書記録.md');
  fs.writeFileSync(path.join(folder, 'library.json'), JSON.stringify(library));
  fs.writeFileSync(file, [
    '# 読書記録', '',
    '😀 **喫茶店**で *静かに* 本を読む。 [参考資料](https://example.org) と [無効](javascript:alert%281%29)。', '',
    '> ' + '長い引用を読んで、窓際の席でゆっくりコーヒーを飲みながら考えてみた。'.repeat(4), '',
    '1. 最初の項目', '2. 次の項目', '', '- [x] 読み終えた', '', '| 語彙 | 読み方 |', '| --- | --- |', '| 猫 | ねこ |', '',
    '```js', 'const text = "**字面**";', '', 'console.log(text);', '```', '',
    '<script>globalThis.rawMarkdownRan = true</script>', ''
  ].join('\n'));
  let app;
  try {
    app = await electron.launch({
      ...(process.env.YOMITOKI_EXECUTABLE ? { executablePath: process.env.YOMITOKI_EXECUTABLE, args: [] } : { args: [path.join(__dirname, '../..')] }),
      env: { ...process.env, YOMITOKI_DATA_DIRECTORY: folder }
    });
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, file);
    const page = await app.firstWindow();
    const reader = page.locator('#reader');
    await page.locator('#import').click();
    await expect(reader.getByRole('heading', { name: '読書記録', level: 1 })).toBeVisible();
    await expect(reader.locator('strong')).toHaveText('喫茶店');
    await expect(reader.locator('em')).toHaveText('静かに');
    await expect(reader.locator('blockquote')).toContainText('長い引用');
    await expect(reader.locator('.md-list')).toHaveCount(3);
    await expect(reader.locator('.md-table')).toContainText('ねこ');
    await expect(reader.locator('pre')).toHaveText('const text = "**字面**";\n\nconsole.log(text);', { useInnerText: false });
    await expect(reader.getByRole('link')).toHaveCount(1);
    await expect(reader.getByRole('link')).toHaveAttribute('href', 'https://example.org/');
    await expect(reader.locator('script')).toHaveCount(0);
    expect(await page.evaluate(() => Boolean(globalThis.rawMarkdownRan))).toBe(false);

    await reader.locator('strong').evaluate(word => {
      const range = document.createRange();
      range.selectNodeContents(word);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const data = new DataTransfer();
      document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, cancelable: true }));
      if (data.getData('text/plain') !== '喫茶店') throw new Error('Incorrect copied text');
    });
    const dictionary = page.getByRole('button', { name: '词典释义', exact: true });
    await dictionary.click();
    await expect(page.locator('#detail-body h2')).toHaveText('喫茶店');
    await reader.locator('strong').evaluate(word => {
      const range = document.createRange();
      range.selectNodeContents(word);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    await page.locator('#reading-more').click();
    await page.locator('#write-note').click();
    await expect(page.locator('#note-excerpt')).toHaveText('喫茶店');
    await page.locator('#save-note').click();

    for (const size of [[1220, 800], [900, 600]]) {
      await app.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].setSize(...value), size);
      await expect(reader.getByRole('heading', { name: '読書記録' })).toBeVisible();
      expect(await reader.evaluate(view => view.scrollWidth <= view.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`markdown-${size[0]}.png`) });
    }
    await page.locator('#open-reading-search').click();
    await page.locator('#reading-query').fill('静かに');
    await page.locator('#reading-query').press('Enter');
    await expect.poll(() => page.evaluate(() => Array.from(CSS.highlights.get('reading-match') ?? [], range => range.toString())))
      .toEqual(['静かに']);
    await page.locator('#notes-tab').click();
    await expect(page.locator('#note-list')).toContainText('喫茶店');
  } finally {
    await app?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
