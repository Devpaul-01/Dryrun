import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall, FakeResult } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: null }));
const upload = vi.fn();
const createSignedUrl = vi.fn();
const list = vi.fn();
const remove = vi.fn();
vi.mock('../../src/config/supabase', () => ({
  supabaseAdmin: () => ({
    from: fake.client.from.bind(fake.client),
    storage: { from: () => ({ upload, createSignedUrl, list, remove }) },
  }),
}));
vi.mock('../../src/modules/files/upload.service', () => ({ STORAGE_BUCKET: 'b' }));
const notify = vi.fn();
vi.mock('../../src/modules/notifications/notifications.service', () => ({ notify: (...a: unknown[]) => notify(...a) }));

import { exportUserDataHandler } from '../../src/jobs/workers/exportUserData.worker';
import { purgeExpiredExportsHandler } from '../../src/jobs/workers/purgeExpiredExports.worker';

const use = (r: (c: FakeCall) => FakeResult | undefined) => {
  fake = createFakeSupabase((c) => r(c) ?? { data: [] });
};
const job = { data: { userId: 'u1' } } as any;
const rows = (n: number, start = 0) => Array.from({ length: n }, (_, i) => ({ id: String(start + i).padStart(6, '0') }));

beforeEach(() => {
  vi.clearAllMocks();
  upload.mockResolvedValue({ error: null });
  createSignedUrl.mockResolvedValue({ data: { signedUrl: 'https://signed' }, error: null });
  use(() => undefined);
});

const base = (c: FakeCall): FakeResult | undefined => {
  if (c.table === 'users') return { data: { id: 'u1', email: 'a@x.co' } };
  if (c.table === 'notification_preferences') return { data: null };
  return undefined;
};

describe('exportUserDataHandler (AW-10)', () => {
  it('pages past the 1000-row cap with keyset pagination', async () => {
    use((c) => {
      const b = base(c);
      if (b) return b;
      if (c.table === 'practice_sessions') {
        const gt = c.filters.find((f) => f[0] === 'gt');
        return { data: gt ? rows(5, 1000) : rows(1000) };
      }
      return undefined;
    });
    await exportUserDataHandler(job);
    const payload = JSON.parse(upload.mock.calls[0][1]);
    expect(payload.sessions).toHaveLength(1005);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('fails loudly (no upload, no "ready" email) when any section cannot be read', async () => {
    use((c) => {
      const b = base(c);
      if (b) return b;
      if (c.table === 'badges') return { error: { message: 'boom' } };
      return undefined;
    });
    await expect(exportUserDataHandler(job)).rejects.toThrow(/badges/);
    expect(upload).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('throws when the upload or the signed link fails', async () => {
    use(base);
    upload.mockResolvedValue({ error: { message: 'full' } });
    await expect(exportUserDataHandler(job)).rejects.toThrow(/upload/);
    upload.mockResolvedValue({ error: null });
    createSignedUrl.mockResolvedValue({ data: null, error: { message: 'x' } });
    await expect(exportUserDataHandler(job)).rejects.toThrow(/link/);
    expect(notify).not.toHaveBeenCalled();
  });

  it('chunks id lists and never selects the non-existent push_tokens.platform column or the token', async () => {
    const sessions = rows(250);
    use((c) => {
      const b = base(c);
      if (b) return b;
      if (c.table === 'practice_sessions') return { data: sessions };
      if (c.table === 'push_tokens') return { data: [{ id: 'p1', token: 'secret', created_at: 't', updated_at: 't' }] };
      return undefined;
    });
    await exportUserDataHandler(job);
    const msgCalls = fake.calls.filter((c) => c.table === 'session_messages');
    expect(msgCalls).toHaveLength(3);
    expect(fake.calls.filter((c) => c.table === 'push_tokens').every((c) => c.columns === '*')).toBe(true);
    const payload = JSON.parse(upload.mock.calls[0][1]);
    expect(payload.push_tokens).toEqual([{ id: 'p1', created_at: 't', updated_at: 't' }]);
  });
});

describe('purgeExpiredExportsHandler (AW-10)', () => {
  const old = new Date(Date.now() - 10 * 86400_000).toISOString();
  const fresh = new Date().toISOString();

  it('removes exports older than the link lifetime and keeps fresh ones', async () => {
    list.mockResolvedValueOnce({ data: [{ name: 'a.json', created_at: old }, { name: 'b.json', created_at: fresh }], error: null });
    remove.mockResolvedValue({ error: null });
    await purgeExpiredExportsHandler();
    expect(remove).toHaveBeenCalledWith(['exports/a.json']);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('fails the job when removal fails', async () => {
    list.mockResolvedValueOnce({ data: [{ name: 'a.json', created_at: old }], error: null });
    remove.mockResolvedValue({ error: { message: 'denied' } });
    await expect(purgeExpiredExportsHandler()).rejects.toThrow(/denied/);
  });

  it('fails the job when listing fails', async () => {
    list.mockResolvedValueOnce({ data: null, error: { message: 'nope' } });
    await expect(purgeExpiredExportsHandler()).rejects.toThrow(/listing/);
  });
});
