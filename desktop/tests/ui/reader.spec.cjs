const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaults } = require('../../src/store.cjs');
const http = require('node:http');

test('阅读、三级选文、模型功能、生词导出、设置持久化与真实文档导入', async ({}, testInfo) => {
  test.setTimeout(180000);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'yomitoki-ui-'));
  const initial = defaults();
  initial.settings.showReadingKana = false;
  fs.writeFileSync(path.join(folder, 'library.json'), JSON.stringify(initial));
  const requests = [];
  const server = http.createServer((request, response) => {
    let raw = ''; request.on('data', chunk => raw += chunk);
    request.on('end', () => {
      const body = JSON.parse(raw); requests.push(body);
      let content;
      if (body.max_tokens === 6144) content = JSON.stringify({ translation: '雨停了，我走进一家小咖啡店。', mainStructure: '私は ➔ 入った', modifiers: ['雨が上がったので ➔ 入った：原因'], grammarPoints: ['ので：原因'], diagram: '［雨が上がったので］ ➔ 入った\n        └─ 原因状语', notes: '' });
      else content = '这里的「ので」表示前后事件之间的原因关系。';
      const send = () => { if (!response.destroyed) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] })); } };
      if (body.messages.at(-1).content === '慢回复') setTimeout(send, 1800); else send();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let app;
  async function launch(expected = '雨が上がった') {
    app = await electron.launch({ ...(process.env.YOMITOKI_EXECUTABLE ? { executablePath: process.env.YOMITOKI_EXECUTABLE, args: [] } : { args: [path.join(__dirname, '../..')] }),
      env: { ...process.env, YOMITOKI_DATA_DIRECTORY: folder }, timeout: 45000 });
    const page = await app.firstWindow();
    page.on('pageerror', error => { throw error; });
    await expect(page.locator('#reader')).toContainText(expected, { timeout: 30000 });
    return page;
  }
  async function select(page, text) {
    await page.locator('#reader').evaluate((reader, text) => {
      const start = reader.textContent.indexOf(text); if (start < 0) throw new Error('找不到测试选文');
      const walker = document.createTreeWalker(reader, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let offset = 0, started = false;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const end = offset + node.length;
        if (!started && start < end) {
          range.setStart(node, start - offset);
          started = true;
        }
        if (start + text.length <= end) {
          range.setEnd(node, start + text.length - offset);
          break;
        }
        offset = end;
      }
      window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    }, text);
    await expect(page.locator('#selection-toolbar')).toBeVisible();
  }
  try {
    let page = await launch();
    await expect(page.locator('#book-title')).toContainText('示例');
    await app.evaluate(({ BrowserWindow }) => {
      const preferences = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
      if (!preferences.contextIsolation || preferences.nodeIntegration || !preferences.sandbox) throw new Error('渲染进程未正确隔离');
    });
    if (process.platform === 'win32') await app.evaluate(({ safeStorage }) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 凭据加密不可用');
      if (safeStorage.decryptString(safeStorage.encryptString('round-trip')) !== 'round-trip') throw new Error('Windows 加密失败');
    });
    await select(page, '微笑んだ');
    await expect(page.getByRole('button', { name: '词典释义', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#selection-toolbar')).toBeHidden();
    const selectionPoint = await page.evaluate(() => {
      const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(10, 10);
    await page.mouse.move(selectionPoint.x, selectionPoint.y);
    await expect(page.locator('#selection-toolbar')).toBeVisible();
    await expect(page.locator('#selection-toolbar').getByText('本地翻译')).toHaveCount(0);
    await page.getByRole('button', { name: '词典释义', exact: true }).click();
    await expect(page.locator('#detail-body h2')).toHaveText('微笑む');
    await expect(page.locator('#detail-body')).toContainText('英文释义');
    await expect(page.locator('.word-context mark')).toHaveText('微笑んだ');
    await expect(page.locator('.word-context')).toContainText('穏やかに微笑んだ。');
    await expect(page.locator('.word-context')).not.toContainText('私は鞄から');
    await expect(page.getByRole('button', { name: 'AI 语境释义' })).toHaveCount(0);
    expect(requests.length).toBe(0);
    const bookmark = page.locator('.definition-term').getByRole('button', { name: '保存到生词本' });
    await expect(bookmark).toHaveAttribute('title', '保存到生词本');
    await bookmark.click();
    await expect(page.locator('.definition-term').getByRole('button', { name: '已保存这条例句' })).toBeDisabled();
    await page.locator('#notebook-tab').click(); await expect(page.locator('#words')).toContainText('微笑む');
    await app.evaluate(({ dialog }, file) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }); }, path.join(folder, 'words.csv'));
    await page.locator('#export-button').click(); await page.locator('#export-confirm').click();
    await expect.poll(() => fs.existsSync(path.join(folder, 'words.csv'))).toBe(true);
    expect(fs.readFileSync(path.join(folder, 'words.csv'), 'utf8')).toContain('微笑む');
    await page.locator('#word-search').fill('穏やかに');
    await page.locator('#words').getByRole('button', { name: /微笑む/ }).click();
    await page.getByRole('button', { name: '返回原文' }).click();
    await expect(page.locator('#reader')).toContainText('穏やかに微笑んだ');
    await page.locator('#reading-tab').click();
    const detailSplitter = page.locator('#detail-split');
    if (await detailSplitter.isHidden()) {
      await page.getByRole('button', { name: '展开右栏' }).click();
    }
    await expect(detailSplitter).toBeVisible();
    await detailSplitter.press('ArrowLeft');
    await expect.poll(() => JSON.parse(fs.readFileSync(path.join(folder, 'library.json'))).settings.detailWidth).toBe(390);
    await page.locator('#settings-button').click();
    await expect(page.locator('#single-click')).not.toBeChecked();
    await expect(page.locator('#settings-dialog').getByText('本地翻译')).toHaveCount(0);
    await page.locator('#font-size').evaluate(input => { input.value = 28; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); });
    await page.locator('#definition-size').evaluate(input => { input.value = 22; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); });
    // Avoid a macOS keychain consent dialog in automated source-client tests.
    if (process.platform !== 'win32') await app.evaluate(({ safeStorage }) => {
      safeStorage.isEncryptionAvailable = () => true;
      safeStorage.encryptString = value => Buffer.from(value);
      safeStorage.decryptString = value => value.toString();
    });
    await page.locator('#provider').selectOption('custom');
    await page.locator('#api-url').fill(`http://127.0.0.1:${server.address().port}/v1`);
    await page.locator('#model-name').fill('test-model'); await page.locator('#api-key').fill('test-only-key');
    await page.locator('#save-model').click(); await expect(page.locator('#key-status')).toContainText('加密保存');
    await page.getByRole('button', { name: '关闭设置' }).click();
    await select(page, '微笑んだ');
    const toolbar = page.locator('#selection-toolbar');
    const bubble = toolbar.getByRole('button', { name: '大模型对话', exact: true });
    const analyze = page.locator('#detail-body').getByRole('button', { name: '长句分析', exact: true });
    await expect(toolbar.getByRole('button', { name: '大模型释义' })).toHaveCount(0);
    await toolbar.getByRole('button', { name: '词典释义', exact: true }).click();
    await page.screenshot({ path: testInfo.outputPath('contextual-reading.png') });
    const sourceCard = page.locator('#detail-body > :last-child.word-context');
    await expect(sourceCard.locator('mark')).toHaveText('微笑んだ');
    await expect(sourceCard.locator('.word-citation')).toContainText('雨上がりの喫茶店');
    await expect(sourceCard.locator('.word-citation')).toContainText('第 1 节');
    for (const [width, height] of [[1220, 800], [900, 600]]) {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
      await sourceCard.scrollIntoViewIfNeeded();
      await expect(sourceCard.getByRole('button', {name:'追问'})).toBeInViewport();
      expect(await sourceCard.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({path:testInfo.outputPath('definition-source-' + width + '.png')});
    }
    await sourceCard.getByRole('button', {name:'追问'}).click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1220, 800));
    await expect(analyze).toHaveCount(0);
    await page.getByRole('button', { name: '这里的语法怎么理解？' }).click();
    await expect(page.locator('#chat-question')).toHaveValue('这里的语法怎么理解？');
    await page.getByRole('button', { name: '返回释义' }).click();
    await expect(page.locator('#detail-body h2')).toHaveText('微笑む');
    const sentence = '雨が上がったので、傘を閉じて小さな喫茶店に入った。';
    await select(page, sentence);
    await expect(bubble).toBeVisible();
    await expect(page.locator('#selection-toolbar').getByText('本地翻译')).toHaveCount(0);
    await expect(page.locator('#selection-toolbar').getByRole('button', { name: '词典释义', exact: true })).toHaveCount(0);
    await expect(toolbar.getByRole('button', { name: '长句分析' })).toHaveCount(0);
    await expect(bubble).toHaveText('');
    await expect(bubble).toHaveAttribute('title', '大模型对话');
    await bubble.click();
    await expect(analyze).toBeInViewport();
    expect(requests.length).toBe(0);
    await analyze.click();
    await expect(page.locator('.diagram')).toContainText('原因状语');
    await expect(page.locator('#detail-body')).toContainText('雨停了，我走进一家小咖啡店。');
    await select(page, sentence); await page.getByRole('button', { name: '大模型对话', exact: true }).click();
    await page.locator('#chat-question').fill('「ので」是什么意思？'); await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.chat-message').last()).toContainText('原因关系');
    await page.locator('#chat-question').fill('慢回复'); await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.getByRole('button', { name: '停止', exact: true }).click();
    await expect(page.locator('.chat-message')).toHaveCount(2);
    const paragraph = await page.locator('#reader').textContent();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600));
    await select(page, paragraph);
    await expect(bubble).toBeVisible();
    await expect(page.locator('#selection-toolbar').getByText('本地翻译')).toHaveCount(0);
    await expect(page.locator('#selection-toolbar').getByText('长句分析')).toHaveCount(0);
    await expect(page.locator('#selection-toolbar').getByRole('button', { name: '朗读', exact: true })).toBeInViewport();
    await bubble.click();
    await expect(analyze).toBeInViewport();
    await expect(page.locator('#chat-question')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('paragraph-chat-minimum.png') });
    await analyze.click();
    await expect(page.locator('.diagram')).toContainText('原因状语');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1220, 800));
    await page.locator('#reading-tab').click();
    await page.screenshot({ path: testInfo.outputPath('windows-reader.png') });
    const txt = path.join(folder, '日本語 文書.txt');
    fs.writeFileSync(txt, '日本語の本を読む。\n\n彼は驚いて微笑んだ。\n\nYomitokiFallbackProbe\n\n次の段落。');
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, txt);
    await page.locator('#import').click(); await expect(page.locator('#reader')).toContainText('日本語の本を読む。');
    const beforeLookup = requests.length;
    await select(page, 'YomitokiFallbackProbe');
    await toolbar.getByRole('button', { name: '词典释义', exact: true }).click();
    await expect(page.locator('#detail-body')).toContainText('YomitokiFallbackProbe');
    await expect(page.getByRole('button', { name: 'AI 语境释义' })).toHaveCount(0);
    expect(requests.length).toBe(beforeLookup);
    // Minimal real PDF, including xref offsets, exercises PDF.js and its packaged dependencies.
    const parts = ['%PDF-1.4\n']; const offsets = [0];
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    const stream = 'BT /F1 14 Tf 20 200 Td (Yomitoki PDF reading) Tj ET';
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objects.push('<< /Title (Yomitoki Sample Book) /Author (Sample Author) >>');
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 500] /Resources << /Font << /F1 4 0 R >> >> /Contents 8 0 R >>');
    const secondStream = 'BT /F1 14 Tf 20 480 Td (Second) Tj ET';
    objects.push(`<< /Length ${secondStream.length} >>\nstream\n${secondStream}\nendstream`);
    for (let index = 0; index < objects.length; index++) { offsets.push(Buffer.byteLength(parts.join(''))); parts.push(`${index + 1} 0 obj\n${objects[index]}\nendobj\n`); }
    const xref = Buffer.byteLength(parts.join(''));
    parts.push(`xref\n0 9\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 9 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF`);
    const pdf = path.join(folder, 'reading.pdf'); fs.writeFileSync(pdf, parts.join(''));
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, pdf);
    await page.locator('#import').click();
    const original = page.locator('#pdf-scroll');
    await expect(original.locator('.textLayer').first()).toContainText('Yomitoki PDF reading');
    await expect(original.locator('canvas').first()).toBeVisible();
    const pdfWord = await original.locator('.textLayer span').filter({ hasText: 'Yomitoki PDF reading' }).first().evaluate(span => {
      const text = span.firstChild, start = text.textContent.indexOf('PDF');
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + 3);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.dblclick(pdfWord.x, pdfWord.y);
    const pdfLookup = page.locator('#selection-toolbar').getByRole('button', { name: '词典释义', exact: true });
    await expect(pdfLookup).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(pdfLookup).toBeHidden();
    await page.mouse.move(10, 10);
    await page.mouse.move(pdfWord.x, pdfWord.y);
    await expect(pdfLookup).toBeVisible();
    await page.locator('#settings-button').click();
    await page.locator('#single-click').check();
    await page.getByRole('button', { name: '关闭设置' }).click();
    const pdfLine = original.locator('.textLayer span').filter({ hasText: 'Yomitoki PDF reading' }).first();
    async function wordBounds(word) {
      return pdfLine.evaluate((line, word) => {
        const node = line.firstChild, start = node.textContent.indexOf(word);
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + word.length);
        const box = range.getBoundingClientRect();
        return { left: box.left, right: box.right, y: box.top + box.height / 2 };
      }, word);
    }
    const clicked = await wordBounds('reading');
    await page.mouse.click((clicked.left + clicked.right) / 2, clicked.y);
    await expect(page.locator('.word-context mark')).toHaveText('reading');
    const dragged = await wordBounds('PDF');
    await page.mouse.move(dragged.left + 1, dragged.y);
    await page.mouse.down();
    await page.mouse.move(dragged.right - 1, dragged.y, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator('.word-context mark')).toHaveText('PDF');
    // Select the exposed top of page two while page one is still the main visible page.
    await original.evaluate(view => {
      const second = view.querySelector('[data-page-number="2"]');
      view.scrollTop += second.getBoundingClientRect().top - view.getBoundingClientRect().bottom + 95;
    });
    await expect(page.locator('#book-location')).toContainText('第 1 / 2 页');
    const secondWord = original.locator('[data-page-number="2"] .textLayer span').filter({ hasText: 'Second' }).first();
    await secondWord.dblclick();
    await expect(page.locator('.word-context mark')).toHaveText('Second');
    await expect(page.locator('#book-location')).toContainText('第 2 / 2 页');
    await original.press('ArrowLeft');
    await expect(page.locator('#book-location')).toContainText('第 1 / 2 页');
    await original.press('ArrowRight');
    await expect(page.locator('#book-location')).toContainText('第 2 / 2 页');
    await original.press('ArrowLeft');
    await expect(page.locator('#book-location')).toContainText('第 1 / 2 页');
    await page.locator('#reading-more').click();
    await page.locator('#pdf-mode').click();
    await expect(page.locator('#reader')).toBeVisible();
    await page.locator('#reader').press('ArrowRight');
    await expect(page.locator('#book-location')).toContainText('第 2 / 2 页');
    await page.locator('#reader').press('ArrowLeft');
    await expect(page.locator('#reader')).toContainText('Yomitoki PDF reading');
    await expect(page.locator('#books .active')).toHaveText('Yomitoki Sample Book');
    const sampleBook = page.locator('#books').getByRole('button', { name: /雨上がりの喫茶店/ });
    await sampleBook.click({ button: 'right' });
    await page.locator('#book-context-info').click();
    await expect(page.locator('#book-statistics')).toContainText('TXT');
    await page.locator('#book-info-dialog').getByLabel('作者').fill('示例作者');
    await page.locator('#save-book-info').click();
    await expect(page.locator('#book-info-dialog')).toBeHidden();
    await expect(page.locator('#books .active')).toHaveText('Yomitoki Sample Book');
    const edited = JSON.parse(fs.readFileSync(path.join(folder, 'library.json')));
    expect(edited.books.find(book => book.name.includes('雨上がりの喫茶店')).metadata.author).toBe('示例作者');
    await page.locator('#reading-more').click();
    await page.locator('#book-info').click();
    const info = page.locator('#book-info-dialog');
    await expect(info.getByLabel('作者')).toHaveValue('Sample Author');
    await expect(info.locator('dd').first()).toHaveText('24');
    await info.getByLabel('书名').fill('阅读测试');
    await info.getByLabel('出版社').fill('示例出版社');
    await info.getByLabel('出版日期').fill('2024-05');
    await info.getByRole('button', { name: '保存' }).click();
    await expect(page.locator('#books .active')).toHaveText('阅读测试');
    await app.close(); app = null;
    page = await launch('Yomitoki PDF reading');
    await expect(page.locator('#reader')).toContainText('Yomitoki PDF reading');
    await expect(page.locator('#books .active')).toHaveText('阅读测试');
    await page.locator('#reading-more').click();
    await page.locator('#book-info').click();
    await expect(page.locator('#book-info-dialog').getByLabel('出版社')).toHaveValue('示例出版社');
    await expect(page.locator('#book-info-dialog').getByLabel('出版日期')).toHaveValue('2024-05');
    await page.locator('#cancel-book-info').click();
    const pdfShelfEntry = page.locator('#books').getByRole('button', { name: '阅读测试' });
    await pdfShelfEntry.click({ button: 'right' });
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#book-context-remove').click();
    await expect(pdfShelfEntry).toBeVisible();
    const persisted = JSON.parse(fs.readFileSync(path.join(folder, 'library.json')));
    expect(persisted.settings.fontSize).toBe(28); expect(persisted.settings.definitionSize).toBe(22); expect(persisted.settings.detailWidth).toBe(390);
    expect(persisted.words).toHaveLength(1); expect(persisted.chats[0].messages).toHaveLength(2);
    expect(JSON.stringify(persisted)).not.toContain('"apiKey"');
    const beforeHistory = requests.length;
    await page.locator('#notes-tab').click();
    await expect(page.locator('#notes-search')).toBeVisible();
    await expect(page.locator('#history-kind')).toBeHidden();
    await page.locator('#history-tab').click();
    await expect(page.locator('#history-kind')).toBeVisible();
    await expect(page.locator('#notes-search')).toBeHidden();
    await expect(page.locator('#note-list')).toContainText('这本书还没有长句分析记录。');
    await expect(page.locator('#note-list')).toContainText('分析完成后，结果会自动出现在这里。');
    await page.locator('#note-list').getByRole('button', { name: '返回阅读' }).click();
    await expect(page.locator('#reader')).toContainText('Yomitoki PDF reading');
    await page.locator('#history-tab').click();
    await page.locator('#notes-books').getByRole('button', { name: /雨上がりの喫茶店/ }).click();
    await page.getByRole('button', { name: '查看分析' }).first().click();
    await expect(page.locator('.diagram')).toContainText('原因状语');
    await page.locator('#history-tab').click();
    await page.getByRole('radio', { name: '大模型对话' }).check();
    await page.getByRole('button', { name: '继续对话' }).click();
    await expect(page.locator('.chat-message')).toHaveCount(2);
    expect(requests.length).toBe(beforeHistory);
    await page.locator('#history-tab').click();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#note-list').getByRole('button', { name: '删除' }).click();
    await expect(page.locator('#note-list')).toContainText('这本书还没有对话记录。');
    await expect(page.locator('#note-list')).toContainText('并发送问题');
    expect(JSON.parse(fs.readFileSync(path.join(folder, 'library.json'))).chats).toHaveLength(0);
    await pdfShelfEntry.click({ button: 'right' });
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#book-context-remove').click();
    await expect(pdfShelfEntry).toHaveCount(0);
    expect(fs.readFileSync(pdf, 'utf8')).toBe(parts.join(''));
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, pdf);
    await page.locator('#import').click();
    await expect(pdfShelfEntry).toBeVisible();
    await expect(page.locator('#reader')).toContainText('Yomitoki PDF reading');
  } finally {
    if (app) await app.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
