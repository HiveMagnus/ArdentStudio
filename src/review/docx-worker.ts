// Runs in a worker without service credentials. Only the final body text and the
// structure needed to render it leave the worker. Never send revisions, authors,
// comment text, relationship targets or embedded assets to search or the browser.
import { parentPort, workerData } from 'node:worker_threads';
import { allBlocks, cellBlocks, importDocx, logicalParagraphs, parseDocumentXml, readDocumentPackage, visibleRun, type DocumentBlock, type DocumentParagraph } from '@hivemagnus/canvas-word-codec/exchange';

interface Paragraph { id: string; text: string }
type Block = { type: 'paragraph'; id: string; heading?: number } | { type: 'table'; rows: string[][][] };
export interface Preview {
  paragraphs: Paragraph[];
  document: { format: 'studio-docx-v1'; blocks: Block[]; losses: Array<{ code: string; count: number }> };
}

// The exchange model cannot safely project hidden runs/styles or moved text.
// Refuse those documents rather than expose invisible content in a search hit.
async function checkVisibility(bytes: Buffer) {
  const parts = await readDocumentPackage(bytes);
  for (const [path, data] of parts) {
    if (!path.endsWith('.xml')) continue;
    const xml = parseDocumentXml(data);
    for (const tag of ['vanish', 'webHidden', 'specVanish', 'moveFrom', 'moveTo']) {
      if (xml.getElementsByTagNameNS('http://schemas.openxmlformats.org/wordprocessingml/2006/main', tag).length)
        throw new Error('Unsupported visibility');
    }
  }
}

async function project(bytes: Uint8Array): Promise<Preview> {
  const archive = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  await checkVisibility(archive);
  const { document, losses } = await importDocx(archive);
  const paragraphs: Paragraph[] = [];
  const blocks: Block[] = [];
  const visible = (items: DocumentParagraph[]) => logicalParagraphs(items, document.changes, 'final').map(paragraph => {
    const text = paragraph.runs.filter(run => visibleRun(run, document.changes, 'final')).map(run => run.text).join('');
    paragraphs.push({ id: paragraph.id, text });
    return { type: 'paragraph' as const, id: paragraph.id, ...(paragraph.style.heading ? { heading: paragraph.style.heading } : {}) };
  });
  // Project joined paragraph marks within a story, never across two table cells.
  const isParagraph = (item: DocumentBlock): item is DocumentParagraph => item.type === 'paragraph';
  let pending: DocumentParagraph[] = [];
  const flush = () => { for (const block of visible(pending)) blocks.push(block); pending = []; };
  for (const block of document.blocks) {
    if (block.type === 'paragraph') { pending.push(block); continue; }
    flush();
    if (block.type === 'table') {
      blocks.push({ type: 'table', rows: block.rows.map(row => row.cells.map(cell =>
        visible(allBlocks(cellBlocks(cell)).filter(isParagraph)).map(paragraph => paragraph.id))) });
    }
  }
  flush();
  const result: Preview = { paragraphs, document: { format: 'studio-docx-v1', blocks, losses: losses.map(({ code, count }) => ({ code, count })) } };
  if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) throw new Error('Preview too large');
  return result;
}

if (parentPort) {
  const port = parentPort;
  project(workerData as Uint8Array).then(result => port.postMessage(result), () => port.postMessage(null));
}
