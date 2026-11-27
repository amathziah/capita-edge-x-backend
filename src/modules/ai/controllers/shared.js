import { supabase } from '../../../core/database/supabase.js';
import aiService from '../core/ai.service.js';
import { LIMITS } from '../../../core/config/constants.js';
import { mapConfigToFrontend } from '../../../core/utils/configUtils.js';
import { AI_PRICING, EXCHANGE_RATE } from '../../../core/config/tierConfig.js';
import { toDecimal } from '../../../core/lib/financialMath.js';
import { APIError } from '../../../core/middleware/errorHandler.js';

export const CACHE_TTL = Math.min(LIMITS.AI_CACHE_TTL_MS, 30 * 60 * 1000);
export const AI_ACCESS_EXHAUSTED_MESSAGE = 'AI access is temporarily unavailable for this workspace right now. Upgrade or wait for the next usage cycle to continue.';

class InsightsLRUCache extends Map {
    constructor(maxSize = 200) {
        super();
        this.maxSize = maxSize;
    }

    has(key) {
        return this.get(key) !== null;
    }

    get(key) {
        const entry = super.get(key);
        if (!entry) return null;
        if (Date.now() - entry.timestamp >= CACHE_TTL) {
            super.delete(key);
            return null;
        }
        super.delete(key);
        super.set(key, entry);
        return entry;
    }

    set(key, value) {
        super.delete(key);
        while (this.size >= this.maxSize) {
            super.delete(this.keys().next().value);
        }
        return super.set(key, value);
    }
}

export const insightsCache = new InsightsLRUCache(200);

export const calculateAICost = (usage, model = 'gemini-2.5-flash') => {
    if (!usage) return { tokens: 0, cost: 0 };

    const pricing = AI_PRICING[model] || AI_PRICING['gemini-2.5-flash'] || AI_PRICING['gemini-2.0-flash'];
    const { promptTokenCount = 0, candidatesTokenCount = 0, totalTokenCount = 0 } = usage;

    const usdCost = toDecimal(promptTokenCount).mul(pricing.inputPer1M).plus(
        toDecimal(candidatesTokenCount).mul(pricing.outputPer1M)
    ).div(1000000);

    return {
        tokens: totalTokenCount,
        cost: usdCost.mul(EXCHANGE_RATE.USD_TO_INR).toDecimalPlaces(5).toNumber()
    };
};

export const getAIUsageData = async (organizationId) => {
    const firstOfMonth = new Date();
    firstOfMonth.setDate(1);
    firstOfMonth.setHours(0, 0, 0, 0);

    const timestampColumns = ['createdAt', 'created_at'];
    for (const column of timestampColumns) {
        const { data, error } = await supabase
            .from('ai_requests')
            .select('id, total_tokens')
            .eq('organization_id', organizationId)
            .gte(column, firstOfMonth.toISOString());

        if (!error) {
            return {
                queries: (data || []).length,
                tokens: (data || []).reduce((sum, req) => sum + (req.total_tokens || 0), 0)
            };
        }
    }

    return { queries: 0, tokens: 0 };
};

/**
 * Reserve one AI query slot for this request. The returned object carries the
 * reservation so it can be refunded with releaseAICredit if the request fails.
 */
export const checkAICreditLimit = async (req) => {
    let budget;
    try {
        budget = await aiService.reserveQuery(req.user.organizationId);
    } catch (error) {
        throw new APIError(error.message || 'AI quota service is unavailable.', 503);
    }

    return {
        allowed: budget.allowed,
        limit: budget.limit,
        usage: budget.used,
        reservation: budget
    };
};

/** Refund a reservation made by checkAICreditLimit (best effort, never throws). */
export const releaseAICredit = async (req, credit) => {
    if (!credit?.allowed) return;
    await aiService.releaseQuery(req.user.organizationId, credit.reservation);
};

/**
 * Run `fn` against a reserved slot; refund the slot if `fn` throws so model
 * outages and server errors do not consume the customer's quota.
 */
export const withAICredit = async (req, credit, fn) => {
    try {
        return await fn();
    } catch (error) {
        await releaseAICredit(req, credit);
        throw error;
    }
};

export const limitReachedPayload = () => ({
    error: 'AI access unavailable',
    is_limit_reached: true,
    text: AI_ACCESS_EXHAUSTED_MESSAGE,
    provider: 'system:billing_gate'
});

const MAX_CLIENT_HISTORY = 20;

/**
 * Conversation history for the model.
 *
 * With a conversationId the history is loaded from ai_chat_messages (scoped to
 * this org + user), which is the source of truth and cannot be edited by the
 * client. Without one (first turn, or a client that has not adopted
 * conversation IDs yet) the client-sent history is accepted after shape and
 * size normalisation; it only ever affects the caller's own answer.
 */
