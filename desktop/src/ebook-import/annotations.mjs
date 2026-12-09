import { zipSync } from '../vendor/fflate/fflate.mjs';
import { inspectZip, LIMITS } from './zip.mjs';

export const embeddedPath = 'META-INF/annotations.json';
const context = 'https://www.w3.org/ns/epub-anno.jsonld';
const annotationLimit = 2000;
const bytesLimit = 4_000_000;
const colorNames = ['pink', 'orange', 'yellow', 'green', 'blue', 'purple'];
const localText = value => typeof value === 'string' ? value :
  typeof value?.['@value'] === 'string' ? value['@value'] : '';
const codePoints = text => { let length = 0; for (const _ of text) length++; return length; };

export function parseEmbedded(bytes) {
  if (!bytes) return { items: [], invalid: false };
  try {
    if (bytes.length > bytesLimit) throw new Error();
    const set = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (set?.type !== 'AnnotationSet' || !Array.isArray(set.items) || set.items.length > annotationLimit) throw new Error();
    return { set, items: set.items, invalid: false };
  } catch { return { items: [], invalid: true }; }
}

export function resourceURL(source) {
  if (typeof source !== 'string' || source.length > 4096 || !source || /^([a-z][a-z0-9+.-]*:|\/)/i.test(source)) return null;
  try {
    const url = new URL(source.replace(/%(?![\da-f]{2})/gi, '%25'), 'https://ebook.invalid/');
    return url.origin === 'https://ebook.invalid' && !url.search && !url.hash ? url.pathname.slice(1) : null;
  } catch { return null; }
}

// Compare equivalent URL spellings, including books with percent-encoded names.
export function resourcePath(source) {
  const url = resourceURL(source);
  try { return url && decodeURIComponent(url); } catch { return null; }
}

