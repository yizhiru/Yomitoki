const $ = id => document.getElementById(id);
const api = window.yomitoki;
let importing = false;
let state, view = 'reading', selection, chatSelection, messages = [], questionDraft = '', draftSelection, result, busy = false, uiGeneration = 0, noticeTimer;
let notesBookID, historyBookID, noteDraft, bookInfoID, contextBookID;
let readingSection, readingOffset = 0, visiblePage = 0, visiblePageCount = 1;
let pdfSession, textPDFBook;
let restoreReadingPosition = false, lastScrollTop = 0, pendingReadingProgress, readingProgressTimer;
let searchBookID, readingSearchOpen = false, readingMatches = [], matchIndex = -1, searchCompleted = false, jumpingToMatch = false;
const compactReader = matchMedia('(width < 1100px)');
let detailOverride, readingDetailActive = false;
function element(tag, text, className) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
function notice(text) { $('status').textContent = text; $('status').style.display = 'block'; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { $('status').style.display = 'none'; }, 5500); }
async function attempt(action) { try { return await action(); } catch (error) { notice(error.message); return null; } }
function button(label, click, className) { const node = element('button', label, className); node.addEventListener('click', () => attempt(click)); return node; }
const speechPreviewText = 'こんにちは。日本語の本を読みましょう。';
let speechStream;
let speechGeneration = 0, speechAudio, speechURL, speechText;
const speechVoices = new Map([[2, '四国めたん'], [3, 'ずんだもん'], [8, '春日部つむぎ'], [10, '雨晴はう']]);
let speechVoice = Number(localStorage.getItem('speechVoice'));
if (!speechVoices.has(speechVoice)) speechVoice = 2;
$('speech-voice').value = String(speechVoice);
function speechCredit() { return `VOICEVOX:${speechVoices.get(speechVoice)}`; }
function speechStatus(message) {
  $('speech-status').hidden = false;
  $('speech-message').textContent = message;
  $('speech-settings-message').textContent = message;
  $('speech-credit').textContent = speechCredit();
  $('speech-settings-credit').textContent = speechCredit();
}
function releaseSpeechAudio() {
  if (speechStream) {
    speechStream.context.close().catch(() => {});
    speechStream = undefined;
  }
  if (speechAudio) { speechAudio.pause(); speechAudio.removeAttribute('src'); speechAudio.load(); speechAudio = undefined; }
  if (speechURL) { URL.revokeObjectURL(speechURL); speechURL = undefined; }
}
function finishSpeech() {
  releaseSpeechAudio();
  speechText = undefined;
  refreshSpeechButtons();
  speechStatus('朗读完成');
}
function failSpeech(error) {
  speechGeneration++;
  releaseSpeechAudio();
  speechText = undefined;
  speechStatus(error.message || '朗读失败，请重试。');
  refreshSpeechButtons();
  api.call('speech-stop').catch(() => {});
}
function playSpeechBlock(pcm, token) {
  if (!speechStream) {
    const context = new AudioContext();
    speechStream = { context, nextTime: 0, pending: 0, complete: false };
    context.resume().catch(error => { if (token === speechGeneration) failSpeech(error); });
  }
  const stream = speechStream;
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
  const buffer = stream.context.createBuffer(1, samples.length, 24000);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
  const node = stream.context.createBufferSource();
  node.buffer = buffer;
  node.connect(stream.context.destination);
  node.onended = () => {
    node.disconnect();
    if (speechStream !== stream) return;
    stream.pending--;
    if (stream.complete && !stream.pending) finishSpeech();
  };
  const start = Math.max(stream.nextTime, stream.context.currentTime);
  node.start(start);
  stream.nextTime = start + buffer.duration;
  stream.pending++;
}
async function stopSpeech() {
  speechGeneration++;
  speechText = undefined;
  releaseSpeechAudio();
  $('speech-status').hidden = true;
  $('speech-settings-message').textContent = '';
  refreshSpeechButtons();
  await api.call('speech-stop');
}
async function speak(text) {
  $('selection-toolbar').hidden = true;
  if (speechText === text) { await stopSpeech(); return; }
  const token = ++speechGeneration;
  const replacing = Boolean(speechText);
  speechText = text;
  refreshSpeechButtons();
  releaseSpeechAudio();
  if (replacing) await api.call('speech-stop');
  if (token !== speechGeneration) return;
  speechStatus('正在准备朗读…');
  try {
    const wav = await api.call('speech', { text, style: speechVoice, token });
    if (token !== speechGeneration) return;
    if (wav === null) {
      if (!speechStream) throw new Error('未收到朗读音频。');
      speechStream.complete = true;
      if (!speechStream.pending) finishSpeech();
      return;
    }
    speechURL = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
    speechAudio = new Audio(speechURL);
    speechAudio.onended = () => {
      if (token !== speechGeneration) return;
      finishSpeech();
    };
    await speechAudio.play();
    if (token === speechGeneration) speechStatus('正在朗读');
  } catch (error) {
    if (token !== speechGeneration) return;
    failSpeech(error);
  }
}
function setButtonIcon(control, label, icon) {
  if (!control.firstElementChild) control.append($('button-icon').content.cloneNode(true));
  control.firstElementChild.firstElementChild.setAttribute('href', '#icon-' + icon);
  control.setAttribute('aria-label', label);
  control.title = label;
}
function updateSpeechButton(control) {
  const playing = control.dataset.speechText === speechText;
  setButtonIcon(control, playing ? '停止朗读' : control.dataset.label, playing ? 'stop' : 'speaker');
}
function refreshSpeechButtons() {
  document.querySelectorAll('[data-speech-text]').forEach(updateSpeechButton);
  setButtonIcon($('speech-stop'), speechText ? '停止朗读' : '关闭', speechText ? 'stop' : 'close');
}
function configureSpeechButton(control, text, label) {
  control.dataset.speechText = text;
  control.dataset.label = label;
  updateSpeechButton(control);
  return control;
}
function speechButton(text, label = '朗读') {
  return configureSpeechButton(button('', () => speak(text), 'speech-button'), text, label);
}
configureSpeechButton($('speech-preview'), speechPreviewText, '下载并试听');
$('speech-stop').addEventListener('click', () => attempt(stopSpeech));
$('speech-voice').addEventListener('change', () => attempt(async () => {
  await stopSpeech();
  speechVoice = Number($('speech-voice').value);
  localStorage.setItem('speechVoice', String(speechVoice));
  $('speech-settings-credit').textContent = speechCredit();
}));
$('speech-settings-credit').textContent = speechCredit();
$('speech-preview').addEventListener('click', () => attempt(() => speak(speechPreviewText)));
api.onSpeechProgress(progress => {
  if (!speechText) return;
  if (progress.state === 'audio') {
    if (progress.token !== speechGeneration) return;
    try {
      const starting = !speechStream;
      playSpeechBlock(progress.pcm, progress.token);
      if (starting) speechStatus('正在朗读');
    } catch (error) { failSpeech(error); }
  } else if (progress.state === 'downloading') speechStatus(`正在下载语音资源 ${Math.floor(progress.done / progress.total * 100)}% · 首次约 83 MB`);
  else if (progress.state === 'synthesizing' && !speechStream) speechStatus('正在合成语音…');
});
window.addEventListener('pagehide', () => { releaseSpeechAudio(); api.call('speech-stop').catch(() => {}); });