export const resolveConversationHistory = async (req, conversationId, clientHistory = []) => {
    if (conversationId) {
        const { data, error } = await supabase
            .from('ai_chat_messages')
            .select('role, content, created_at')
            .eq('conversation_id', conversationId)
            .eq('organization_id', req.user.organizationId)
            .eq('user_id', req.user.id)
            .order('created_at', { ascending: false })
            .limit(MAX_CLIENT_HISTORY);
        if (!error) {
            return (data || []).reverse().map(row => ({ role: row.role === 'user' ? 'user' : 'model', content: row.content }));
        }
        console.warn('[AI History] load failed, falling back to client history:', error.message);
    }

    if (!Array.isArray(clientHistory)) return [];
    return clientHistory.slice(-MAX_CLIENT_HISTORY).map((message) => {
        if (!message || typeof message !== 'object') return null;
        const role = message.role === 'user' ? 'user' : 'model';
        const text = message.content ?? message.text
            ?? (Array.isArray(message.parts) ? message.parts.map(part => (typeof part?.text === 'string' ? part.text : '')).join('') : '');
        const content = String(text || '').slice(0, 4000);
        return content.trim() ? { role, content } : null;
    }).filter(Boolean);
};

/** Record token usage + INR cost for one AI response (no-op when nothing was spent). */
export const recordAIUsage = async (req, response, { customerId = null } = {}) => {
    const modelUsed = response?.provider?.startsWith('gemini:') || response?.provider?.startsWith('cloud:')
        ? response.provider.split(':')[1]
        : 'gemini-2.5-flash';
    const { tokens, cost } = calculateAICost(response?.usage, modelUsed);
    if (tokens <= 0 && cost <= 0) return;
    const { error } = await supabase.from('ai_requests').insert([{
        organization_id: req.user.organizationId,
        user_id: req.user.id,
        ...(customerId ? { customer_id: customerId } : {}),
        model_name: modelUsed,
        total_tokens: tokens,
        cost
    }]);
    if (error) console.error('[AI Usage] audit insert failed:', error.message);
};

/**
 * Persist the user/assistant exchange, creating the conversation on the first
 * turn. Returns the conversationId (or the incoming one if saving failed).
 */
export const persistChatExchange = async (req, conversationId, query, response) => {
    try {
        let id = conversationId;
        if (!id) {
            const { data: conversation, error } = await supabase
                .from('ai_conversations')
                .insert([{
                    organization_id: req.user.organizationId,
                    user_id: req.user.id,
                    title: query.length > 40 ? `${query.substring(0, 40)}...` : query
                }])
                .select('id')
                .single();
            if (error) throw error;
            id = conversation.id;
        }

        const { error } = await supabase.from('ai_chat_messages').insert([
            { organization_id: req.user.organizationId, user_id: req.user.id, conversation_id: id, role: 'user', content: query },
            { organization_id: req.user.organizationId, user_id: req.user.id, conversation_id: id, role: 'model', content: response.text, data: response.data || null }
        ]);
        if (error) throw error;
        return id;
    } catch (error) {
        console.error('Failed to save chat history:', error.message);
        return conversationId || null;
    }
};

export const getOrganizationSettings = async (organizationId) => {
    const { data: config, error } = await supabase
        .from('organization_configs')
        .select('*')
        .eq('organization_id', organizationId)
        .maybeSingle();

    if (error) {
        throw error;
    }

    const mapped = mapConfigToFrontend(config || {});

    return {
        raw: config || {},
        mapped,
        currency: mapped?.currency || 'INR',
        planTier: config?.plan_tier || mapped?.plan_tier || 'starter',
        businessType: mapped?.businessType || mapped?.business_type || 'solopreneur'
    };
};

export const getAIContext = async (req, persona, agentId, history) => {
    let orgSettings = {
        raw: {},
        mapped: {},
        currency: 'INR',
        planTier: req.user?.plan_tier || 'starter',
        businessType: 'solopreneur'
    };

    try {
        orgSettings = await getOrganizationSettings(req.user.organizationId);
    } catch (err) {
        console.error('AI Context Error (Settings):', err);
    }

    const now = new Date();
    const dayOfWeek = now.toLocaleDateString('en-US', { weekday: 'long' });

    const currency = orgSettings.currency;
    const planTier = orgSettings.planTier || req.user?.plan_tier || 'starter';
    const businessType = persona || orgSettings.businessType || 'solopreneur';

    return {
        user: req.user,
        organizationId: req.user.organizationId,
        currency,
        planTier,
        businessType,
        temporal: {
            currentTime: now.toISOString(),
            currentDay: dayOfWeek,
            fiscalYear: now.getMonth() >= 3 ? `${now.getFullYear()}-${now.getFullYear() + 1}` : `${now.getFullYear() - 1}-${now.getFullYear()}`
        },
        settings: orgSettings.mapped,
        history: history || [],
        agentId,
        conversationId: req.body?.conversationId || null,
        query: req.body?.query || null,
        invoices: [],
        customers: [],
        expenses: [],
        payments: [],
        stats: {},
        safeToSpend: {},
        ageing: {},
        growth: {},
        deepContext: {},
        customerInsights: [],
        personaStats: {},
        revenueTrends: []
    };
};
