// Persist one projection per source. Codec-generated paragraph IDs are stable only
// when preview, knowledge reindex and comments all use that stored conversion.
import { DocxBusyError, DocxConversionError, DOCX_MAX_BYTES } from './docx-converter.js';
import type { BlobStore } from '../blobs/store.js';
import type { DocxDocument } from '../db/repos/review.js';
import type { Store } from '../db/store.js';

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** What ArdentStudio needs from the codec: the converted document and its paragraph index. */
export interface DocxConverter {
  name: string;
  version: string;
  convert(bytes: Uint8Array): Promise<{ document: unknown; paragraphs: Array<{ id: string; text: string }> }>;
}

export class DocxUnavailableError extends Error {
  override name = 'DocxUnavailableError';
  constructor() { super('DOCX conversion is unavailable on this Studio service.'); }
}

/** The source was deleted while it was being converted; nothing was stored for it. */
export class DocxSourceGoneError extends Error {
  override name = 'DocxSourceGoneError';
  constructor() { super('The source was deleted'); }
}

interface Source { kind: 'file' | 'revision'; id: string; sha256: string }
interface Converted { record: DocxDocument; document: unknown }
const converting = new WeakMap<Store, Map<string, Promise<Converted>>>();

export async function docxDocument(store: Store, blobs: BlobStore, converter: DocxConverter | undefined, source: Source): Promise<Converted> {
  if (!converter && !store.review.docxDocument(source.kind, source.id)) throw new DocxUnavailableError();
  const key = [source.kind, source.id, source.sha256].join(':');
  const pending = converting.get(store) ?? new Map<string, Promise<Converted>>();
  converting.set(store, pending);
  const existing = pending.get(key);
  if (existing) return existing;
  // Bound the number of input buffers in flight before reading large blobs.
  if (pending.size >= 2) throw new DocxBusyError();
  const conversion = convert(store, blobs, converter, source);
  pending.set(key, conversion);
  try { return await conversion; } finally { pending.delete(key); }
}

async function convert(store: Store, blobs: BlobStore, converter: DocxConverter | undefined, source: Source): Promise<Converted> {
  const gone = () => (source.kind === 'file' ? store.files.get(source.id)?.sha256 : store.review.revision(source.id)?.blob_sha256) !== source.sha256;
  if (gone()) throw new DocxSourceGoneError();
  const stored = store.review.docxDocument(source.kind, source.id);
  if (stored) {
    const document = JSON.parse(new TextDecoder().decode(await blobs.readBytes(stored.document_sha256))) as unknown;
    if (gone()) throw new DocxSourceGoneError();
    return { record: stored, document };
  }
  if (!converter) throw new DocxUnavailableError();
  if ((blobs.get(source.sha256)?.size ?? 0) > DOCX_MAX_BYTES) throw new DocxConversionError('DOCX conversion supports uploads of up to 32 MiB.');
  let bytes: Uint8Array;
  try { bytes = await blobs.readBytes(source.sha256); } catch (error) {
    // A delete may have removed the bytes since the route looked the file up.
    if (gone()) throw new DocxSourceGoneError();
    throw error;
  }
  const converted = await converter.convert(bytes);
  const payload = new TextEncoder().encode(JSON.stringify(converted.document));
  if (payload.byteLength > blobs.maxBytes) throw new DocxConversionError();
  const blob = await blobs.putBytes(payload, 'application/json');
  // A concurrent conversion may have stored first: keep the first, so ids never change. A file deleted
  // meanwhile gets no row: it would name bytes nothing else needs and keep them from the sweep for good.
  const record = store.tx(() => {
    if (gone()) throw new DocxSourceGoneError();
    return store.review.saveDocxDocument({ source_kind: source.kind, source_id: source.id, blob_sha256: source.sha256, codec: converter.name,
      codec_version: converter.version, document_sha256: blob.sha256, paragraphs: converted.paragraphs });
  });
  if (record.document_sha256 !== blob.sha256) return convert(store, blobs, converter, source);
  return { record, document: converted.document };
}
