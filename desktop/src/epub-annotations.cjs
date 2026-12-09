const { randomUUID } = require('node:crypto');

const compact = text => text.replace(/\s/gu, '');
const annotationID = note => note.epubID ?? `urn:uuid:${note.id.toLowerCase()}`;

class EpubOffsets {
  constructor(pages) {
    this.pages = pages;
    this.boundaries = [0];
    for (const page of pages) this.boundaries.push(this.boundaries.at(-1) + compact(page).length);
  }
  position(ordinal, isEnd) {
    if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal > this.boundaries.at(-1)) return null;
    let low = 0, high = this.pages.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.boundaries[middle + 1] < ordinal || (!isEnd && this.boundaries[middle + 1] === ordinal)) low = middle + 1;
      else high = middle;
    }
    if (low === this.pages.length) return null;
    let count = this.boundaries[low];
    for (const match of this.pages[low].matchAll(/\S/gu)) {
      if (!isEnd && count === ordinal) return { page: low, offset: match.index };
      count += match[0].length;
      if (isEnd && count === ordinal) return { page: low, offset: match.index + match[0].length };
      if (count > ordinal) return null;
    }
    return count === ordinal ? { page: low, offset: this.pages[low].length } : null;
  }
  ordinal(page, offset) {
    const text = this.pages[page];
    if (!Number.isInteger(offset) || offset < 0 || offset > (text?.length ?? -1) ||
        /[\uDC00-\uDFFF]/u.test(text[offset] ?? '')) return null;
    return this.boundaries[page] + compact(text.slice(0, offset)).length;
  }
  note(mark, bookID) {
    const start = this.position(mark.at, false);
    const end = mark.at === mark.end ? start : this.position(mark.end, true);
    if (!start || !end || end.page < start.page) return null;
    const excerpt = mark.at === mark.end ? undefined : start.page === end.page
      ? this.pages[start.page].slice(start.offset, end.offset)
      : [this.pages[start.page].slice(start.offset), ...this.pages.slice(start.page + 1, end.page),
         this.pages[end.page].slice(0, end.offset)].join('\n\n');
    return { id: randomUUID(), bookID, page: start.page, excerpt: excerpt?.slice(0, 8000), body: mark.body,
      kind: mark.kind, start: start.offset, end: end.offset, endPage: end.page, epubID: mark.id,
      color: mark.color, created: mark.created };
  }
}

function importEpubNotes(book, marks, notes) {
  if (!marks?.length) return 0;
  const offsets = new EpubOffsets(book.pages);
  const known = new Set(book.importedEpubIDs);
  for (const note of notes) if (note.bookID === book.id) known.add(annotationID(note));
  let skipped = 0;
  for (const mark of marks) {
    if (known.has(mark.id)) continue;
    const note = offsets.note(mark, book.id);
    if (note) {
      notes.unshift(note);
      known.add(mark.id);
    } else skipped++;
  }
  book.importedEpubIDs = [...known];
  return skipped;
}

function embeddingFor(book, notes) {
  const offsets = new EpubOffsets(book.pages);
  const marks = notes.filter(note => note.bookID === book.id).map(note => {
    const text = book.pages[note.page];
    if (typeof text !== 'string') throw new Error('批注所在的章节不存在。');
    let start = note.start ?? 0, end = note.end ?? start, body = note.body;
    if (note.start === undefined && note.excerpt) {
      const found = text.indexOf(note.excerpt);
      if (found >= 0 && text.indexOf(note.excerpt, found + 1) < 0) {
        start = found; end = found + note.excerpt.length;
      } else body = [body, note.excerpt].filter(Boolean).join('\n\n');
    }
    const at = offsets.ordinal(note.page, start), limit = offsets.ordinal(note.endPage ?? note.page, end);
    if (at === null || limit === null || limit < at || body.length > 64_000) {
      throw new Error('有批注的位置无效或正文过长。');
    }
    return { id: annotationID(note), kind: note.kind ?? 'note', body, at, end: limit,
      color: note.color, created: note.created };
  });
  return { id: `urn:uuid:${book.id}`, generated: new Date().toISOString(), text: compact(book.pages.join('')),
    knownIDs: book.importedEpubIDs ?? [], marks };
}

module.exports = { importEpubNotes, embeddingFor };