function currentBook() {
  if (!state || state.current === null) return undefined;
  return state.books.find(book => book.id === state.current) ?? state.books.find(book => !book.removedFromShelf);
}
function showsOriginal(book) {
  return view === 'reading' && book?.kind === 'PDF' && Boolean(book.pdfAsset) && textPDFBook !== book.id;
}
function setOriginalPDFPage(page, keepDetail = false) {
  const book = currentBook();
  if (!pdfSession || pdfSession.id !== book?.id || book.page === page) return;
  pdfSession.page = book.page = page;
  book.readingOffset = readingOffset = 0;
  selection = null;
  cancelQuery();
  clearDetail(keepDetail);
  $('selection-toolbar').hidden = true;
  $('page-number').value = page + 1;
  layoutReadingPages();
  return api.call('pdf-page', { bookID: book.id, page });
}
function updateOriginalPDF(book) {
  const original = showsOriginal(book);
  $('pdf-area').hidden = !original;
  $('pdf-mode').hidden = book?.kind !== 'PDF';
  $('pdf-mode').textContent = !book?.pdfAsset ? '载入原页…' : original ? '文本精读' : '查看原页';
  if (pdfSession && (!original || pdfSession.id !== book.id || pdfSession.asset !== book.pdfAsset)) {
    const previous = pdfSession;
    pdfSession = null;
    previous.controller.abort();
  }
  if (!original) return;
  if (pdfSession) {
    const viewer = pdfSession.viewer;
    if (pdfSession.page !== book.page && viewer?.pagesCount) viewer.currentPageNumber = book.page + 1;
    pdfSession.page = book.page;
    return;
  }
  const session = { id: book.id, asset: book.pdfAsset, page: book.page, controller: new AbortController() };
  pdfSession = session;
  (async () => {
    const [{ openOriginalPDF }, bytes] = await Promise.all([import('./pdf-original.mjs'), api.call('pdf-original', { bookID: book.id })]);
    session.viewer = await openOriginalPDF($('pdf-scroll'), bytes, {
      signal: session.controller.signal, page: () => currentBook().page,
      onPage(page) {
        if (session === pdfSession) attempt(() => setOriginalPDFPage(page));
      }
    });
  })().catch(() => {
    if (session !== pdfSession) return;
    textPDFBook = book.id;
    sync(state);
    notice('无法显示 PDF 原页，请重新导入原文件。');
  });
}
function bookTitle(book) { return book.metadata?.title || book.name.replace(/\.(pdf|epub|mobi|txt)$/i, '') || book.name; }
function selectionPayload(start, end) { const book = currentBook(); return { bookID: book.id, page: book.page, start, end }; }
function cancelQuery() { uiGeneration++; busy = false; api.call('cancel').catch(() => {}); }
function updateDetailVisibility() {
  const reading = view === 'reading' && Boolean(currentBook());
  const visible = view === 'notebook' || (reading && (detailOverride ?? (!compactReader.matches || readingDetailActive)));
  $('workspace').classList.toggle('detail-hidden', !visible);
  $('detail').hidden = $('detail-split').hidden = !visible;
  const toggle = $('toggle-detail');
  toggle.hidden = !reading;
  const label = visible ? '收起右栏' : '展开右栏';
  toggle.setAttribute('aria-label', label);
  toggle.title = label;
  toggle.setAttribute('aria-expanded', String(visible));
}
function showReadingDetail() {
  readingDetailActive = true;
  if (detailOverride === false) detailOverride = undefined;
  updateDetailVisibility();
}
compactReader.addEventListener('change', () => {
  detailOverride = undefined;
  updateDetailVisibility();
});
$('toggle-detail').addEventListener('click', () => {
  detailOverride = $('detail').hidden;
  updateDetailVisibility();
});
let annotationKey, readerSegments = [];
function renderReadingText(text, annotations = [], markdown) {
  CSS.highlights.delete('jlpt-core');
  const reader = $('reader');
  reader.classList.toggle('markdown', Boolean(markdown));
  const fragment = document.createDocumentFragment();
  readerSegments = [];
  const appendText = (parent, start, end) => {
    if (start >= end) return;
    const node = document.createTextNode(text.slice(start, end));
    parent.append(node);
    readerSegments.push({ node, start, end });
  };
  let cursor = 0, annotationIndex = 0;
  const blocks = markdown ?? [{ start: 0, end: text.length }];
  for (const block of blocks) {
    const { start, end, kind, depth, spans = [] } = block;
    if (start < cursor || end < start || end > text.length) continue;
    appendText(fragment, cursor, start);
    const tag = kind === 'heading' ? `h${Math.max(1, Math.min(6, depth))}` :
      kind === 'quote' ? 'blockquote' : kind === 'code' ? 'pre' :
      kind === 'rule' || kind === 'table' || kind === 'tableHeading' ? 'div' : 'p';
    const container = markdown ? element(tag) : fragment;
    if (markdown) {
      container.className = `md-${kind}`;
      if (kind === 'list') container.style.paddingInlineStart = `${Math.min(4, Math.max(0, depth)) * 16}px`;
      if (kind === 'rule') container.setAttribute('role', 'separator');
    }
    let spanIndex = 0;
    const append = (parent, from, to) => {
      while (from < to) {
        while (spans[spanIndex] && start + spans[spanIndex].end <= from) spanIndex++;
        const span = spans[spanIndex];
        if (!span || start + span.start >= to) { appendText(parent, from, to); return; }
        if (from < start + span.start) appendText(parent, from, start + span.start);
        from = Math.max(from, start + span.start);
        const limit = Math.min(to, start + span.end);
        let wrapper = parent;
        if (span.href && /^https?:\/\//i.test(span.href)) {
          const link = element('a');
          link.href = span.href;
          wrapper.append(link);
          wrapper = link;
        }
        for (const [name, tag] of [['strong', 'strong'], ['em', 'em'], ['del', 'del'], ['code', 'code'], ['image', 'span']]) {
          if (!span.traits.includes(name)) continue;
          const inline = element(tag, undefined, name === 'image' ? 'md-image-description' : undefined);
          wrapper.append(inline);
          wrapper = inline;
        }
        appendText(wrapper, from, limit);
        from = limit;
      }
    };
    let offset = start;
    for (; annotationIndex < annotations.length && annotations[annotationIndex].start < end; annotationIndex++) {
      const note = annotations[annotationIndex];
      if (note.start < offset || note.end > end) continue;
      append(container, offset, note.start);
      const word = element(note.kana ? 'ruby' : 'span', undefined, note.saved ? 'saved-word' : undefined);
      let position = note.start;
      for (const [from, to] of note.highlights ?? []) {
        append(word, position, from);
        const mark = element('span', undefined, 'saved-word');
        append(mark, from, to);
        word.append(mark);
        position = to;
      }
      append(word, position, note.end);
      if (note.kana) word.append(element('rt', note.kana));
      container.append(word);
      offset = note.end;
    }
    append(container, offset, end);
    if (markdown) fragment.append(container);
    cursor = end;
  }
  appendText(fragment, cursor, text.length);
  reader.replaceChildren(fragment);
}
function paintReadingRanges(name, ranges, priority) {
  CSS.highlights.delete(name);
  if (!ranges.length) return;
  const highlight = new Highlight();
  highlight.priority = priority;
  let index = 0;
  for (const [start, end] of ranges) {
    while (readerSegments[index]?.end <= start) index++;
    for (let i = index; i < readerSegments.length && readerSegments[i].start < end; i++) {
      const segment = readerSegments[i];
      const range = new Range();
      range.setStart(segment.node, Math.max(start, segment.start) - segment.start);
      range.setEnd(segment.node, Math.min(end, segment.end) - segment.start);
      highlight.add(range);
    }
  }
  if (highlight.size) CSS.highlights.set(name, highlight);
}
function refreshEpubHighlights(book) {
  const ranges = [];
  if (book?.kind === 'EPUB') {
    const length = book.pages[book.page].length;
    for (const note of state.notes) {
      const endPage = note.endPage ?? note.page;
      if (note.bookID !== book.id || note.kind === 'bookmark' || note.start == null || note.end == null ||
          book.page < note.page || book.page > endPage) continue;
      const start = book.page === note.page ? note.start : 0;
      const end = book.page === endPage ? note.end : length;
      if (start >= 0 && start < end && end <= length) ranges.push([start, end]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  paintReadingRanges('epub-annotation', ranges, -1);
}
function refreshReadingAnnotations(book) {
  if (!book) { annotationKey = undefined; return; }
  const { highlightSavedWords = true, showReadingKana = true, highlightJLPTWords, jlptHighlightLevels } = state.settings;
  const saved = highlightSavedWords ? state.words.map(word => word.definition.head) : [];
  const levels = highlightJLPTWords ? jlptHighlightLevels : [];
  const key = JSON.stringify([book.id, book.page, book.readingRevision, saved, showReadingKana, levels]);
  if (annotationKey === key) return;
  annotationKey = key;
  if (!levels.length) CSS.highlights.delete('jlpt-core');
  if (!saved.length && !showReadingKana && !levels.length && !$('reader').querySelector('ruby, .saved-word')) return;
  const payload = { bookID: book.id, page: book.page };
  attempt(async () => {
    const { readings, jlpt } = await api.call('reading-annotations', payload);
    if (annotationKey !== key) return;
    captureReadingScroll();
    const selected = readerSelection()?.payload;
    renderReadingText(book.pages[book.page], readings, book.markdown?.[book.page]);
    paintReadingRanges('jlpt-core', jlpt, -2);
    refreshEpubHighlights(currentBook());
    if (selected) {
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(sourceRange(selected.start, selected.end));
    }
    const match = readingMatches[matchIndex];
    if (match?.page === book.page) CSS.highlights.set('reading-match', new Highlight(sourceRange(match.start, match.end)));
    restoreReadingPosition = true;
    layoutReadingPages();
  });
}
function sourcePoint(offset, end) {
  let low = 0, high = readerSegments.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    const boundary = readerSegments[middle].end;
    if (boundary < offset || (!end && boundary === offset)) low = middle + 1;
    else high = middle;
  }
  const segment = readerSegments[low];
  return [segment.node, offset - segment.start];
}
function sourceRange(start, end) {
  const range = document.createRange();
  range.setStart(...sourcePoint(start, false));
  range.setEnd(...sourcePoint(end, true));
  return range;
}
function originalLength(range) {
  const contents = range.cloneContents();
  for (const rt of contents.querySelectorAll('rt')) rt.remove();
  return contents.textContent.length;
}
function sync(next) {
  if (!next) return;
  state = next; const book = currentBook();
  if (searchBookID !== book?.id) {
    searchBookID = book?.id;
    $('reading-query').value = '';
    resetReadingSearch();
  }
  $('version').textContent = `Yomitoki ${state.version}`;
  const showingRecords = view === 'notes' || view === 'history';
  const emptyReader = view === 'reading' && !book;
  const titles = { notes: '笔记本', history: '历史记录', notebook: `生词本 · ${state.words.length} 个词` };
  $('book-title').textContent = titles[view] ?? (book ? bookTitle(book) : '阅读');
  $('book-title').title = $('book-title').textContent;
  $('book-location').textContent = view === 'notebook' ? '收藏词义与阅读中的原句' : '';
  const section = book ? `${book.id}:${book.page}:${book.markdown ? book.readingRevision ?? 'md' : ''}` : null;
  if (readingSection !== section) {
    readingSection = section;
    renderReadingText(book?.pages[book.page] ?? '', [], book?.markdown?.[book.page]);
    readingOffset = book?.readingOffset ?? 0;
    restoreReadingPosition = Boolean(book);
  }
  $('reading-scroll').classList.toggle('paged', book?.kind === 'EPUB');
  $('page-number').value = book ? book.page + 1 : ''; $('page-number').max = book?.pages.length ?? 1;
  $('books').replaceChildren(...state.books.filter(item => !item.removedFromShelf).map(item => {
    const row = button(bookTitle(item), () => navigate(item.id, item.page), `book-item${item.id === book?.id ? ' active' : ''}`);
    row.title = bookTitle(item);
    if (item.id === book?.id) row.setAttribute('aria-current', 'true');
    row.addEventListener('contextmenu', event => {
      event.preventDefault();
      openBookContextMenu(event, row, item.id);
    });
    return row;
  }));
  $('reading-scroll').hidden = view !== 'reading' || emptyReader || showsOriginal(book);
  updateOriginalPDF(book);
  $('reading-empty').hidden = !emptyReader;
  $('notebook').hidden = view !== 'notebook';
  $('notes').hidden = !showingRecords;
  updateDetailVisibility();
  document.querySelector('.header-actions').hidden = view !== 'reading' || emptyReader;
  if (view !== 'reading' || emptyReader) $('reading-more-actions').hidePopover();
  $('reading-search').hidden = view !== 'reading' || emptyReader || !readingSearchOpen;
  for (const destination of ['reading', 'notebook', 'notes', 'history']) {
    const tab = $(`${destination}-tab`);
    tab.classList.toggle('active', view === destination);
    if (view === destination) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  applySettings();
  refreshEpubHighlights(book);
  for (const id of ['highlight-epub', 'bookmark-epub', 'export-epub']) $(id).hidden = book?.kind !== 'EPUB';
  $('highlight-epub').disabled = !readerSelection();
  refreshReadingAnnotations(showsOriginal(book) ? null : book);
  if (view === 'notebook') renderWords();
  if (showingRecords) renderRecords();
}
function applySettings() {
  const settings = state.settings;
  const root = document.documentElement.style;
  root.setProperty('--side', `${settings.sidebarWidth}px`); root.setProperty('--detail', `${settings.detailWidth}px`);
  root.setProperty('--font', `${settings.fontSize}px`); root.setProperty('--definition', `${settings.definitionSize}px`);
  layoutReadingPages();
}
function characterBounds(offset) {
  if (!readerSegments.length) return null;
  const start = Math.max(0, Math.min(offset, readerSegments.at(-1).end - 1));
  return sourceRange(start, start + 1).getBoundingClientRect();
}
function columnAt(offset, width) {
  const bounds = characterBounds(offset);
  return bounds ? Math.max(0, Math.floor((bounds.left - $('reader').getBoundingClientRect().left) / width)) : 0;
}
function queueReadingProgress(offset) {
  const book = currentBook();
  readingOffset = offset;
  pendingReadingProgress = { bookID: book.id, page: book.page, offset };
  if (!readingProgressTimer) readingProgressTimer = setTimeout(() => attempt(flushReadingProgress), 350);
}
function captureReadingScroll() {
  const book = currentBook();
  if (!book || view !== 'reading' || showsOriginal(book) || restoreReadingPosition || book.kind === 'EPUB') return;
  const viewport = $('reading-scroll');
  if (viewport.scrollTop === lastScrollTop) return;
  lastScrollTop = viewport.scrollTop;
  if (lastScrollTop <= 0) { queueReadingProgress(0); return; }
  const top = viewport.getBoundingClientRect().top;
  let low = 0, high = Math.max(0, book.pages[book.page].length - 1);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (characterBounds(middle).bottom <= top) low = middle + 1;
    else high = middle;
  }
  queueReadingProgress(low);
}
function takeReadingProgress() {
  clearTimeout(readingProgressTimer);
  readingProgressTimer = undefined;
  const progress = pendingReadingProgress;
  pendingReadingProgress = undefined;
  return progress;
}
async function flushReadingProgress() {
  const progress = takeReadingProgress();
  if (progress) await api.call('reading-progress', progress);
}
window.addEventListener('beforeunload', () => {
  captureReadingScroll();
  const progress = takeReadingProgress();
  if (progress) api.flushReadingProgress(progress);
});
function layoutReadingPages() {
  const book = currentBook();
  if (!book || view !== 'reading') return;
  const viewport = $('reading-scroll');
  const width = viewport.clientWidth;
  const paged = book.kind === 'EPUB' && width > 0;
  visiblePageCount = paged ? Math.max(1, Math.round(viewport.scrollWidth / width)) : 1;
  visiblePage = paged ? Math.min(visiblePageCount - 1, columnAt(readingOffset, width)) : 0;
  viewport.scrollLeft = visiblePage * width;
  if (restoreReadingPosition && width > 0) {
    if (!paged) {
      const bounds = readingOffset > 0 ? characterBounds(readingOffset) : null;
      viewport.scrollTop = bounds ? viewport.scrollTop + bounds.top - viewport.getBoundingClientRect().top : 0;
    }
    lastScrollTop = viewport.scrollTop;
    restoreReadingPosition = false;
  }
  $('previous').disabled = book.page <= 0 && visiblePage === 0;
  $('next').disabled = book.page >= book.pages.length - 1 && visiblePage >= visiblePageCount - 1;
  $('book-location').textContent = `${book.kind} · 第 ${book.page + 1} / ${book.pages.length} ${book.kind === 'PDF' ? '页' : '节'}`
    + (paged ? ` · 页 ${visiblePage + 1} / ${visiblePageCount}` : '');
}
function turnPage(direction) {
  const book = currentBook(), target = visiblePage + direction;
  if (!book) return;
  const pdf = pdfSession?.viewer;
  if (showsOriginal(book) && pdf?.pagesCount) {
    const next = book.page + 1 + direction;
    if (next < 1 || next > pdf.pagesCount) return;
    window.getSelection()?.removeAllRanges();
    pdf.currentPageNumber = next;
    return setOriginalPDFPage(next - 1);
  }
  // Keep the EPUB measure stable while advancing to an offset computed at this width.
  const keepDetail = book.kind === 'EPUB' && compactReader.matches && !$('detail').hidden;
  if (target < 0 || target >= visiblePageCount) {
    const section = book.page + direction;
    if (section < 0 || section >= book.pages.length) return;
    return navigate(book.id, section, book.kind === 'EPUB' && direction < 0 ? Number.MAX_SAFE_INTEGER : 0, { keepDetail });
  }
  const width = $('reading-scroll').clientWidth;
  let low = 0, high = book.pages[book.page].length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (columnAt(middle, width) < target) low = middle + 1;
    else high = middle;
  }
  queueReadingProgress(low);
  CSS.highlights.delete('reading-match');
  cancelQuery(); selection = null; $('selection-toolbar').hidden = true; clearDetail(keepDetail);
  window.getSelection()?.removeAllRanges();
  layoutReadingPages();
}
new ResizeObserver(layoutReadingPages).observe($('reading-scroll'));
function clearDetail(keepOpen = false) {
  result = null; chatSelection = null;
  readingDetailActive = keepOpen;
  updateDetailVisibility();
  const detail = $('detail-body');
  if (view !== 'reading') { detail.replaceChildren(); return; }
  detail.replaceChildren(element('h2', '在原句里学日语', 'reading-guide-title'),
    element('p', '选中单词查看原句和释义。遇到难句，点击选文旁的对话图标即可分析或追问。', 'muted'));
}
async function navigate(bookID, page, offset, { keepDetail = false } = {}) {
  captureReadingScroll();
  await flushReadingProgress();
  CSS.highlights.delete('reading-match');
  cancelQuery(); selection = null; $('selection-toolbar').hidden = true; view = 'reading'; clearDetail(keepDetail);
  const next = await api.call('navigate', { bookID, page, offset });
  takeReadingProgress();
  const target = next.books.find(book => book.id === bookID);
  if (offset > 0 && target.kind === 'PDF') textPDFBook = target.id;
  readingOffset = target.readingOffset ?? 0;
  restoreReadingPosition = true;
  window.getSelection()?.removeAllRanges();
  sync(next);
}
function updateReadingSearch() {
  $('reading-search-status').textContent = matchIndex >= 0 ? `${matchIndex + 1} / ${readingMatches.length}`
    : searchCompleted && !readingMatches.length ? '没有匹配' : '';
  $('previous-match').disabled = jumpingToMatch || matchIndex <= 0;
  $('next-match').disabled = jumpingToMatch || matchIndex + 1 >= readingMatches.length;
}
function resetReadingSearch() {
  readingMatches = [];
  matchIndex = -1;
  searchCompleted = false;
  CSS.highlights.delete('reading-match');
  updateReadingSearch();
}
async function jumpToMatch(index) {
  const match = readingMatches[index];
  if (!match || jumpingToMatch) return;
  jumpingToMatch = true;
  updateReadingSearch();
  try {
    if (showsOriginal(currentBook())) textPDFBook = currentBook().id;
    await navigate(currentBook().id, match.page, match.start);
    if (readingMatches[index] !== match || !readingSearchOpen || view !== 'reading') return;
    matchIndex = index;
    const range = sourceRange(match.start, match.end);
    CSS.highlights.set('reading-match', new Highlight(range));
    if (currentBook().kind !== 'EPUB') {
      const viewport = $('reading-scroll');
      viewport.scrollTop += range.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientHeight / 3;
    }
  } finally {
    jumpingToMatch = false;
    updateReadingSearch();
  }
}
function findInBook() {
  if (!state || jumpingToMatch) return;
  resetReadingSearch();
  const query = $('reading-query').value.trim();
  if (!query) return;
  const pattern = new RegExp(RegExp.escape(query), 'giu');
  currentBook().pages.forEach((text, page) => {
    for (const match of text.matchAll(pattern)) {
      readingMatches.push({ page, start: match.index, end: match.index + match[0].length });
    }
  });
  searchCompleted = true;
  updateReadingSearch();
  return jumpToMatch(0);
}
function setReadingSearchOpen(open) {
  readingSearchOpen = open;
  $('reading-search').hidden = !open;
  $('open-reading-search').setAttribute('aria-expanded', open);
  if (open) $('reading-query').focus();
  else {
    resetReadingSearch();
    $('open-reading-search').focus();
  }
}
async function importBook() {
  if (importing) return;
  importing = true; $('import').disabled = true; $('import').textContent = '正在导入…'; $('cancel-import').hidden = false;
  try {
    captureReadingScroll();
    await flushReadingProgress();
    const next = await api.call('import');
    if (next) {
      cancelQuery(); view = 'reading'; textPDFBook = undefined; selection = null; readingOffset = 0; clearDetail(); sync(next);
      const skipped = currentBook()?.skippedEpubMarks;
      if (skipped) notice(`正文已导入，有 ${skipped} 条内嵌批注无法读取或定位。`);
    }
  } finally {
    importing = false; $('import').disabled = false; $('import').textContent = '导入文件'; $('cancel-import').hidden = true;
  }
}
function section(title, text, className, heading = 'h3') {
  const wrapper = element('section');
  wrapper.append(element(heading, title), element(className === 'diagram' ? 'pre' : 'p', text, className));
  return wrapper;
}
function original(selected) { return section('原文', selected.text, 'original'); }
function wordOriginal(context, selection) {
  const box = element('section', undefined, 'word-context');
  const sentence = element('blockquote');
  sentence.lang = 'ja';
  const word = element('mark', context.word);
  if (Array.from(context.word).length <= 12) word.className = 'short-word';
  const before = Array.from(context.before.trimStart());
  const after = Array.from(context.after.trimEnd());
  const limit = 30;
  sentence.append(before.length > limit ? '…' + before.slice(-limit).join('') : before.join(''),
    word, after.length > limit ? after.slice(0, limit).join('') + '…' : after.join(''));
  const book = state.books.find(item => item.id === selection.bookID);
  const footer = element('div', undefined, 'word-context-footer');
  const citation = element('div', undefined, 'word-citation');
  citation.append(element('span', book ? bookTitle(book) : selection.filename),
    element('span', noteLocation(selection, selection.page)));
  footer.append(citation, button('追问', () => showChat(selection)));
  box.append(element('h3', '原句'), sentence, footer);
  return box;
}
function dictionaryLanguage(label, text, language) {
  const block = element('div', undefined, `dictionary-language dictionary-language-${language}`);
  const paragraph = element('p', text);
  paragraph.lang = language;
  const marker = element('span', label);
  marker.setAttribute('aria-label', language === 'zh' ? '中文释义' : '日文释义');
  block.append(marker, paragraph);
  return block;
}
function importedDictionarySection(name, text, definition) {
  const meikyo = /明[鏡镜]|meiky[oō]/i.test(definition.dictionaryName || '');
  const groupTitle = /^[（(][一二三四五六七八九十]+[）)]/;
  if (!/^(?:[①-⑳㉑-㉟㊱-㊿◯]$|▲[ \t]*「|\/[^\S\n]+\S)/m.test(text) &&
      !(meikyo && text.split('\n').some(line => groupTitle.test(line.trim())))) return section(name, text);
  const wrapper = element('section', undefined, 'dictionary-content');
  wrapper.append(element('h3', name));
  const lines = text.split('\n');
  let prose = [], examples, sense;
  let category, headLine = lines[0], nextIsHead = false;
  const target = () => sense || category || wrapper;
  const flushProse = () => {
    if (prose.length) target().append(element('p', prose.join('\n'), 'dictionary-prose'));
    prose = [];
  };
  const finishSense = () => {
    flushProse();
    sense = examples = undefined;
  };
  const startSense = label => {
    finishSense();
    sense = element('section', undefined, 'dictionary-sense');
    sense.append(element('h4', label));
    (category || wrapper).append(sense);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1]?.trim() || '';
    if (nextIsHead && line) { headLine = line; nextIsHead = false; }
    const japanese = /^▲\s*(「.*」)$/.exec(line)?.[1];
    // The saved Meikyo text retains source sense numbers, slash-prefixed glosses and example markers.
    if (!line) {
      finishSense();
      if (meikyo) { category = undefined; nextIsHead = true; }
    } else if (meikyo && groupTitle.test(line.trim())) {
      finishSense();
      const first = !category;
      category = element('details', undefined, 'dictionary-category');
      category.open = first;
      category.append(element('summary', line.trim()));
      wrapper.append(category);
    } else if (/^(?:[①-⑳㉑-㉟㊱-㊿◯]|5[1-9])$/.test(line)) {
      startSense(line === '◯' ? '释义' : `义项 ${line}`);
    } else if (/^（[一二三四五六七八九十]+）/.test(line)) {
      finishSense();
      wrapper.append(element('h4', line, 'dictionary-sense-group'));
    } else if (japanese && next && !next.startsWith('▲') && !(meikyo && groupTitle.test(next))) {
      flushProse();
      if (!examples) {
        const group = element('div', undefined, 'dictionary-example-group');
        examples = element('ul', undefined, 'dictionary-examples');
        group.append(element(sense ? 'h5' : 'h4', '例句'), examples);
        target().append(group);
      }
      const pair = element('li');
      const expanded = meikyoExampleSpeech(japanese, headLine ?? '', { text: definition.head, reading: definition.reading });
      const original = element('p', japanese, 'example-japanese');
      original.lang = 'ja';
      const translation = element('p', next, 'example-chinese');
      translation.lang = 'zh';
      pair.append(original, speechButton(expanded, '朗读例句'), translation);
      examples.append(pair);
      i++;
    } else if (/^\/\s+\S/.test(next)) {
      if (!sense) startSense('释义');
      flushProse();
      examples = undefined;
      const meaning = element('div', undefined, 'dictionary-meaning');
      meaning.append(dictionaryLanguage('日', line, 'ja'),
        dictionaryLanguage('中', next.slice(1).trim(), 'zh'));
      sense.append(meaning);
      i++;
    } else {
      examples = undefined;
      prose.push(line);
    }
  }
  finishSense();
  return wrapper;
}
function hasMeaning(definition) {
  return Boolean(definition.english || definition.chinese || definition.dictionaryText);
}
function modelDefinitionContent(definition, displayedHead) {
  const chinese = definition.chinese.trim();
  const lineBreak = chinese.indexOf('\n');
  const note = definition.modelNote ?? (lineBreak === -1 ? '' : chinese.slice(lineBreak + 1).trim());
  let meaning = chinese;
  if (definition.modelNote == null && lineBreak !== -1) meaning = chinese.slice(0, lineBreak);
  else if (note && chinese.endsWith('\n' + note)) meaning = chinese.slice(0, -(note.length + 1));
  const card = element('div', undefined, 'model-definition');
  card.append(element('h3', '大模型释义', 'definition-source-heading'),
    section('中文语境释义', meaning, 'model-meaning', 'h4'));
  if (definition.head !== displayedHead) {
    const reading = definition.reading && definition.reading !== definition.head ? `（${definition.reading}）` : '';
    card.append(section('基本形', definition.head + reading, undefined, 'h4'));
  }
  if (note) card.append(section('补充说明', note, undefined, 'h4'));
  if (definition.etymology) card.append(section('词源', definition.etymology, undefined, 'h4'));
  if (definition.source) card.append(element('small', `AI · ${definition.source}`));
  return card;
}
function definitionBody(definition, selectedWord, saveButton) {
  const fromModel = Boolean(definition.source && definition.source !== '离线词典');
  const head = fromModel ? (selectedWord || definition.head) : definition.head;
  const wrapper = element('div');
  const heading = element('div', undefined, 'definition-heading');
  const links = element('div', undefined, 'definition-heading-actions');
  links.append(button('moji 词典', () => api.call('moji', { word: head }), 'dictionary-link'),
    speechButton(definition.reading || head, '朗读单词'));
  const term = element('div', undefined, 'definition-term');
  term.append(element('h2', head));
  if (saveButton) term.append(saveButton);
  heading.append(term, links);
  wrapper.append(heading);
  if (definition.reading && definition.reading !== head) wrapper.append(element('p', definition.reading, 'reading'));
  const localChinese = !fromModel && definition.chinese;
  const local = element('section', undefined, 'local-definition');
  if (definition.english || definition.pos?.length) {
    local.append(element('h3', '本地词典', 'definition-source-heading'));
    if (definition.english) local.append(section('英文释义 · JMdict', definition.english, undefined, 'h4'));
    if (definition.pos?.length) local.append(section('词性 · JMdict', definition.pos.join(' · '), undefined, 'h4'));
  }
  const imported = definition.dictionaryText
    ? importedDictionarySection(`本地词典 · ${definition.dictionaryName}`, definition.dictionaryText, definition)
    : null;
  const model = fromModel && definition.chinese;
  if (model) wrapper.append(modelDefinitionContent(definition, head));
  if (localChinese) {
    const core = section('内置中文释义', localChinese, 'model-meaning');
    core.className = 'core-definition';
    wrapper.append(core);
  }
  const primaryDictionary = !model && !localChinese ? (imported ?? (definition.english ? local : null)) : null;
  if (primaryDictionary) wrapper.append(primaryDictionary);
  if (!hasMeaning(definition)) wrapper.append(element('p', '离线词典未找到释义。'));
  if (local.childElementCount && primaryDictionary !== local) wrapper.append(local);
  if (imported && primaryDictionary !== imported) wrapper.append(imported);
  if (!fromModel && definition.etymology) wrapper.append(section('词源', definition.etymology));
  if (definition.dictionaryName && !definition.dictionaryText) {
    wrapper.append(element('p', definition.dictionaryName, 'source'));
  }
  return wrapper;
}
function renderResult(value) {
  const detail = $('detail-body'); detail.replaceChildren(); result = value;
  if (value.definition) {
    const wordID = value.definition.head + '\n' + value.definition.reading;
    const saved = state.words.find(word => word.id === wordID)?.examples.find(example =>
      example.bookID === value.selection.bookID && example.page === value.selection.page && example.start === value.selection.start);
    const unchanged = saved?.definition && (JSON.stringify(saved.definition) === JSON.stringify(value.definition)
      || (saved.definition.source && value.type === 'dictionary'));
    const save = button('', async () => {
      save.disabled = true;
      try {
        sync(await api.call('save-word'));
        setButtonIcon(save, '已保存这条例句', 'saved');
        notice('已保存到生词本');
      } catch (error) {
        save.disabled = false;
        throw error;
      }
    }, 'save-word');
    setButtonIcon(save, unchanged ? '已保存这条例句' : saved ? '更新这条例句' : '保存到生词本', unchanged ? 'saved' : 'bookmark');
    save.disabled = Boolean(unchanged);
    detail.append(definitionBody(value.definition, value.selection.text, save), wordOriginal(value.context, value.selection));
    return;
  } else if (value.analysis) {
    const analysis = value.analysis;
    detail.append(element('h2', '长句分析'), original(value.selection),
      button('追问', () => showChat(value.selection)),
      section('中文译文', analysis.translation), section('主干结构', analysis.mainStructure));
    if (analysis.modifiers.length) detail.append(section('修饰层级', analysis.modifiers.join('\n\n')));
    detail.append(section('结构嵌套图解', analysis.diagram, 'diagram'));
    if (analysis.grammarPoints.length) detail.append(section('语法难点', analysis.grammarPoints.join('\n\n')));
    if (analysis.notes) detail.append(section('歧义与省略', analysis.notes));
    if (value.serviceName) detail.append(element('small', value.serviceName));
    if (!value.saved) detail.append(button('重新分析', () => runAction('analysis', true, value.selection)));
  }
}
function sameSelection(a, b) {
  return a && b && a.bookID === b.bookID && a.page === b.page && a.start === b.start && a.end === b.end;
}
async function runAction(action, refresh = false, selected = selection) {
  if (!selected) return;
  showReadingDetail();
  cancelQuery(); const id = uiGeneration; busy = true; $('selection-toolbar').hidden = true; chatSelection = null;
  const detail = $('detail-body');
  const previous = sameSelection(result?.selection, selected) ? result : null;
  if (!previous) result = null;
  const progress = element('div', undefined, 'query-progress');
  progress.append(element('p', '正在查询…', 'busy'),
    button('停止', () => {
      cancelQuery();
      if (previous) renderResult(previous);
      else clearDetail();
    }));
  if (previous?.definition) {
    renderResult(previous);
    detail.querySelectorAll('.save-word, .word-context button').forEach(control => { control.disabled = true; });
    detail.prepend(progress);
  } else detail.replaceChildren(progress);
  try {
    const value = await api.call(action, { selection: selected, refresh });
    if (id === uiGeneration) {
      renderResult(value);
      if (action === 'dictionary') $('detail').scrollTop = 0;
    }
  } catch (error) {
    if (id === uiGeneration) {
      const failure = element('div', undefined, 'query-progress');
      failure.append(element('p', error.message, 'muted'), button('重试', () => runAction(action, refresh, selected)));
      if (action === 'analysis') failure.append(button('打开设置', openSettings));
      if (previous) { renderResult(previous); detail.prepend(failure); }
      else detail.replaceChildren(failure);
    }
  } finally { if (id === uiGeneration) busy = false; }
}
async function showChat(selected = selection) {
  if (!selected) return;
  showReadingDetail();
  cancelQuery(); const id = uiGeneration;
  if (!sameSelection(draftSelection, selected)) questionDraft = '';
  draftSelection = selected;
  $('selection-toolbar').hidden = true;
  const history = await api.call('chat-history', selected);
  if (id !== uiGeneration) return;
  chatSelection = history.selection;
  messages = history.messages;
  renderChat();
  $('detail').scrollTop = 0;
}
function renderChat() {
  const detail = $('detail-body');
  const heading = element('div', undefined, 'chat-heading');
  heading.append(element('h2', '选文对话'));
  if (['sentence', 'paragraph'].includes(chatSelection.level)) {
    const analyze = button('长句分析', () => runAction('analysis', false, chatSelection));
    analyze.disabled = busy;
    heading.append(analyze);
  }
  detail.replaceChildren(heading, section('选文', chatSelection.text, 'chat-source'));
  if (result && sameSelection(result.selection, chatSelection)) {
    detail.append(button(result.definition ? '返回释义' : '返回阅读结果',
      () => { chatSelection = null; renderResult(result); }));
  }
  for (const message of messages) {
    const row = element('div', undefined, 'chat-message'); row.append(element('small', message.role === 'user' ? '你' : '读解'), element('p', message.content));
    if (message.truncated) row.append(element('small', '回复达到输出上限，可追问“请继续”。'));
    detail.append(row);
  }
  const question = element('textarea', undefined, 'chat-question'); question.id = 'chat-question'; question.placeholder = '关于这段文字，你想了解什么？'; question.maxLength = 4000; question.value = questionDraft;
  if (!messages.length && !busy) {
    const suggestions = element('div', undefined, 'button-row');
    for (const prompt of ['这个表达在这里是什么意思？', '这里的语法怎么理解？']) {
      suggestions.append(button(prompt, () => { questionDraft = prompt; question.value = prompt; question.focus(); }));
    }
    detail.append(suggestions);
  }
  question.addEventListener('input', () => { questionDraft = question.value; });
  question.addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); if (!busy) attempt(sendChat); } });
  detail.append(question);
  const actions = element('div', undefined, 'button-row');
  if (busy) actions.append(button('停止', () => { cancelQuery(); renderChat(); }));
  else {
    actions.append(button('发送', sendChat, 'primary'));
    actions.append(button('清空对话', async () => { await api.call('clear-chat', chatSelection); messages = []; renderChat(); }));
  }
  detail.append(actions, element('small', '选文及附近原文会交由设置中的模型服务处理。Ctrl+Enter 发送。'));
}
async function sendChat() {
  if (busy || !questionDraft.trim()) return;
  cancelQuery(); const id = uiGeneration; busy = true; const question = questionDraft;
  renderChat();
  try {
    const value = await api.call('chat', { selection: chatSelection, question });
    if (id !== uiGeneration) return;
    messages = value.messages; questionDraft = '';
  } catch (error) { if (id === uiGeneration) notice(error.message); }
  finally { if (id === uiGeneration) { busy = false; renderChat(); } }
}
function filteredWords() {
  const search = $('word-search').value.trim().toLowerCase();
  return state.words.filter(word => [
    word.definition.head, word.definition.reading, word.definition.chinese, word.definition.english, word.definition.dictionaryText,
    ...word.examples.flatMap(example => [example.sentence, example.definition?.chinese])
  ].join(' ').toLowerCase().includes(search));
}
function renderWords() {
  const words = filteredWords();
  $('words').replaceChildren(...words.map(word => {
    const row = button('', () => {
      const detail = $('detail-body'); detail.replaceChildren(definitionBody(word.definition));
      for (const example of word.examples) {
        detail.append(section(`${example.filename} · 第 ${example.page + 1} ${example.kind === 'PDF' ? '页' : '节'}`, example.sentence, 'original'));
        if (state.books.some(book => book.id === example.bookID && book.pages[example.page] !== undefined)) {
          detail.append(button('返回原文', () => navigate(example.bookID, example.page, example.start ?? 0)));
        }
        if (example.definition?.chinese && example.definition.chinese !== word.definition.chinese) detail.append(section('语境释义', example.definition.chinese));
        if (example.definition?.dictionaryText && example.definition.dictionaryText !== word.definition.dictionaryText) {
          detail.append(importedDictionarySection(example.definition.dictionaryName, example.definition.dictionaryText));
        }
      }
      detail.append(button('删除这个单词', async () => { sync(await api.call('delete-word', { id: word.id })); clearDetail(); }));
    }, 'word-card');
    row.append(element('strong', word.definition.head), element('small', word.definition.reading), element('p', (word.definition.chinese || word.definition.english || word.definition.dictionaryText || '').slice(0, 180)));
    return row;
  }));
  if (!words.length) $('words').append(element('p', state.words.length ? '没有匹配的单词。' : '在阅读中查询单词后，可以保存到这里。', 'muted'));
}
function notesBook() {
  return state.books.find(book => book.id === notesBookID) ?? currentBook() ?? state.books[0];
}
function noteLocation(book, page) {
  return `第 ${page + 1} ${book.kind === 'PDF' ? '页' : '节'}`;
}
function renderRecords() {
  const isHistory = view === 'history';
  const book = isHistory ? state.books.find(item => item.id === historyBookID) ?? currentBook() ?? state.books[0] : notesBook();
  const kind = isHistory ? document.querySelector('input[name="history-kind"]:checked').value : 'notes';
  $('history-kind').hidden = !isHistory;
  $('new-note').hidden = $('notes-search').hidden = isHistory;
  const query = isHistory ? '' : $('notes-search').value.trim().toLowerCase();
  const notesByBook = new Map();
  const records = kind === 'chats' ? state.chats.slice().reverse() : state[kind];
  for (const record of records) {
    const bookID = kind === 'notes' ? record.bookID : record.selection.bookID;
    if (!notesByBook.has(bookID)) notesByBook.set(bookID, []);
    notesByBook.get(bookID).push(record);
  }
  $('notes-books').replaceChildren(...state.books.map(item => {
    const label = `${bookTitle(item)} · ${notesByBook.get(item.id)?.length ?? 0}`;
    const row = button(label, () => {
      if (isHistory) historyBookID = item.id;
      else { notesBookID = item.id; $('notes-search').value = ''; }
      renderRecords();
    }, `book-item${item.id === book.id ? ' active' : ''}`);
    row.setAttribute('aria-pressed', item.id === book.id);
    return row;
  }));
  $('notes-book-title').textContent = query ? '搜索结果' : bookTitle(book);
  if (isHistory) {
    renderBookHistory(book, notesByBook.get(book.id) ?? [], kind === 'analyses');
    return;
  }
  const notes = query ? state.notes.filter(note =>
    note.body.toLowerCase().includes(query) || note.excerpt?.toLowerCase().includes(query) ||
    (note.kind === 'bookmark' && '书签'.includes(query)) || (note.kind === 'highlight' && '高亮'.includes(query))
  ) : notesByBook.get(book.id) ?? [];
  const booksByID = new Map(state.books.map(item => [item.id, item]));
  $('note-list').replaceChildren(...notes.map(note => {
    const sourceBook = booksByID.get(note.bookID);
    const card = element('article', undefined, 'note-card');
    const actions = element('div', undefined, 'button-row');
    if (query) card.append(element('small', bookTitle(sourceBook)));
    if (note.kind === 'bookmark' || note.kind === 'highlight') {
      actions.append(element('small', note.kind === 'bookmark' ? '书签' : '高亮', 'muted'));
    }
    const source = button(noteLocation(sourceBook, note.page), () => navigate(sourceBook.id, note.page, note.start ?? 0));
    source.title = '返回原文';
    actions.append(source);
    if (!note.kind || note.kind === 'note') actions.append(button('编辑', () => openNote(note)));
    actions.append(button('删除', async () => {
      if (window.confirm('删除这条记录？')) sync(await api.call('delete-note', { id: note.id }));
    }));
    card.append(actions);
    if (note.excerpt) card.append(element('blockquote', note.excerpt, 'note-excerpt'));
    if (note.body.trim()) card.append(element('p', note.body, 'note-body'));
    return card;
  }));
  if (!notes.length) $('note-list').append(element('p', query ? '没有匹配的笔记。' : '这本书还没有笔记。', 'muted'));
}
function renderBookHistory(book, records, isAnalysis) {
  $('note-list').replaceChildren(...records.map(entry => {
    const card = element('article', undefined, 'note-card');
    const actions = element('div', undefined, 'button-row');
    const source = entry.selection;
    actions.append(element('small', noteLocation(book, source.page)),
      button(isAnalysis ? '查看分析' : '继续对话', async () => {
        await navigate(book.id, source.page, source.start);
        if (isAnalysis) {
          showReadingDetail();
          renderResult({ ...entry, type: 'analysis', saved: true });
        }
        else await showChat(source);
      }),
      button('删除', async () => {
        if (window.confirm('删除这条记录？')) {
          sync(await api.call(isAnalysis ? 'delete-analysis' : 'delete-chat', { id: entry.id }));
        }
      }));
    card.append(actions, element('blockquote', source.text, 'note-excerpt'),
      element('small', isAnalysis ? entry.serviceName : entry.messages[0]?.content));
    return card;
  }));
  if (!records.length) {
    const empty = element('section', undefined, 'history-empty');
    const title = isAnalysis ? '这本书还没有长句分析记录。' : '这本书还没有对话记录。';
    const guidance = isAnalysis ? '在阅读中选中句子或段落，打开对话并点「长句分析」。分析完成后，结果会自动出现在这里。'
      : '在阅读中选中文字，点「大模型对话」并发送问题。对话会自动出现在这里。';
    empty.append(element('h3', title), element('p', guidance, 'muted'),
      button('返回阅读', () => navigate(book.id, book.page), 'primary'));
    $('note-list').append(empty);
  }
}
function openNote(draft) {
  const book = state.books.find(item => item.id === draft.bookID);
  const excerpt = draft.excerpt ?? (draft.start === undefined ? '' : book.pages[draft.page].slice(draft.start, draft.end));
  noteDraft = draft;
  $('note-location').textContent = `${bookTitle(book)} · ${noteLocation(book, draft.page)}`;
  $('note-excerpt').textContent = excerpt;
  $('note-excerpt').hidden = !excerpt;
  $('note-body').value = draft.body ?? '';
  $('note-body').required = !excerpt.trim();
  $('note-body-label').textContent = excerpt.trim() ? '笔记正文（可选）' : '笔记正文';
  $('note-error').hidden = true;
  $('note-dialog').showModal();
  $('note-body').focus();
}
function pdfTextRange(range, book) {
  const prefix = range.cloneRange();
  const node = range.startContainer;
  const layer = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest('#pdf-scroll .textLayer');
  if (!layer || !layer.contains(range.endContainer)) return null;
  const page = Number(layer.closest('.page').dataset.pageNumber) - 1;
  const text = book.pages[page];
  if (typeof text !== 'string') return null;
  prefix.selectNodeContents(layer);
  prefix.setEnd(range.startContainer, range.startOffset);
  // The imported text and the positioned glyphs share non-whitespace UTF-16 offsets.
  const before = prefix.toString().replace(/\s/g, '').length;
  const value = range.toString().replace(/\s/g, '');
  if (!value) return null;
  let ordinal = 0, start;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    if (ordinal === before) start = i;
    if (++ordinal === before + value.length) {
      return text.slice(start, i + 1).replace(/\s/g, '') === value ? { range, payload: { bookID: book.id, page, start, end: i + 1 } } : null;
    }
  }
  return null;
}
function readerSelection() {
  const browserSelection = window.getSelection(); const reader = $('reader');
  const book = currentBook();
  if (!book || view !== 'reading' || !browserSelection?.rangeCount || browserSelection.isCollapsed) return null;
  const range = browserSelection.getRangeAt(0);
  if (showsOriginal(book)) return pdfTextRange(range, book);
  const prefix = range.cloneRange();
  if (!reader.contains(browserSelection.anchorNode) || !reader.contains(browserSelection.focusNode)) return null;
  prefix.selectNodeContents(reader); prefix.setEnd(range.startContainer, range.startOffset);
  const start = originalLength(prefix);
  prefix.setEnd(range.endContainer, range.endOffset);
  const end = originalLength(prefix);
  if (end <= start) return null;
  return { range, payload: selectionPayload(start, end) };
}
let selectionTimer, selectionRequest = 0;
async function updateSelection() {
  selectionTimer = undefined;
  const id = ++selectionRequest;
  const activeSelection = readerSelection();
  $('highlight-epub').disabled = !activeSelection;
  const toolbar = $('selection-toolbar');
  const menuOpen = () => $('reading-more-actions').matches(':popover-open') || $('reading-context-menu').matches(':popover-open');
  if (!activeSelection || menuOpen() || document.querySelector('dialog[open]')) { toolbar.hidden = true; return; }
  const { range, payload } = activeSelection;
  let level;
  try {
    if (showsOriginal(currentBook()) && payload.page !== currentBook().page) {
      await setOriginalPDFPage(payload.page, !$('detail').hidden);
    }
    level = await api.call('level', payload);
  } catch { level = 'none'; }
  const book = currentBook();
  if (id !== selectionRequest || view !== 'reading' || menuOpen() || document.querySelector('dialog[open]') ||
      payload.bookID !== book?.id || payload.page !== book?.page) return;
  selection = payload;
  toolbar.replaceChildren();
  if (level === 'word') {
    const dictionary = button('', () => runAction('dictionary', false, payload), 'selection-icon');
    setButtonIcon(dictionary, '词典释义', 'dictionary');
    toolbar.append(dictionary);
  }
  const surface = book.pages[book.page].slice(payload.start,payload.end);
  if (level !== 'none') {
    const chat = button('', () => showChat(payload), 'selection-icon');
    setButtonIcon(chat, '大模型对话', 'chat');
    toolbar.append(chat, speechButton(surface));
  }
  if (!toolbar.childElementCount) { toolbar.hidden = true; return; }
  toolbar.hidden = false;
  const rect = range.getBoundingClientRect(), box = toolbar.getBoundingClientRect();
  toolbar.style.left = `${Math.max(8, Math.min(window.innerWidth - box.width - 8, rect.left + rect.width / 2 - box.width / 2))}px`;
  toolbar.style.top = `${rect.top > box.height + 12 ? rect.top - box.height - 9 : rect.bottom + 9}px`;
}
document.addEventListener('selectionchange', () => {
  selectionRequest++;
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(updateSelection, 90);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  clearTimeout(selectionTimer);
  selectionTimer = undefined;
  selectionRequest++;
  $('selection-toolbar').hidden = true;
});
let contextReading;
function openReadingContext(event) {
  const selected = readerSelection();
  if (!selected) return;
  const { range, payload } = selected;
  const keyboard = event.clientX === 0 && event.clientY === 0;
  if (!keyboard && !Array.from(range.getClientRects()).some(rect =>
    event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom)) return;
  const surface = currentBook().pages[payload.page].slice(payload.start, payload.end);
  if (surface.length > 80 || !/\p{Script=Han}/u.test(surface) || /[\s。！？、]/u.test(surface)) return;
  event.preventDefault();
  contextReading = { payload, surface };
  clearTimeout(selectionTimer);
  selectionTimer = undefined;
  selectionRequest++;
  $('selection-toolbar').hidden = true;
  const bounds = range.getBoundingClientRect();
  const menu = $('reading-context-menu');
  menu.showPopover();
  positionContextMenu(menu, keyboard ? bounds.left : event.clientX, keyboard ? bounds.bottom : event.clientY);
  $('reading-context-edit').focus({ preventScroll: true });
}
for (const panel of [$('reader'), $('pdf-scroll')]) panel.addEventListener('contextmenu', openReadingContext);
$('reading-context-edit').addEventListener('click', () => {
  $('reading-context-menu').hidePopover();
  if (contextReading?.payload.bookID === currentBook()?.id && view === 'reading') {
    editReading(contextReading.payload, contextReading.surface);
  }
});
$('reading-context-copy').addEventListener('click', () => {
  $('reading-context-menu').hidePopover();
  if (contextReading) attempt(() => navigator.clipboard.writeText(contextReading.surface));
});
function restoreSelectionToolbar(event) {
  if (!$('selection-toolbar').hidden || selectionTimer || event.buttons || busy || document.querySelector('dialog[open]')) return;
  const selected = readerSelection();
  if (!selected) return;
  const overSelection = Array.from(selected.range.getClientRects()).some(rect =>
    event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom);
  if (overSelection) selectionTimer = setTimeout(updateSelection, 90);
}
$('reader').addEventListener('pointermove', restoreSelectionToolbar);
$('pdf-scroll').addEventListener('pointermove', restoreSelectionToolbar);
$('pdf-scroll').addEventListener('scroll', () => {
  clearTimeout(selectionTimer);
  selectionTimer = undefined;
  selectionRequest++;
  $('selection-toolbar').hidden = true;
});
$('selection-toolbar').addEventListener('mousedown', event => event.preventDefault());
$('reading-scroll').addEventListener('scroll', () => {
  $('selection-toolbar').hidden = true;
  const viewport = $('reading-scroll');
  if (viewport.classList.contains('paged') && view === 'reading') {
    viewport.scrollLeft = visiblePage * viewport.clientWidth;
  } else { captureReadingScroll(); }
});
$('reading-scroll').addEventListener('wheel', event => {
  if ($('reading-scroll').classList.contains('paged')) event.preventDefault();
}, { passive: false });
document.addEventListener('keydown', event => {
  if (view !== 'reading' || !currentBook() || event.defaultPrevented || event.isComposing ||
      document.querySelector('dialog[open], :popover-open') || event.target.isContentEditable ||
      event.target.closest('input, select, textarea, [role="separator"], #detail') ||
      event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  attempt(() => turnPage(event.key === 'ArrowRight' ? 1 : -1));
});
let lookupGesture = 0;
document.addEventListener('pointerdown', () => { lookupGesture++; }, true);
document.addEventListener('keydown', () => { lookupGesture++; }, true);
document.addEventListener('wheel', () => { lookupGesture++; }, { capture: true, passive: true });

// A caret is an insertion position. Check both neighboring glyphs to identify the character under the pointer.
function clickedCharacter(event, panel) {
  const caret = document.caretRangeFromPoint(event.clientX, event.clientY);
  const node = caret?.startContainer;
  if (node?.nodeType !== Node.TEXT_NODE || !panel.contains(node)) return null;
  for (const offset of [caret.startOffset, caret.startOffset - 1]) {
    if (offset < 0 || offset >= node.length) continue;
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const rect = range.getBoundingClientRect();
    if (event.clientX >= rect.left && event.clientX <= rect.right &&
        event.clientY >= rect.top && event.clientY <= rect.bottom) return range;
  }
  return null;
}

async function lookupOnClick(event) {
  const panel = event.currentTarget;
  const link = event.target.closest('a');
  if (link) {
    event.preventDefault();
    if (panel === $('reader') && window.getSelection().isCollapsed) await api.call('open-markdown-link', { url: link.href });
    return;
  }
  const book = currentBook();
  if (!book || !state.settings.singleClick || !event.detail) return;
  const gesture = lookupGesture;
  const original = panel === $('pdf-scroll');
  const selected = readerSelection();
  let payload = selected?.payload;
  if (!payload) {
    if (event.detail !== 1 || !window.getSelection().isCollapsed) return;
    const glyph = clickedCharacter(event, panel);
    if (!glyph) return;
    if (original) {
      payload = pdfTextRange(glyph, book)?.payload;
    } else {
      const prefix = glyph.cloneRange();
      prefix.selectNodeContents(panel);
      prefix.setEnd(glyph.startContainer, glyph.startOffset);
      const start = originalLength(prefix);
      payload = selectionPayload(start, start + 1);
    }
    // Leave the page geometry stable while the user completes a double-click.
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  const active = () => gesture === lookupGesture && view === 'reading' && state.settings.singleClick &&
    book.id === currentBook()?.id && original === showsOriginal(currentBook());
  if (!payload || !active()) return;
  if (original && payload.page !== book.page) await setOriginalPDFPage(payload.page, !$('detail').hidden);
  if (selected) {
    if (await api.call('level', payload) !== 'word' || !sameSelection(readerSelection()?.payload, payload)) return;
  } else {
    if (!window.getSelection().isCollapsed) return;
    const word = await api.call('word-at', { offset: payload.start });
    if (!word) return;
    payload = { ...payload, start: word.start, end: word.end };
  }
  if (active() && currentBook().page === payload.page) await runAction('dictionary', false, payload);
}
for (const panel of [$('reader'), $('pdf-scroll')]) {
  panel.addEventListener('click', event => attempt(() => lookupOnClick(event)));
}
document.addEventListener('copy', event => {
  const selected = readerSelection();
  if (!selected || !event.clipboardData || (!currentBook().markdown && !$('reader').querySelector('ruby'))) return;
  const { page, start, end } = selected.payload;
  event.clipboardData.setData('text/plain', currentBook().pages[page].slice(start, end));
  event.preventDefault();
});
async function openSettings() {
  sync(await api.call('state'));
  const settings = state.settings;
  $('single-click').checked = settings.singleClick;
  $('highlight-saved').checked = settings.highlightSavedWords ?? true;
  $('highlight-jlpt').checked = settings.highlightJLPTWords;
  $('jlpt-levels').disabled = !settings.highlightJLPTWords;
  for (const input of $('jlpt-levels').querySelectorAll('input')) {
    input.checked = settings.jlptHighlightLevels.includes(Number(input.value));
  }
  $('reading-kana').checked = settings.showReadingKana ?? true;
  $('font-size').value = settings.fontSize; $('font-value').value = settings.fontSize;
  $('definition-size').value = settings.definitionSize; $('definition-value').value = settings.definitionSize;
  $('provider').value = settings.provider; $('api-url').value = settings.url; $('model-name').value = settings.model;
  $('api-key').value = ''; $('clear-key').checked = false;
  $('key-status').textContent = state.hasKey ? '已保存加密的 API key。' : '尚未配置 API key。';
  renderDictionarySettings();
  $('settings-dialog').showModal();
}
function renderDictionarySettings() {
  const options = [new Option('内置词典', '')];
  for (const info of state.settings.dictionaries || []) options.push(new Option(info.name, info.id));
  $('dictionary-source').replaceChildren(...options);
  $('dictionary-source').value = state.selectedDictionary;
  $('dictionary-status').textContent = state.dictionaryMessage || '';
}
async function updateDictionary(action, id) {
  const picker = $('dictionary-source'), importer = $('import-dictionary');
  picker.disabled = importer.disabled = true;
  $('dictionary-status').textContent = action === 'import-dictionary' ? '正在导入词典…' : '正在切换词典…';
  try {
    const next = await api.call(action, { id });
    if (next) {
      sync(next);
      if (!busy && view === 'reading' && result?.type === 'dictionary') {
        await runAction('dictionary', false, result.selection);
      }
    }
    renderDictionarySettings();
  } catch (error) {
    renderDictionarySettings();
    $('dictionary-status').textContent = error.message;
  } finally { picker.disabled = importer.disabled = false; }
}
$('dictionary-source').addEventListener('change', () => updateDictionary('select-dictionary', $('dictionary-source').value));
$('import-dictionary').addEventListener('click', () => updateDictionary('import-dictionary'));
for (const [id, key, output] of [['font-size', 'fontSize', 'font-value'], ['definition-size', 'definitionSize', 'definition-value']]) {
  $(id).addEventListener('input', () => { state.settings[key] = Number($(id).value); $(output).value = $(id).value; applySettings(); });
  $(id).addEventListener('change', () => attempt(async () => sync(await api.call('settings', { [key]: Number($(id).value) }))));
}
for (const [id, key] of [['highlight-saved', 'highlightSavedWords'], ['reading-kana', 'showReadingKana']]) {
  $(id).addEventListener('change', () => attempt(async () => sync(await api.call('settings', { [key]: $(id).checked }))));
}
$('highlight-jlpt').addEventListener('change', () => attempt(async () => {
  sync(await api.call('settings', { highlightJLPTWords: $('highlight-jlpt').checked }));
  $('jlpt-levels').disabled = !state.settings.highlightJLPTWords;
}));
$('jlpt-levels').addEventListener('change', () => attempt(async () => {
  const jlptHighlightLevels = Array.from($('jlpt-levels').querySelectorAll('input:checked'), input => Number(input.value));
  sync(await api.call('settings', { jlptHighlightLevels }));
}));
$('single-click').addEventListener('change', () => attempt(async () => sync(await api.call('settings', { singleClick: $('single-click').checked }))));
$('provider').addEventListener('change', () => { if ($('provider').value === 'deepseek') { $('api-url').value = 'https://api.deepseek.com'; $('model-name').value = 'deepseek-flash'; } });
$('save-model').addEventListener('click', () => attempt(async () => {
  sync(await api.call('settings', { provider: $('provider').value, url: $('api-url').value, model: $('model-name').value, apiKey: $('api-key').value, clearKey: $('clear-key').checked }));
  $('api-key').value = ''; $('key-status').textContent = state.hasKey ? 'API key 已加密保存。' : '尚未配置 API key。'; notice('模型设置已保存');
}));
function splitter(id, key, direction, min, max) {
  const handle = $(id); let dragging = false, start, initial;
  handle.addEventListener('pointerdown', event => { event.preventDefault(); dragging = true; start = event.clientX; initial = state.settings[key]; handle.setPointerCapture(event.pointerId); $('selection-toolbar').hidden = true; });
  handle.addEventListener('pointermove', event => { if (dragging) { state.settings[key] = Math.max(min, Math.min(max, initial + direction * (event.clientX - start))); applySettings(); } });
  handle.addEventListener('pointerup', () => { if (dragging) { dragging = false; attempt(async () => sync(await api.call('settings', { [key]: state.settings[key] }))); } });
  handle.addEventListener('keydown', event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); const next = Math.max(min, Math.min(max, state.settings[key] + direction * (event.key === 'ArrowRight' ? 10 : -10))); attempt(async () => sync(await api.call('settings', { [key]: next }))); } });
}
splitter('sidebar-split', 'sidebarWidth', 1, 160, 400); splitter('detail-split', 'detailWidth', -1, 260, 800);
$('cancel-import').addEventListener('click', () => attempt(() => api.call('cancel-import')));
$('import').addEventListener('click', () => attempt(importBook)); api.onImport(() => attempt(importBook));
$('previous').addEventListener('click', () => attempt(() => turnPage(-1)));
$('next').addEventListener('click', () => attempt(() => turnPage(1)));
$('pdf-mode').addEventListener('click', () => attempt(async () => {
  $('reading-more-actions').hidePopover();
  const book = currentBook();
  if (!book.pdfAsset) return importBook();
  captureReadingScroll();
  await flushReadingProgress();
  textPDFBook = showsOriginal(book) ? book.id : undefined;
  window.getSelection()?.removeAllRanges();
  selection = null;
  sync(state);
  $(showsOriginal(book) ? 'pdf-scroll' : 'reader').focus({ preventScroll: true });
}));
$('page-number').addEventListener('change', () => attempt(() => navigate(currentBook().id, Number($('page-number').value) - 1, 0)));
$('reading-tab').addEventListener('click', () => { cancelQuery(); view = 'reading'; selection = null; clearDetail(); sync(state); });
$('notebook-tab').addEventListener('click', () => { captureReadingScroll(); cancelQuery(); view = 'notebook'; selection = null; $('selection-toolbar').hidden = true; clearDetail(); sync(state); });
$('history-kind').addEventListener('change', renderRecords);
async function openRecords(destination) {
  if (!state) return;
  captureReadingScroll();
  cancelQuery();
  const generation = uiGeneration;
  const next = await api.call('state');
  if (generation !== uiGeneration) return;
  view = destination; selection = null; $('selection-toolbar').hidden = true; clearDetail();
  if (destination === 'history') historyBookID ??= currentBook()?.id;
  else notesBookID ??= currentBook()?.id;
  sync(next);
}
$('notes-tab').addEventListener('click', () => attempt(() => openRecords('notes')));
$('history-tab').addEventListener('click', () => attempt(() => openRecords('history')));
function positionContextMenu(menu, x, y) {
  const box = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - box.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - box.height - 4))}px`;
}
function openBookContextMenu(event, row, bookID) {
  const menu = $('book-context-menu');
  const bounds = row.getBoundingClientRect();
  const keyboard = event.clientX === 0 && event.clientY === 0;
  contextBookID = bookID;
  row.focus({ preventScroll: true });
  menu.showPopover();
  positionContextMenu(menu, keyboard ? bounds.left : event.clientX, keyboard ? bounds.bottom : event.clientY);
  $('book-context-info').focus({ preventScroll: true });
}
$('book-context-info').addEventListener('click', () => {
  const book = state?.books.find(item => item.id === contextBookID);
  $('book-context-menu').hidePopover();
  if (book) showBookInfo(book);
});
$('book-context-remove').addEventListener('click', () => attempt(async () => {
  const book = state?.books.find(item => item.id === contextBookID);
  $('book-context-menu').hidePopover();
  if (!book || !window.confirm(`将《${bookTitle(book)}》移出书架？原文件、笔记和历史记录会保留。`)) return;
  const removingCurrent = currentBook()?.id === book.id;
  if (removingCurrent) {
    captureReadingScroll();
    await flushReadingProgress();
  }
  const next = await api.call('remove-from-shelf', { bookID: book.id });
  if (removingCurrent) {
    cancelQuery();
    selection = null;
    window.getSelection()?.removeAllRanges();
    $('selection-toolbar').hidden = true;
    clearDetail();
  }
  sync(next);
}));
$('books').addEventListener('scroll', () => $('book-context-menu').hidePopover());
$('reading-more').addEventListener('mousedown', event => event.preventDefault());
$('reading-more').addEventListener('click', () => { $('selection-toolbar').hidden = true; });
$('book-info').addEventListener('click', () => {
  const book = currentBook();
  if (!book) return;
  $('reading-more-actions').hidePopover();
  showBookInfo(book);
});
function showBookInfo(book) {
  bookInfoID = book.id;
  const form = $('book-info-form');
  for (const key of ['title', 'author', 'publisher', 'published']) {
    form.elements[key].value = book.metadata?.[key] ?? '';
  }
  form.elements.title.placeholder = bookTitle({ name: book.name });
  let count = 0;
  const counted = /[\p{L}\p{Nd}]/u;
  for (const page of book.pages) for (const character of page) if (counted.test(character)) count++;
  const fields = [
    ['正文总字数', count.toLocaleString()],
    ['文档格式', book.kind],
    [book.kind === 'PDF' ? '页数' : '节数', book.pages.length.toLocaleString()],
    ['源文件名', book.name]
  ];
  $('book-statistics').replaceChildren(...fields.flatMap(([label, value]) => [element('dt', label), element('dd', value)]));
  $('selection-toolbar').hidden = true;
  $('book-info-dialog').showModal();
}
$('cancel-book-info').addEventListener('click', () => $('book-info-dialog').close());
$('book-info-form').addEventListener('submit', event => {
  event.preventDefault();
  const save = $('save-book-info');
  if (save.disabled) return;
  const metadata = Object.fromEntries(new FormData(event.currentTarget));
  save.disabled = true;
  attempt(async () => {
    try {
      sync(await api.call('save-book-metadata', { bookID: bookInfoID, metadata }));
      $('book-info-dialog').close();
    } finally { save.disabled = false; }
  });
});
for (const id of ['reading-more', 'write-note', 'highlight-epub', 'bookmark-epub']) {
  $(id).addEventListener('mousedown', event => { if (readerSelection()) event.preventDefault(); });
}
$('reading-more-actions').addEventListener('beforetoggle', event => {
  if (event.newState === 'open') $('selection-toolbar').hidden = true;
});
$('write-note').addEventListener('click', () => {
  const book = currentBook();
  if (!book) return;
  const selected = readerSelection()?.payload;
  $('reading-more-actions').hidePopover();
  $('selection-toolbar').hidden = true;
  const visible = book.kind === 'EPUB' ? { start: readingOffset, end: readingOffset } : {};
  openNote(selected ?? { bookID: book.id, page: book.page, ...visible });
});
$('highlight-epub').addEventListener('click', () => attempt(async () => {
  const selected = readerSelection()?.payload;
  if (!selected || currentBook()?.kind !== 'EPUB') return;
  $('reading-more-actions').hidePopover();
  sync(await api.call('save-note', { ...selected, kind: 'highlight', body: '' }));
  window.getSelection().removeAllRanges();
  notice('高亮已保存');
}));
$('bookmark-epub').addEventListener('click', () => attempt(async () => {
  if (currentBook()?.kind !== 'EPUB') return;
  const selected = readerSelection()?.payload;
  captureReadingScroll();
  const start = selected?.start ?? readingOffset;
  $('reading-more-actions').hidePopover();
  sync(await api.call('save-note', { ...selectionPayload(start, start), kind: 'bookmark', body: '' }));
  notice('书签已保存');
}));
$('export-epub').addEventListener('click', () => attempt(async () => {
  const book = currentBook();
  if (book?.kind !== 'EPUB') return;
  $('reading-more-actions').hidePopover();
  const control = $('export-epub');
  control.disabled = true;
  control.textContent = '正在导出 EPUB…';
  try {
    if (await api.call('export-annotated-epub', { bookID: book.id })) notice('已导出含批注的 EPUB');
  } finally {
    control.disabled = false;
    control.textContent = '导出含批注的 EPUB…';
  }
}));
$('new-note').addEventListener('click', () => {
  const book = notesBook();
  openNote({ bookID: book.id, page: book.page });
});
$('notes-search').addEventListener('input', renderRecords);
$('open-reading-search').addEventListener('click', () => setReadingSearchOpen(!readingSearchOpen));
$('close-reading-search').addEventListener('click', () => setReadingSearchOpen(false));
$('reading-query').addEventListener('input', resetReadingSearch);
$('reading-search').addEventListener('submit', event => { event.preventDefault(); attempt(findInBook); });
$('previous-match').addEventListener('click', () => attempt(() => jumpToMatch(matchIndex - 1)));
$('next-match').addEventListener('click', () => attempt(() => jumpToMatch(matchIndex + 1)));
document.addEventListener('keydown', event => {
  if (!state || document.querySelector('dialog[open]')) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    if (view === 'reading' && currentBook()) setReadingSearchOpen(true);
    else if (view === 'notes') $('notes-search').focus();
    else if (view === 'notebook') $('word-search').focus();
    else return;
    event.preventDefault();
  }
});
$('cancel-note').addEventListener('click', () => $('note-dialog').close());
$('note-form').addEventListener('submit', async event => {
  event.preventDefault();
  const body = $('note-body').value;
  const save = $('save-note');
  if (save.disabled) return;
  save.disabled = true;
  $('cancel-note').disabled = true;
  $('note-error').hidden = true;
  try {
    sync(await api.call('save-note', { ...noteDraft, body }));
    $('note-dialog').close();
    notice('笔记已保存');
  } catch (error) {
    $('note-error').textContent = error.message;
    $('note-error').hidden = false;
  } finally {
    save.disabled = false;
    $('cancel-note').disabled = false;
  }
});
$('note-dialog').addEventListener('cancel', event => {
  if ($('save-note').disabled) event.preventDefault();
});
$('settings-button').addEventListener('click', () => attempt(openSettings)); $('word-search').addEventListener('input', renderWords);
for (const [key, label] of [['reading', '读音'], ['chinese', '中文释义'], ['english', '英文释义'], ['source', '释义来源'], ['etymology', '词源'], ['sentence', '原句'], ['location', '文件与位置']]) {
  const labelNode = element('label', label); const input = element('input'); input.type = 'checkbox'; input.value = key; input.checked = true; labelNode.prepend(input); $('export-fields').append(labelNode);
}
$('export-button').addEventListener('click', () => $('export-dialog').showModal());
$('export-confirm').addEventListener('click', () => attempt(async () => {
  const fields = [...$('export-fields').querySelectorAll('input:checked')].map(input => input.value);
  const ids = ($('export-scope').value === 'filtered' ? filteredWords() : state.words).map(word => word.id);
  if (await api.call('export', { format: $('export-format').value, fields, ids })) { $('export-dialog').close(); notice('生词本已导出'); }
}));
attempt(async () => { sync(await api.call('state')); clearDetail(); $('reader').focus(); });

let readingDraft;
function editReading(payload,surface) {
  readingDraft = {...payload,surface};
  $('selection-toolbar').hidden = true;
  $('reading-surface').textContent = surface;
  const ruby = readerSegments.find(s => s.start === payload.start && s.end === payload.end)?.node.parentElement.closest('ruby');
  $('reading-value').value = ruby?.querySelector('rt')?.textContent ?? '';
  $('reading-book-scope').checked = false;
  $('reading-edit').showModal();
  $('reading-value').focus();
  $('reading-value').select();
}
$('reading-cancel').onclick = () => $('reading-edit').close();
$('reading-form').onsubmit = async event => {
  event.preventDefault();
  const result = await attempt(() => api.call('save-reading', {...readingDraft,
    kana:$('reading-value').value, wholeBook:$('reading-book-scope').checked}));
  if (result) { $('reading-edit').close(); sync(result); }
};
