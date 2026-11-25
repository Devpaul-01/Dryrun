import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: [] }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));

import {
  getDisplaySubscription,
  getLiveSubscription,
  reapStaleIncompleteSubscriptions,
} from '../../src/modules/billing/subscriptions.repo';

beforeEach(() => {
  fake = createFakeSupabase(() => ({ data: [] }));
});

describe('getLiveSubscription (BL-01)', () => {
  it('only ever asks for live statuses, never incomplete', async () => {
    await getLiveSubscription('ws-1');
    const call = fake.calls[0];
    const statusFilter = call.filters.find((f) => f[1] === 'status');
    expect(statusFilter?.[0]).toBe('in');
    expect(statusFilter?.[2]).toEqual(['active', 'past_due']);
  });

  it('prefers the active row even when a past_due row is newer', async () => {
    fake = createFakeSupabase(() => ({
      data: [
        { id: 'b', status: 'past_due', created_at: '2026-02-01' },
        { id: 'a', status: 'active', created_at: '2026-01-01' },
      ],
    }));
    const sub = await getLiveSubscription<{ id: string }>('ws-1');
    expect(sub?.id).toBe('a');
  });

  it('returns null when the workspace has no live subscription', async () => {
    expect(await getLiveSubscription('ws-1')).toBeNull();
  });

  it('throws on database errors instead of silently resolving to "no subscription"', async () => {
    fake = createFakeSupabase(() => ({ error: new Error('db down') }));
    await expect(getLiveSubscription('ws-1')).rejects.toThrow('db down');
  });
});

describe('getDisplaySubscription (BL-01)', () => {
  it('returns the live subscription without looking further', async () => {
    fake = createFakeSupabase(() => ({ data: [{ id: 'live', status: 'active' }] }));
    const sub = await getDisplaySubscription('ws-1');
    expect(sub?.id).toBe('live');
    expect(fake.calls).toHaveLength(1);
  });

  it('falls back to the newest finished subscription and excludes incomplete rows', async () => {
    const seen: FakeCall[] = [];
    fake = createFakeSupabase((call) => {
      seen.push(call);
      return call.single ? { data: { id: 'old', status: 'canceled' } } : { data: [] };
    });
    const sub = await getDisplaySubscription('ws-1');
    expect(sub?.id).toBe('old');
    const fallback = seen[1];
    expect(fallback.filters).toContainEqual(['neq', 'status', 'incomplete']);
  });
});

describe('reapStaleIncompleteSubscriptions', () => {
  it('deletes only incomplete rows older than the cutoff', async () => {
    fake = createFakeSupabase(() => ({ data: [{ id: '1' }, { id: '2' }] }));
    const n = await reapStaleIncompleteSubscriptions(24);
    expect(n).toBe(2);
    const call = fake.calls[0];
    expect(call.op).toBe('delete');
    expect(call.filters).toContainEqual(['eq', 'status', 'incomplete']);
    expect(call.filters.some((f) => f[0] === 'lt' && f[1] === 'created_at')).toBe(true);
  });
});
