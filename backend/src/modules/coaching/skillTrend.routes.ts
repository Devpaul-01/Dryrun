import { Router } from 'express';
import { asyncHandler } from '../../lib/asyncHandler';
import { supabaseAdmin } from '../../config/supabase';
import { cached, cacheKeys, CACHE_TTL } from '../../config/cache';

const router = Router();

router.get(
  '/skill-trend',
  asyncHandler(async (req, res) => {
    // Invalidated from modules/coaching/scoring.service.ts's
    // recomputeSkillTrendForUser() whenever a new trend snapshot is
    // written for this user+workspace pair.
    const trend = await cached(
      cacheKeys.skillTrend(req.user!.id, req.workspace!.id),
      { ttlSeconds: CACHE_TTL.LIST_MINUTES_2 },
      async () => {
        const { data } = await supabaseAdmin()
          .from('user_skill_trend')
          .select('*')
          .eq('user_id', req.user!.id)
          .eq('workspace_id', req.workspace!.id)
          .order('period_start', { ascending: false })
          .limit(12);
        return data ?? [];
      }
    );
    res.json({ trend });
  })
);

router.get(
  '/skill-trend/goals',
  asyncHandler(async (req, res) => {
    // AUDIT FIX (JC-03): aggregated by the database (GROUP BY) over every goal, with no row cap.
    const { data, error } = await supabaseAdmin().rpc('goal_achievement_rates', {
      p_user_id: req.user!.id,
      p_workspace_id: req.workspace!.id,
    });
    if (error) throw error;
    const rates = ((data ?? []) as { goal_type: string; total: number; achieved: number }[]).map((r) => ({
      goal_type: r.goal_type,
      rate: r.total > 0 ? Math.round((r.achieved / r.total) * 100) : 0,
      total: r.total,
    }));
    res.json({ goal_achievement_rates: rates });
  })
);

export default router;
