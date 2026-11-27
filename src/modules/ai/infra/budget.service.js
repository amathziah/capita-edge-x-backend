import { supabase } from '../../../core/database/supabase.js';
import redisService from '../../../core/services/redis.service.js';
import { getTierConfig } from '../../../core/config/tierConfig.js';

const periodForNow = () => {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return {
        start: start.toISOString().slice(0, 10),
        ttlSeconds: Math.max(60, Math.ceil((next.getTime() - now.getTime()) / 1000))
    };
};

// Set AI_QUOTA_ENFORCED=false to lift the monthly query cap for every org
// (e.g. while testing agent behaviour). Any other value, or unset, enforces it.
// When lifted, nothing is reserved or counted, so turning it back on resumes
// from the counts recorded before it was switched off.
export const isQuotaEnforced = () =>
    String(process.env.AI_QUOTA_ENFORCED ?? 'true').trim().toLowerCase() !== 'false';

class AIBudgetService {
    monthlyLimit(tier) {
        return isQuotaEnforced() ? getTierConfig(tier).ai.queriesPerMonth : Infinity;
    }

    normalizeTierKey(key) {
        if (key === 'pro') return 'solo_pro';
        return !key || key === 'free' ? 'starter' : key;
    }

    async getOrganizationTier(orgId) {
        const { data, error } = await supabase
            .from('organizations')
            .select('plan_tier')
            .eq('id', orgId)
            .maybeSingle();
        if (error) throw error;
        return this.normalizeTierKey(data?.plan_tier);
    }

    async _getDatabaseUsage(orgId, periodStart) {
        const { data, error } = await supabase.rpc('get_ai_quota_usage', {
            p_organization_id: orgId,
            p_period_start: periodStart
        });
        if (error) throw error;
        return Number(data || 0);
    }

    async checkPlanBudget(orgId) {
        const tier = await this.getOrganizationTier(orgId);
        const limit = this.monthlyLimit(tier);
        const { start } = periodForNow();
        const used = limit === Infinity ? 0 : await this._getDatabaseUsage(orgId, start);
        // Requests reserve their slot before entering the orchestrator.
        return { allowed: limit === Infinity || used <= limit, limit, used, tier };
    }

    async reserveQuery(orgId) {
        const tier = await this.getOrganizationTier(orgId);
        const limit = this.monthlyLimit(tier);
        const period = periodForNow();
        if (limit === Infinity) {
            return { allowed: true, limit, used: 0, tier, source: isQuotaEnforced() ? 'unlimited_plan' : 'quota_disabled' };
        }

        const key = `ai:quota:month:${orgId}:${period.start}`;
        if ((await redisService.get(key)) === null) {
            const persisted = await this._getDatabaseUsage(orgId, period.start);
            await redisService.setNx(key, String(persisted), period.ttlSeconds);
        }
        const redisCount = await redisService.incrementWithTTLStrict(key, period.ttlSeconds);
        if (redisCount !== null) {
            if (redisCount > limit) {
                await redisService.decrementStrict(key);
                return { allowed: false, limit, used: limit, tier, source: 'redis' };
            }
            const { data, error } = await supabase.rpc('reserve_ai_quota', {
                p_organization_id: orgId,
                p_period_start: period.start,
                p_limit: limit
            });
            if (error || !data) {
                await redisService.decrementStrict(key);
                throw new Error('AI quota persistence is unavailable; request was not started.');
            }
            const reservation = Array.isArray(data) ? data[0] : data;
            if (!reservation.allowed) {
                await redisService.decrementStrict(key);
                return { allowed: false, limit, used: Number(reservation.used), tier, source: 'postgres' };
            }
            return { allowed: true, limit, used: redisCount, tier, source: 'redis' };
        }

        const { data, error } = await supabase.rpc('reserve_ai_quota', {
            p_organization_id: orgId,
            p_period_start: period.start,
            p_limit: limit
        });
        if (error || !data) {
            throw new Error('AI quota service is unavailable; request was not started.');
        }
        const reservation = Array.isArray(data) ? data[0] : data;
        return {
            allowed: Boolean(reservation.allowed),
            limit: Number(reservation.quota_limit),
            used: Number(reservation.used),
            tier,
            source: 'postgres'
        };
    }

    /**
     * Refund one reserved slot. Called when a request fails after reserveQuery
     * succeeded, so outages and server errors do not burn the customer's quota.
     * Best effort: a failed refund is logged, never thrown.
     */
    async releaseQuery(orgId, reservation = {}) {
        if (!reservation?.allowed || reservation.limit === Infinity) return;
        const period = periodForNow();
        try {
            if (reservation.source === 'redis') {
                await redisService.decrementStrict(`ai:quota:month:${orgId}:${period.start}`);
            }
            const { error } = await supabase.rpc('release_ai_quota', {
                p_organization_id: orgId,
                p_period_start: period.start
            });
            if (error) throw error;
        } catch (error) {
            console.warn('[AI Budget] quota release failed:', error?.message || error);
        }
    }

    async getBudgetStatus(userId, orgId) {
        const tier = await this.getOrganizationTier(orgId);
        const limit = this.monthlyLimit(tier);
        if (limit === Infinity) {
            return { userUsed: 0, userMax: Infinity, userRemaining: Infinity, tier, isExhausted: false };
        }
        const { start } = periodForNow();
        let used = null;
        const redisValue = await redisService.get(`ai:quota:month:${orgId}:${start}`);
        if (redisValue !== null && redisValue !== undefined) {
            const parsed = Number(redisValue);
            if (Number.isFinite(parsed)) used = parsed;
        }
        if (used === null) used = await this._getDatabaseUsage(orgId, start);
        return {
            userUsed: used,
            userMax: limit,
            userRemaining: Math.max(0, limit - used),
            tier,
            isExhausted: used >= limit
        };
    }
}

export default AIBudgetService;
