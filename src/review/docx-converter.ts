import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { CODEC_VERSION } from '@hivemagnus/canvas-word-codec/exchange';
import type { DocxConverter } from './docx.js';
import type { Preview } from './docx-worker.js';

const built = new URL('./docx-worker.js', import.meta.url);
const workerUrl = existsSync(built) ? built : new URL('./docx-worker.ts', import.meta.url);
export const DOCX_MAX_BYTES = 32 * 1024 * 1024;
export class DocxConversionError extends Error {
  constructor(message = 'The DOCX could not be converted within the document limits. Download the original to read it.') {
    super(message);
  }
}
export class DocxBusyError extends Error {
  constructor() { super('DOCX conversion is busy. Try again shortly.'); }
}

/** Independent CPU and heap budgets, with bounded parallelism across knowledge and review. */
let active = 0;
export async function convertDocx(bytes: Uint8Array, timeoutMs = 30_000): Promise<Preview> {
  if (bytes.byteLength > DOCX_MAX_BYTES) throw new DocxConversionError('DOCX conversion supports uploads of up to 32 MiB.');
  if (active >= 2) throw new DocxBusyError();
  const copy = Uint8Array.from(bytes);
  const worker = new Worker(workerUrl, {
    workerData: copy, transferList: [copy.buffer], env: {},
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
  });
  active++;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Preview>((resolve, reject) => {
      const failed = () => reject(new DocxConversionError());
      timer = setTimeout(failed, timeoutMs);
      worker.once('message', (result: Preview | null) => result ? resolve(result) : failed());
      worker.once('error', failed);
      worker.once('exit', failed);
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
    active--;
  }
}

export const wordConverter: DocxConverter = {
  name: '@hivemagnus/canvas-word-codec', version: CODEC_VERSION, convert: convertDocx,
};
