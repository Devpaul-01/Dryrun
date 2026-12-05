import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
const download = vi.fn();
const remove = vi.fn();
const list = vi.fn();
vi.mock('../../src/config/supabase', () => ({
  supabaseAdmin: () => ({
    from: fake.client.from.bind(fake.client),
    rpc: fake.client.rpc.bind(fake.client),
    storage: { from: () => ({ download, remove, list, createSignedUploadUrl: vi.fn() }) },
  }),
}));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', clamscan: {} } }));
const enqueue = vi.fn();
vi.mock('../../src/jobs/queues', () => ({ enqueue: (...a: unknown[]) => enqueue(...a) }));
const publishStatus = vi.fn();
vi.mock('../../src/realtime/channels', () => ({ publishStatus: (...a: unknown[]) => publishStatus(...a) }));
const scanBuffer = vi.fn();
vi.mock('../../src/modules/files/avScan.service', () => ({
  scanBuffer: (...a: unknown[]) => scanBuffer(...a),
  ScanUnavailableError: class extends Error {},
}));
const extractTextFromPdf = vi.fn();
vi.mock('../../src/modules/files/extraction.service', () => ({
  extractTextFromPdf: (...a: unknown[]) => extractTextFromPdf(...a),
  extractTextFromDocx: vi.fn(),
  extractTextFromUrl: vi.fn(),
  extractTextFromImage: vi.fn(),
}));

import { avScanUploadHandler } from '../../src/jobs/workers/avScanUpload.worker';
import { extractPersonaSourceHandler } from '../../src/jobs/workers/extractPersonaSource.worker';
import { purgeOrphanedUploadsHandler } from '../../src/jobs/workers/purgeOrphanedUploads.worker';
import { sweepStuckPersonasHandler } from '../../src/jobs/workers/sweepStuckPersonas.worker';
import { completeUpload, safeFilename, displayFilename } from '../../src/modules/files/upload.service';
import { updatePersona } from '../../src/modules/practice/persona.service';