// Text Position Selectors address body.textContent in Unicode code points. The reader
// instead uses whitespace-independent UTF-16 offsets through its existing text extraction.
export function textAnchors(doc, leaves) {
  const body = doc.body ?? doc.querySelector('body');
  if (!body || !leaves.size) return null;
  const slots = [];
  const walker = doc.createTreeWalker(body, 4 | 8);
  let raw = 0;
  for (let node; (node = walker.nextNode());) {
    const length = codePoints(node.data);
    if (leaves.has(node)) slots.push({ node, at: leaves.get(node), raw, rawEnd: raw + length });
    raw += length;
  }
  if (!slots.length) return null;
  function mapPosition(position) {
    let low = 0, high = slots.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (slots[middle].rawEnd <= position) low = middle + 1;
      else high = middle;
    }
    if (low === slots.length) {
      const last = slots.at(-1);
      return last.at + last.node.data.replace(/\s/g, '').length;
    }
    const slot = slots[low];
    let rawIndex = slot.raw, at = slot.at;
    for (const char of slot.node.data) {
      if (rawIndex++ >= position) break;
      if (!/\s/u.test(char)) at += char.length;
    }
    return at;
  }
  function scope(element) {
    if (element === body) return { start: 0, end: raw };
    if (!element || !body.contains(element)) return null;
    const before = doc.createRange();
    before.setStart(body, 0);
    before.setEnd(element, 0);
    const start = codePoints(before.toString());
    return { start, end: start + codePoints(element.textContent) };
  }
  function select(selector, element = body, depth = 0) {
    if (!selector || depth > 3) return null;
    const { type, value } = selector;
    if (type === 'TextPositionSelector') {
      const span = scope(element);
      if (!span || !Number.isSafeInteger(selector.start) || !Number.isSafeInteger(selector.end) ||
          selector.start < 0 || selector.end < selector.start || selector.end > span.end - span.start) return null;
      return { start: span.start + selector.start, end: span.start + selector.end };
    }
    if (typeof value !== 'string' || !value || value.length > 256) return null;
    let match;
    try {
      if (type === 'FragmentSelector') {
        if (value.includes(':~:') || /^epubcfi\(/i.test(value)) return null;
        match = doc.getElementById(decodeURIComponent(value.replace(/^#/, '')));
      } else if (type === 'CssSelector') match = element.querySelector(value);
    } catch { return null; }
    if (!match || !element.contains(match)) return null;
    if (!selector.refinedBy) return scope(match);
    return alternatives(selector.refinedBy, match, depth + 1);
  }
  function alternatives(value, parent, depth) {
    for (const selector of (Array.isArray(value) ? value.slice(0, 8) : [value])) {
      const positions = select(selector, parent, depth);
      if (positions) return positions;
    }
    return null;
  }
  return {
    read(item) {
      const bookmark = item.motivation === 'bookmarking' || !item.motivation;
      if (!bookmark && item.motivation !== 'highlighting') return null;
      const body = localText(item.body?.value);
      if ((item.body && item.body.type !== 'TextualBody') || body.length > 64_000 ||
          typeof item.id !== 'string' || !/^[a-z][a-z0-9+.-]*:\S+$/i.test(item.id) || item.id.length > 512) return null;
      const positions = item.target.selector ? alternatives(item.target.selector, doc.body ?? doc.querySelector('body'), 0) : { start: 0, end: raw };
      if (!positions) return null;
      let at = mapPosition(positions.start);
      if (bookmark && at === mapPosition(raw)) {
        const last = slots.at(-1).node.data.replace(/\s/g, '');
        // Keep end-of-chapter bookmarks in their own chapter, including after an emoji.
        at -= /[\uDC00-\uDFFF]/u.test(last.slice(-1)) && last.length >= 2 ? 2 : 1;
      }
      const end = bookmark ? at : mapPosition(positions.end);
      if (!bookmark && at === end) return null;
      const kind = body.trim() ? 'note' : bookmark ? 'bookmark' : 'highlight';
      const created = typeof item.created === 'string' && item.created.length <= 64 && !Number.isNaN(Date.parse(item.created))
        ? item.created : undefined;
      return { id: item.id, kind, body, at, end, created,
        color: colorNames.includes(item.body?.color) ? item.body.color : undefined };
    },
    rawPosition(ordinal, end = false) {
      let low = 0, high = slots.length;
      while (low + 1 < high) {
        const middle = (low + high) >> 1;
        if (slots[middle].at < ordinal || (!end && slots[middle].at === ordinal)) low = middle;
        else high = middle;
      }
      const slot = slots[low];
      let at = slot.at, position = slot.raw;
      if (end && at === ordinal) return position;
      for (const char of slot.node.data) {
        if (!/\s/u.test(char)) {
          if (!end && at === ordinal) return position;
          at += char.length;
          if (end && at === ordinal) return position + 1;
        }
        position++;
      }
      return position;
    }
  };
}

export function makeAnnotation(mark, source, start, end, previous, generated, part) {
  const id = part ? `urn:yomitoki:annotation:${encodeURIComponent(mark.id)}:part-${part}` : mark.id;
  const item = {
    ...previous, id, type: 'Annotation', motivation: start === end ? 'bookmarking' : 'highlighting',
    created: mark.created ?? generated,
    target: { source, selector: [{ type: 'TextPositionSelector', start, end }] }
  };
  const keepBody = previous?.body?.type === 'TextualBody' && localText(previous.body.value) === mark.body;
  if (previous && localText(previous.body?.value) !== mark.body) item.modified = generated;
  if (mark.body || mark.color || previous?.body || mark.kind === 'highlight') {
    item.body = { ...previous?.body, type: 'TextualBody', format: 'text/plain', value: keepBody ? previous.body.value : mark.body ?? '' };
    if (mark.color || mark.kind === 'highlight') item.body.color = mark.color ?? 'yellow';
  }
  return item;
}

// Keep the original local ZIP records (including mimetype, fonts, and images).
// Remove the old annotation record entirely so deleted notes cannot remain in the copy.
export function embedAnnotations(bytes, original, items, options, metadata) {
  if (original.invalid) throw new Error('原 EPUB 的内嵌批注无法读取，无法安全合并。');
  const retained = new Map(original.items.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
  for (const id of options.knownIDs) retained.delete(id);
  for (const item of items) retained.set(item.id, item);
  const set = {
    ...original.set, '@context': context, id: original.set?.id ?? options.id,
    type: 'AnnotationSet', generated: options.generated,
    about: original.set?.about ?? Object.fromEntries([
      ['dc:title', metadata.title], ['dc:creator', metadata.author], ['dc:publisher', metadata.publisher],
      ['dc:date', metadata.published]
    ].filter(([, value]) => value)),
    items: [...retained.values(), ...original.items.filter(item => typeof item?.id !== 'string')]
  };
  const content = new TextEncoder().encode(JSON.stringify(set));
  if (content.length > bytesLimit || set.items.length > annotationLimit) throw new Error('可内嵌的批注数量或内容超出限额。');
  const entries = [];
  const layout = inspectZip(bytes, LIMITS, entry => entries.push(entry));
  const decoder = new TextDecoder();
  const previous = entries.filter(entry => decoder.decode(entry.name) === embeddedPath);
  if (previous.length > 1) throw new Error('原 EPUB 有重复的内嵌批注文件。');
  const sourceView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const removeStart = previous[0]?.local ?? layout.offset;
  const removeEnd = previous.length
    ? entries.reduce((next, entry) => entry.local > removeStart ? Math.min(next, entry.local) : next, layout.offset)
    : removeStart;
  if (previous.length && (entries.filter(entry => entry.local === removeStart).length !== 1 ||
      sourceView.getUint32(removeStart, true) !== 0x04034b50 ||
      removeStart + 30 + sourceView.getUint16(removeStart + 26, true) +
        sourceView.getUint16(removeStart + 28, true) + previous[0].compressed > removeEnd)) {
    throw new Error('原 EPUB 的批注目录与内容不一致。');
  }
  const removed = removeEnd - removeStart;
  const originalSize = previous[0]?.unpacked ?? 0;
  if (layout.count - previous.length + 1 > LIMITS.entries || layout.total - originalSize + content.length > LIMITS.unpacked) {
    throw new Error('导出后 EPUB 将超过大小或文件数量上限。');
  }
  const annotationZip = zipSync({ [embeddedPath]: content });
  const added = inspectZip(annotationZip);
  const kept = entries.filter(entry => entry !== previous[0]);
  const directorySize = kept.reduce((total, entry) => total + entry.end - entry.start, added.end - added.offset);
  const tail = new Uint8Array(added.offset + directorySize + bytes.length - layout.end);
  const view = new DataView(tail.buffer);
  tail.set(annotationZip.subarray(0, added.offset));
  let cursor = added.offset;
  for (const entry of kept) {
    tail.set(bytes.subarray(entry.start, entry.end), cursor);
    if (entry.local >= removeEnd) view.setUint32(cursor + 42, entry.local - removed, true);
    cursor += entry.end - entry.start;
  }
  tail.set(annotationZip.subarray(added.offset, added.end), cursor);
  view.setUint32(cursor + 42, layout.offset - removed, true);
  const end = added.offset + directorySize;
  tail.set(bytes.subarray(layout.end), end);
  view.setUint16(end + 8, kept.length + 1, true);
  view.setUint16(end + 10, kept.length + 1, true);
  view.setUint32(end + 12, directorySize, true);
  view.setUint32(end + 16, layout.offset - removed + added.offset, true);
  if (layout.offset - removed + tail.length > LIMITS.file) throw new Error('导出的 EPUB 超过 300 MB。');
  return { offset: layout.offset, removeStart, removeEnd, tail };
}
