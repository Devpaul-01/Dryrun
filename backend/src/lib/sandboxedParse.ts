import { Worker } from 'worker_threads';

/**
 * AUDIT FIX (PF-08): untrusted PDF/DOCX parsing runs in a worker thread with its own heap limit, a
 * wall-clock timeout and a hard terminate, so a pathological file kills only that parse, not the job
 * process that is also running other jobs. DOCX files are additionally rejected up front if their zip
 * directory declares an absurd uncompressed size (inflate buffers live outside the V8 heap limit).
 */
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_HEAP_MB = 256;
export const MAX_PDF_PAGES = 40;
export const MAX_DOCX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;

export class ParseRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseRejectedError';
  }
}

export interface SandboxLimits {
  timeoutMs?: number;
  maxHeapMb?: number;
}

/** Runs `source` (CommonJS) in a worker with `workerData`; the script posts its result via parentPort. */
export function runInSandbox<T>(source: string, workerData: Record<string, unknown>, limits: SandboxLimits = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(source, {
      eval: true,
      workerData,
      resourceLimits: {
        maxOldGenerationSizeMb: limits.maxHeapMb ?? DEFAULT_MAX_HEAP_MB,
        maxYoungGenerationSizeMb: 32,
        stackSizeMb: 4,
      },
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new ParseRejectedError('The file took too long to process.'))), limits.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    worker.once('message', (msg: { ok: boolean; value?: T; error?: string }) =>
      finish(() => (msg.ok ? resolve(msg.value as T) : reject(new ParseRejectedError(msg.error ?? 'The file could not be read.'))))
    );
    worker.once('error', (err: NodeJS.ErrnoException) =>
      finish(() =>
        reject(new ParseRejectedError(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'The file is too complex to process.' : 'The file could not be read.'))
      )
    );
    worker.once('exit', (code) => finish(() => reject(new ParseRejectedError(`The file could not be read (exit ${code}).`))));
  });
}

const PARSE_SCRIPT = `
const { parentPort, workerData } = require('worker_threads');
(async () => {
  try {
    const buf = Buffer.from(workerData.buffer);
    let text = '';
    if (workerData.kind === 'pdf') {
      const pdfParse = require(workerData.modulePath);
      const r = await pdfParse(buf, { max: workerData.maxPages });
      text = r.text || '';
    } else {
      const mammoth = require(workerData.modulePath);
      const r = await mammoth.extractRawText({ buffer: buf });
      text = r.value || '';
    }
    parentPort.postMessage({ ok: true, value: text.slice(0, workerData.maxChars) });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: 'The file could not be read.' });
  }
})();
`;

/** Sum of the uncompressed sizes declared in a zip's central directory (null if it is not a readable zip). */
export function declaredZipUncompressedSize(buf: Buffer): number | null {
  const EOCD = 0x06054b50;
  const searchFrom = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= searchFrom; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const entries = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) return null;
    total += buf.readUInt32LE(offset + 24);
    offset += 46 + buf.readUInt16LE(offset + 28) + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
  }
  return total;
}

export async function parseDocumentInSandbox(
  kind: 'pdf' | 'docx',
  buffer: Buffer,
  maxChars: number,
  limits: SandboxLimits = {}
): Promise<string> {
  if (kind === 'docx') {
    const declared = declaredZipUncompressedSize(buffer);
    if (declared === null) throw new ParseRejectedError('The file could not be read.');
    if (declared > MAX_DOCX_UNCOMPRESSED_BYTES) throw new ParseRejectedError('The document is too large to process.');
  }
  return runInSandbox<string>(
    PARSE_SCRIPT,
    { kind, buffer, maxChars, maxPages: MAX_PDF_PAGES, modulePath: require.resolve(kind === 'pdf' ? 'pdf-parse' : 'mammoth') },
    limits
  );
}
