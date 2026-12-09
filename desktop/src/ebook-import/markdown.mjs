import { marked } from '../vendor/marked/marked.mjs';

const maxText = 10_000_000;
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
function unescapeEntities(text) {
  return text.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (entity, name) => {
    if (!name.startsWith('#')) return Object.hasOwn(entities, name) ? entities[name] : entity;
    const code = Number(name[1]?.toLowerCase() === 'x' ? '0' + name.slice(1) : name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\uFFFD';
  });
}

function readingLink(value) {
  try {
    const url = new URL(unescapeEntities(value));
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.href.length <= 2048 ? url.href : undefined;
  } catch { return undefined; }
}

function formatBlock(kind, depth, fill) {
  let text = '';
  const spans = [];
  const append = (value, traits, href) => {
    if (!value) return;
    const start = text.length;
    text += value;
    if (traits.length || href) spans.push({ start, end: text.length, traits, href });
  };
  const inline = (tokens, traits = [], href) => {
    for (const token of tokens) {
      switch (token.type) {
        case 'strong': case 'em': case 'del':
          inline(token.tokens, [...traits, token.type], href);
          break;
        case 'link':
          inline(token.tokens, traits, readingLink(token.href));
          break;
        case 'codespan':
          append(token.text, [...traits, 'code'], href);
          break;
        case 'image':
          append(unescapeEntities(token.text) || '图片', [...traits, 'image'], href);
          break;
        case 'br':
          append('\n', traits, href);
          break;
        case 'html':
          append(token.text, traits, href);
          break;
        default:
          if (token.tokens) inline(token.tokens, traits, href);
          else append(unescapeEntities(token.text ?? token.raw), traits, href);
      }
    }
  };
  fill(value => append(value, []), inline);
  return { text, kind, depth, spans };
}

function blocksFor(token, nesting = 0, quoted = false, prefix = '') {
  const depth = Math.min(nesting, 4);
  const body = (kind, level = depth) => formatBlock(kind, level, (append, inline) => {
    append(prefix);
    if (token.tokens) inline(token.tokens);
    else append(token.text ?? token.raw);
  });
  switch (token.type) {
    case 'space': case 'def':
      return [];
    case 'heading':
      return [body('heading', token.depth)];
    case 'blockquote':
      return token.tokens.flatMap(item => blocksFor(item, nesting + 1, true));
    case 'code':
      return [formatBlock('code', depth, append => append(token.text || ' '))];
    case 'hr':
      return [formatBlock('rule', depth, append => append('────────────────'))];
    case 'table':
      return [token.header, ...token.rows].map((row, rowIndex) => formatBlock(rowIndex ? 'table' : 'tableHeading', depth, (append, inline) => {
        row.forEach((cell, index) => {
          if (index) append('  │  ');
          inline(cell.tokens);
        });
      }));
    case 'list':
      return token.items.flatMap((item, index) => {
        const marker = item.task ? (item.checked ? '☑  ' : '☐  ') : token.ordered ? `${token.start + index}.  ` : '•  ';
        const items = item.tokens.filter(value => value.type !== 'space');
        if (items[0]?.type === 'paragraph' || items[0]?.type === 'text') {
          return items.flatMap((value, index) => blocksFor(value, index ? nesting + 1 : nesting, quoted, index ? '' : marker));
        }
        return [formatBlock('list', depth, append => append(marker)), ...items.flatMap(value => blocksFor(value, nesting + 1, quoted))];
      });
    default:
      return [body(quoted ? 'quote' : prefix ? 'list' : 'paragraph')];
  }
}

export function readMarkdown(source) {
  const sections = [], markdown = [];
  let text = '', blocks = [], total = 0;
  const flush = () => {
    if (!blocks.length) return;
    sections.push(text);
    markdown.push(blocks);
    text = '';
    blocks = [];
  };
  for (const token of marked.lexer(source, { gfm: true })) {
    const chapter = blocksFor(token).filter(block => block.text.length);
    if (!chapter.length) continue;
    const chapterLength = chapter.reduce((size, block) => size + block.text.length + 2, 0);
    total += chapterLength;
    if (total > maxText || sections.length >= 10_000) throw new Error('Markdown 正文过多，请拆分文档。');
    // Keep code, list and table groups together even when they exceed one section.
    if (text && text.length + chapterLength > 1600) flush();
    for (const { text: body, kind, depth, spans } of chapter) {
      if (text) {
        const previous = blocks.at(-1).kind;
        const tight = (kind === 'list' && previous === 'list') ||
          (kind === 'table' && (previous === 'table' || previous === 'tableHeading'));
        text += tight ? '\n' : '\n\n';
      }
      const start = text.length;
      text += body;
      blocks.push({ kind, depth, start, end: text.length, spans });
    }
  }
  flush();
  if (!sections.some(text => text.trim())) throw new Error('Markdown 文件没有可读取的正文。');
  return { sections, markdown };
}

// Used by both runtimes before passing plain text and styles across the parser boundary.
export function decodeMarkdown(bytes) {
  if (bytes.length > maxText) throw new Error('Markdown 文件超过 10 MB。');
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error();
    return text;
  } catch {
    throw new Error('无法读取 Markdown 编码，请以 UTF-8 或带 BOM 的 UTF-16 保存。');
  }
}