const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: null });
};
const pdf = Buffer.from('%PDF-1.4 hello');
const blob = (b: Buffer) => ({ arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
const upload = { id: 'up1', workspace_id: 'w1', purpose: 'persona_source', storage_path: 'w1/x.pdf', mime_type: 'application/pdf', av_scan_status: 'pending', status: 'processing' };
const avJob = (attemptsMade = 0, attempts = 3) => ({ data: { uploadId: 'up1', workspaceId: 'w1' }, attemptsMade, opts: { attempts } }) as any;
const updates = (table: string) => fake.calls.filter((c) => c.table === table && c.op === 'update').map((c) => c.payload);

beforeEach(() => {
  vi.clearAllMocks();
  use(() => undefined);
  remove.mockResolvedValue({ error: null });
  enqueue.mockResolvedValue('job');
});

const avResolver = (over: Record<string, unknown> = {}) => (c: FakeCall): FakeResult | undefined => {
  if (c.table === 'uploads' && c.op === 'select') return { data: { ...upload, ...over } };
  if (c.table === 'persona_sources' && c.op === 'select') return { data: [{ id: 's1', persona_id: 'p1', scenario_type: 'cold_open', status: 'pending' }] };
  return undefined;
};

describe('AV scan worker (PF-02, PF-03, PF-06)', () => {
  it('a scanner outage retries and does NOT delete the file or mark it flagged', async () => {
    use(avResolver());
    download.mockResolvedValue({ data: blob(pdf), error: null });
    scanBuffer.mockRejectedValue(new Error('clamd down'));
    await expect(avScanUploadHandler(avJob(0))).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    expect(updates('uploads')).toEqual([]);
  });

  it('after the last attempt: scan_error, object kept, waiting persona failed', async () => {
    use(avResolver());
    download.mockResolvedValue({ data: blob(pdf), error: null });
    scanBuffer.mockRejectedValue(new Error('clamd down'));
    await expect(avScanUploadHandler(avJob(2))).rejects.toThrow();
    expect(updates('uploads')).toContainEqual({ status: 'failed', av_scan_status: 'scan_error' });
    expect(remove).not.toHaveBeenCalled();
    expect(updates('personas')).toContainEqual(expect.objectContaining({ generation_status: 'failed' }));
  });

  it('a failed download retries too (not "flagged")', async () => {
    use(avResolver());
    download.mockResolvedValue({ data: null, error: { message: 'timeout' } });
    await expect(avScanUploadHandler(avJob(0))).rejects.toThrow(/download/);
    expect(updates('uploads')).toEqual([]);
  });

  it('a real detection deletes the object, flags the upload and fails the waiting persona', async () => {
    use(avResolver());
    download.mockResolvedValue({ data: blob(pdf), error: null });
    scanBuffer.mockResolvedValue({ clean: false, reason: 'Eicar' });
    await avScanUploadHandler(avJob(0));
    expect(updates('uploads')).toContainEqual({ status: 'failed', av_scan_status: 'flagged' });
    expect(remove).toHaveBeenCalledWith(['w1/x.pdf']);
    expect(updates('personas')).toContainEqual(expect.objectContaining({ generation_status: 'failed' }));
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a file that is not what it claims to be is rejected before the scanner or any parser sees it', async () => {
    use(avResolver());
    download.mockResolvedValue({ data: blob(Buffer.from('MZ\x90\x00 not a pdf')), error: null });
    await avScanUploadHandler(avJob(0));
    expect(scanBuffer).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
  });

  it('clean: marks clean and starts extraction through the exactly-once key', async () => {
    use(avResolver());
    download.mockResolvedValue({ data: blob(pdf), error: null });
    scanBuffer.mockResolvedValue({ clean: true });
    await avScanUploadHandler(avJob(0));
    expect(updates('uploads')).toContainEqual({ av_scan_status: 'clean' });
    expect(enqueue).toHaveBeenCalledWith('persona-ingestion', 'extract_persona_source', expect.objectContaining({ personaSourceId: 's1' }), { idempotencyKey: 'extract-s1' });
  });

  it('ignores a job whose workspace does not match the upload', async () => {
    use(avResolver({ workspace_id: 'other' }));
    await avScanUploadHandler(avJob(0));
    expect(download).not.toHaveBeenCalled();
  });
});

describe('extraction worker (PF-02, PF-04)', () => {
  const job = (attemptsMade = 0) => ({ data: { personaId: 'p1', personaSourceId: 's1', workspaceId: 'w1', sourceKind: 'upload' }, attemptsMade, opts: { attempts: 3 } }) as any;
  const res = (av: string) => (c: FakeCall): FakeResult | undefined => {
    if (c.table === 'persona_sources' && c.op === 'select') return { data: { id: 's1', persona_id: 'p1', raw_reference: 'up1', source_kind: 'upload', status: 'pending', scenario_type: 'cold_open' } };
    if (c.table === 'uploads' && c.op === 'select') return { data: { ...upload, av_scan_status: av } };
    return undefined;
  };

  it('does not parse an upload that has not been scanned yet', async () => {
    use(res('pending'));
    await extractPersonaSourceHandler(job());
    expect(download).not.toHaveBeenCalled();
    expect(extractTextFromPdf).not.toHaveBeenCalled();
    expect(updates('persona_sources')).toEqual([]);
  });

  it('fails the persona (visibly) for a flagged upload without parsing it', async () => {
    use(res('flagged'));
    await extractPersonaSourceHandler(job());
    expect(download).not.toHaveBeenCalled();
    expect(updates('personas')).toContainEqual(expect.objectContaining({ generation_status: 'failed' }));
  });

  it('a clean upload is extracted and synthesis is enqueued exactly once by key', async () => {
    use(res('clean'));
    download.mockResolvedValue({ data: blob(pdf), error: null });
    extractTextFromPdf.mockResolvedValue('buyer text');
    await extractPersonaSourceHandler(job());
    expect(updates('persona_sources')).toContainEqual(expect.objectContaining({ status: 'extracted', extracted_text: 'buyer text' }));
    expect(enqueue).toHaveBeenCalledWith('persona-ingestion', 'synthesize_persona', expect.anything(), { idempotencyKey: 'synthesize-s1' });
  });

  it('transient failure retries; the final attempt fails the persona with a reason', async () => {
    use(res('clean'));
    download.mockResolvedValue({ data: null, error: { message: 'net' } });
    await expect(extractPersonaSourceHandler(job(0))).rejects.toThrow();
    expect(updates('personas')).toEqual([]);
    await extractPersonaSourceHandler(job(2));
    expect(updates('personas')).toContainEqual({ generation_status: 'failed', generation_error: expect.any(String) });
    expect(publishStatus).toHaveBeenCalledWith('persona', 'p1', 'extraction_failed', expect.anything());
  });
});

describe('completeUpload (PF-06)', () => {
  const row = { id: 'up1', workspace_id: 'w1', user_id: 'u1', storage_path: 'w1/abc-f.pdf', size_bytes: 10, status: 'uploaded' };
  it('a repeat complete does not re-enqueue', async () => {
    use((c) => (c.table === 'uploads' && c.op === 'select' ? { data: { ...row, status: 'processing' } } : undefined));
    await expect(completeUpload('up1', 'w1', 'u1')).resolves.toEqual({ upload_id: 'up1', status: 'processing' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects when the object is missing from storage', async () => {
    use((c) => (c.table === 'uploads' && c.op === 'select' ? { data: row } : undefined));
    list.mockResolvedValue({ data: [], error: null });
    await expect(completeUpload('up1', 'w1', 'u1')).rejects.toMatchObject({ status: 400 });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects and deletes an object larger than the cap, whatever size was declared', async () => {
    use((c) => (c.table === 'uploads' && c.op === 'select' ? { data: row } : undefined));
    list.mockResolvedValue({ data: [{ name: 'abc-f.pdf', metadata: { size: 50 * 1024 * 1024 } }], error: null });
    await expect(completeUpload('up1', 'w1', 'u1')).rejects.toMatchObject({ status: 400 });
    expect(remove).toHaveBeenCalledWith(['w1/abc-f.pdf']);
  });

  it('claims atomically, enqueues with a stable key, and releases the claim if enqueue fails', async () => {
    use((c) => {
      if (c.table === 'uploads' && c.op === 'select') return { data: row };
      if (c.table === 'uploads' && c.op === 'update' && (c.payload as any).status === 'processing') return { data: { id: 'up1' } };
      return undefined;
    });
    list.mockResolvedValue({ data: [{ name: 'abc-f.pdf', metadata: { size: 10 } }], error: null });
    await completeUpload('up1', 'w1', 'u1');
    expect(enqueue).toHaveBeenCalledWith('persona-ingestion', 'av_scan_upload', expect.anything(), { idempotencyKey: 'av-scan-up1' });
    enqueue.mockRejectedValue(new Error('redis'));
    await expect(completeUpload('up1', 'w1', 'u1')).rejects.toThrow();
    expect(updates('uploads')).toContainEqual({ status: 'uploaded' });
  });
});

describe('filenames (PF-06)', () => {
  it('never lets a client name reach the storage path as-is', () => {
    expect(safeFilename('../../etc/passwd')).toBe('passwd');
    expect(safeFilename('my résumé (final).PDF')).toBe('my_r_sum_final.PDF');
    expect(safeFilename('a\\b\\..\\c.docx')).toBe('c.docx');
    expect(safeFilename('....')).toBe('file');
    expect(safeFilename('x'.repeat(300) + '.pdf').length).toBeLessThanOrEqual(91);
    expect(displayFilename('dir/evil\u0000name.pdf')).toBe('evilname.pdf');
  });
});

describe('orphan purge (PF-09)', () => {
  it('removes failed and orphaned uploads, deletes the row only after the object, and fails the job if any cleanup failed', async () => {
    use((c) => {
      if (c.table === 'uploads' && c.op === 'select') {
        const status = c.filters.find((f) => f[1] === 'status')?.[2];
        if (status === 'failed') return { data: [{ id: 'f1', storage_path: 'a' }, { id: 'f2', storage_path: 'b' }] };
        if (status === 'uploaded') return { data: [{ id: 'o1', storage_path: 'c' }] };
        return { data: [] };
      }
      return undefined;
    });
    remove.mockImplementation(async (paths: string[]) => (paths[0] === 'b' ? { error: { message: 'denied' } } : { error: null }));
    await expect(purgeOrphanedUploadsHandler({} as any)).rejects.toThrow(/1 upload/);
    const deleted = fake.calls.filter((c) => c.table === 'uploads' && c.op === 'delete').length;
    expect(deleted).toBe(2); // f2's row is kept because its object could not be removed
  });
});

describe('persona state (PF-04, PF-07)', () => {
  it('the sweeper fails personas stuck generating', async () => {
    use((c) => (c.table === 'personas' && c.op === 'update' ? { data: [{ id: 'p9' }] } : undefined));
    await sweepStuckPersonasHandler();
    const upd = fake.calls.find((c) => c.table === 'personas' && c.op === 'update');
    expect(upd?.payload).toMatchObject({ generation_status: 'failed' });
    expect(JSON.stringify(upd?.filters)).toContain('generating');
    expect(publishStatus).toHaveBeenCalledWith('persona', 'p9', 'synthesis_failed', expect.anything());
  });

  it('editing a generating placeholder does not force it to ready until every field is filled in', async () => {
    use((c) =>
      c.table === 'personas' && c.op === 'update' && (c.payload as any).name
        ? { data: { id: 'p1', generation_status: 'generating', name: 'Sam', role: 'Generating…', main_pain: '', skepticism_about: '' } }
        : undefined
    );
    const out = await updatePersona('p1', 'w1', { name: 'Sam' });
    expect(out.generation_status).toBe('generating');
    expect(updates('personas').some((p: any) => p.generation_status === 'ready')).toBe(false);
  });

  it('a complete edit of a failed persona makes it ready and clears the error', async () => {
    use((c) =>
      c.table === 'personas' && c.op === 'update'
        ? { data: { id: 'p1', generation_status: 'failed', name: 'Sam', role: 'VP', main_pain: 'x', skepticism_about: 'y' } }
        : undefined
    );
    await updatePersona('p1', 'w1', { name: 'Sam' });
    expect(updates('personas')).toContainEqual({ generation_status: 'ready', generation_error: null });
  });
});
