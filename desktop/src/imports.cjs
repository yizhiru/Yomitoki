const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

function bookMetadata(value) {
  const clean = text => typeof text === 'string' ? text.trim().slice(0, 500) || undefined : undefined;
  return {
    title: clean(value?.title), author: clean(value?.author),
    publisher: clean(value?.publisher), published: clean(value?.published)
  };
}

function paginate(text) {
  const paragraphs = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split(/\n\s*\n/).map(value => value.trim()).filter(Boolean);
  const pages = []; let current = '';
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length > 1100) { pages.push(current); current = ''; }
    current += (current ? '\n\n' : '') + paragraph;
  }
  if (current) pages.push(current);
  return pages;
}
async function readText(file, description) {
  const info = await fs.stat(file);
  if (info.size > 10_000_000) throw new Error(`${description}超过 10 MB。`);
  const bytes = await fs.readFile(file);
  if (bytes.length > 10_000_000) throw new Error(`${description}超过 10 MB。`);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('invalid text');
    return text;
  } catch { throw new Error(`无法读取${description}的编码，请以 UTF-8 或 UTF-16 保存后再导入。`); }
}
async function readSubtitles(file) {
  const text = await readText(file, '字幕文件');
  const timing = /^\s*\d{2,}:\d{2}:\d{2}[,.]\d{3}\s+-->\s+\d{2,}:\d{2}:\d{2}[,.]\d{3}(?:[ \t].*)?$/;
  const cues = text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/).flatMap(block => {
    const lines = block.split('\n');
    const start = lines.findIndex(line => timing.test(line));
    return start < 0 ? [] : [lines.slice(start + 1).join('\n').replace(/<\/?(?:i|b|u|font)\b[^>]*>/gi, '')];
  });
  const pages = paginate(cues.join('\n\n'));
  if (!pages.length) throw new Error('SRT 文件没有可读取的字幕。');
  return pages;
}
async function readBook(file, { signal, parent, extractEbook, pdfDirectory } = {}) {
  signal?.throwIfAborted();
  const kind = path.extname(file).slice(1).toUpperCase();
  if (!['PDF', 'EPUB', 'MOBI', 'TXT', 'MD', 'SRT'].includes(kind)) throw new Error('请选择 PDF、EPUB、MOBI、SRT、TXT 或 MD 文件。');
  const size = (await fs.stat(file)).size;
  if (size > 300_000_000) throw new Error('文件超过 300 MB，请先拆分。');
  if (kind === 'MD' && size > 10_000_000) throw new Error('Markdown 文件超过 10 MB。');
  let pages, metadata, sourceReadings, epubMarks, skippedEpubMarks, epubSourcePath, markdown;
  let pdfBytes, pdfAsset;
  if (kind === 'PDF') {
    const canvas = require('@napi-rs/canvas');
    globalThis.DOMMatrix ||= canvas.DOMMatrix;
    globalThis.ImageData ||= canvas.ImageData;
    globalThis.Path2D ||= canvas.Path2D;
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    pdfBytes = await fs.readFile(file);
    const task = getDocument({ data: new Uint8Array(pdfBytes), useSystemFonts: true, isEvalSupported: false });
    let document;
    try {
      document = await task.promise;
      const { info, metadata: xmp } = await document.getMetadata().catch(() => ({}));
      const creator = xmp?.get('dc:creator');
      metadata = bookMetadata({
        title: info?.Title || xmp?.get('dc:title'),
        author: info?.Author || (Array.isArray(creator) ? creator.join('、') : creator),
        publisher: xmp?.get('dc:publisher'),
        published: xmp?.get('dc:date')
      });
      pages = [];
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number);
        const content = await page.getTextContent();
        pages.push(content.items.map(item => item.str + (item.hasEOL ? '\n' : '')).join('')
          .replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}、])\s*\n\s*(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, '').trim());
        page.cleanup();
      }
    } finally { await task.destroy(); }
  } else if (kind === 'SRT') pages = await readSubtitles(file);
  else if (kind === 'TXT') pages = paginate(await readText(file, '文本文件'));
  else if (kind === 'MD' && !parent && !extractEbook) {
    const { readMarkdown } = await import('./ebook-import/markdown.mjs');
    ({ sections: pages, markdown } = readMarkdown(await readText(file, 'Markdown 文件')));
  } else {
    const extract = extractEbook || require('./ebook-import.cjs').readEbook;
    const ebook = await extract(file, { signal, parent });
    if (kind === 'MD') markdown = ebook.markdown;
    pages = markdown ? ebook.sections : paginate(ebook.sections.join('\n\n'));
    metadata = bookMetadata(ebook.metadata);
    if (kind === 'EPUB') {
      epubMarks = ebook.marks;
      skippedEpubMarks = ebook.skippedMarks;
      epubSourcePath = path.resolve(file);
    }
    if (ebook.ruby?.length) {
      sourceReadings = pages.map(() => []);
      let ordinal = 0, index = 0;
      pages.forEach((text, page) => {
        for (let start = 0; start < text.length && index < ebook.ruby.length; start++) {
          if (/\s/.test(text[start])) continue;
          while (index < ebook.ruby.length && ebook.ruby[index].at === ordinal) {
            const {surface, kana} = ebook.ruby[index++];
            if (text.startsWith(surface, start)) sourceReadings[page].push({start, surface, kana});
          }
          ordinal++;
        }
      });
    }
  }
  signal?.throwIfAborted();
  if (!pages.length || (!(pdfBytes && pdfDirectory) && !pages.some(page => page.trim()))) throw new Error('没有可读取的文字。扫描 PDF 需要先进行 OCR。');
  if (pages.join('').length > 10_000_000) throw new Error('提取文字过多，请拆分文档。');
  if (pdfBytes && pdfDirectory) {
    pdfAsset = createHash('sha256').update(pdfBytes).digest('hex');
    await fs.mkdir(pdfDirectory, { recursive: true });
    const tmp = path.join(pdfDirectory, randomUUID() + '.tmp');
    try {
      await fs.writeFile(tmp, pdfBytes, { flag: 'wx', mode: 0o600, signal });
      await fs.rename(tmp, path.join(pdfDirectory, pdfAsset + '.pdf'));
    } finally { await fs.rm(tmp, { force: true }); }
  }
  return { id: randomUUID(), name: path.basename(file), kind, pages, page: 0, metadata, sourceReadings,
    epubMarks, skippedEpubMarks, epubSourcePath, markdown, pdfAsset };
}
module.exports = { paginate, readBook, bookMetadata };
