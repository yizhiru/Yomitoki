import { AnnotationMode, getDocument, GlobalWorkerOptions } from '../../node_modules/pdfjs-dist/build/pdf.mjs';
import { EventBus, PDFViewer } from '../../node_modules/pdfjs-dist/web/pdf_viewer.mjs';

const assets = new URL('../../node_modules/pdfjs-dist/', import.meta.url);
GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.mjs', assets).href;

export async function openOriginalPDF(container, bytes, { page, onPage, signal }) {
  signal.throwIfAborted();
  const task = getDocument({
    data: bytes,
    cMapUrl: new URL('cmaps/', assets).href, cMapPacked: true,
    standardFontDataUrl: new URL('standard_fonts/', assets).href,
    wasmUrl: new URL('wasm/', assets).href, useWasm: false,
    useSystemFonts: true, isEvalSupported: false
  });
  let viewer, resize;
  signal.addEventListener('abort', () => {
    resize?.disconnect();
    viewer?.setDocument(null);
    task.destroy().catch(() => {});
  }, { once: true });
  const document = await task.promise;
  signal.throwIfAborted();
  const bus = new EventBus();
  viewer = new PDFViewer({ container, eventBus: bus, abortSignal: signal,
    annotationMode: AnnotationMode.ENABLE, enableAutoLinking: false });
  bus.on('pagesinit', () => {
    viewer.currentScaleValue = 'page-width';
    viewer.currentPageNumber = page() + 1;
    let width = container.clientWidth;
    resize = new ResizeObserver(() => {
      if (width !== container.clientWidth && container.clientWidth > 0) {
        width = container.clientWidth;
        viewer.currentScaleValue = 'page-width';
      }
    });
    resize.observe(container);
    bus.on('pagechanging', ({ pageNumber }) => onPage(pageNumber - 1));
  });
  viewer.setDocument(document);
  return viewer;
}
