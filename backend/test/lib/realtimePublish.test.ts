import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', supabase: { url: () => 'https://p.supabase.co', serviceRoleKey: () => 'svc' } } }));
import { publishStatus } from '../../src/realtime/channels';

describe('publishStatus (PF-10)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sends one stateless HTTP broadcast per event — no channel objects', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 202 });
    await publishStatus('persona', 'p1', 'ready_for_review', { personaId: 'p1' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://p.supabase.co/realtime/v1/api/broadcast');
    expect(JSON.parse(init.body)).toEqual({ messages: [{ topic: 'persona:p1', event: 'ready_for_review', payload: { personaId: 'p1' }, private: false }] });
  });

  it('never throws: network errors and rejections are swallowed (polling fallback covers it)', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    await expect(publishStatus('session', 's1', 'x', {})).resolves.toBeUndefined();
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    await expect(publishStatus('session', 's1', 'x', {})).resolves.toBeUndefined();
  });
});
