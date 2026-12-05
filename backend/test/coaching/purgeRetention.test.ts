import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase, FakeCall } from '../helpers/fakeSupabase';

let fake = createFakeSupabase(() => ({ data: 0 }));
vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: () => fake.client }));
vi.mock('../../src/config/env', () => ({ env: { logLevel: 'silent', isProduction: false, nodeEnv: 'test' } }));

import { purgeAiScoringEvaluationsHandler, purgeOldNotificationsHandler, RETENTION } from '../../src/jobs/workers/purgeRetention.worker';

const NOW = new Date('2026-12-05T00:00:00Z');
const DAY = 86_400_000;

describe('retention workers (JC-07, JC-08)', () => {
  beforeEach(() => {
    fake = createFakeSupabase(() => ({ data: 0 }));
  });

  it('purges AI evaluations with the configured cutoffs', async () => {
    await purgeAiScoringEvaluationsHandler(undefined, NOW);
    const [c] = fake.calls;
    expect(c.table).toBe('purge_ai_scoring_evaluations');
    expect(c.payload).toMatchObject({
      p_before: new Date(NOW.getTime() - RETENTION.aiEvaluationsDays * DAY).toISOString(),
      p_flagged_before: new Date(NOW.getTime() - RETENTION.aiEvaluationsFlaggedDays * DAY).toISOString(),
      p_limit: 5000,
    });
  });

  it('keeps going while full batches are deleted, then stops', async () => {
    let n = 0;
    fake = createFakeSupabase((_c: FakeCall) => ({ data: ++n < 3 ? 5000 : 12 }));
    await purgeOldNotificationsHandler(undefined, NOW);
    expect(fake.calls).toHaveLength(3);
  });

  it('a database error propagates so the job retries', async () => {
    fake = createFakeSupabase(() => ({ error: { message: 'locked' } }));
    await expect(purgeOldNotificationsHandler(undefined, NOW)).rejects.toThrow(/purge_notifications_log failed/);
  });

  it('retention defaults are sane', () => {
    expect(RETENTION.aiEvaluationsDays).toBeLessThan(RETENTION.aiEvaluationsFlaggedDays);
    expect(RETENTION.aiEvaluationsDays).toBeGreaterThan(0);
  });
});
