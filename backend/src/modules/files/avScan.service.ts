import { Readable } from 'stream';
import NodeClam from 'clamscan';
import { env } from '../../config/env';
import { createLogger } from '../../config/logger';

const log = createLogger('av-scan');

let _scanner: NodeClam | null = null;

async function getScanner() {
  if (!_scanner) {
    _scanner = await new NodeClam().init({
      clamdscan: { host: env.clamscan.host, port: env.clamscan.port, timeout: 60000 },
    });
  }
  return _scanner;
}

/**
 * Mandatory malware scan step before any extraction job touches an upload
 * (architecture doc §13.2, §19.8). If ClamAV is unreachable in a local dev
 * environment, this fails safe by rejecting the file rather than silently
 * skipping the scan — a missing security control should never be invisible.
 */
export class ScanUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('AV scanner unavailable');
    this.name = 'ScanUnavailableError';
    (this as { cause?: unknown }).cause = cause;
  }
}

/**
 * AUDIT FIX (PF-03): still fails closed (an unscanned file is never treated as clean), but an outage is
 * no longer reported as "virus found". The scanner being down throws ScanUnavailableError so the job
 * retries; only an actual detection returns `clean: false`.
 */
export async function scanBuffer(buffer: Buffer): Promise<{ clean: boolean; reason?: string }> {
  let result: { isInfected: boolean | null; viruses: string[] };
  try {
    const scanner = await getScanner();
    result = (await scanner.scanStream(bufferToStream(buffer))) as typeof result;
  } catch (err) {
    _scanner = null; // re-init on the next attempt (the daemon may have restarted)
    log.error({ err }, 'AV scan unavailable');
    throw new ScanUnavailableError(err);
  }
  // `isInfected === null` means the scan did not complete; never read that as clean.
  if (result.isInfected === null || result.isInfected === undefined) throw new ScanUnavailableError();
  if (result.isInfected) {
    log.warn({ viruses: result.viruses }, 'Upload flagged by AV scan');
    return { clean: false, reason: result.viruses.join(', ') };
  }
  return { clean: true };
}

function bufferToStream(buffer: Buffer): Readable {
  const stream = new Readable();
  stream.push(buffer);
  stream.push(null);
  return stream;
}
