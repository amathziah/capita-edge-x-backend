import { supabase } from '../../../core/database/supabase.js';
import aiService from '../core/ai.service.js';
import aiOrchestratorService from '../core/orchestrator.service.js';
import aiGuidedDeskService from '../workspace/guidedDesk.service.js';
import analyticsService from '../../analytics/analytics.service.js';
import { APIError } from '../../../core/middleware/errorHandler.js';
import { PERSONA_META, DEFAULT_META, defaultActions, personaActions } from '../../../core/config/personas.js';
import { getTierLimit } from '../../../core/config/tierConfig.js';
import { toDecimal } from '../../../core/lib/financialMath.js';
import {
    CACHE_TTL,
    checkAICreditLimit,
    getAIContext,
    getAIUsageData,
    getOrganizationSettings,
    insightsCache,
    limitReachedPayload,
    persistChatExchange,
    recordAIUsage,
    releaseAICredit,
    resolveConversationHistory,
    withAICredit
} from './shared.js';

const assertConversationOwnership = async (conversationId, req) => {
    if (!conversationId) return;
    const { data, error } = await supabase
        .from('ai_conversations')
        .select('id')
        .eq('id', conversationId)
        .eq('organization_id', req.user.organizationId)
        .eq('user_id', req.user.id)
        .maybeSingle();
    if (error || !data) throw new APIError('Conversation not found', 404);
};

/** Shared preamble for chat endpoints: ownership, trusted history, context. */
const prepareChat = async (req) => {
    const { query, agentId, persona, history, conversationId } = req.body;
    if (!query) throw new APIError('Query is required', 400);
    await assertConversationOwnership(conversationId, req);
    const resolvedHistory = await resolveConversationHistory(req, conversationId, history);
    const context = await getAIContext(req, persona, agentId, resolvedHistory);
    return { query, conversationId, context };
};

export const getAIUsageStatus = async (req, res) => {
    const [usage, budget, { data: org }] = await Promise.all([
        getAIUsageData(req.user.organizationId),
        aiService.getBudgetStatus(req.user.id, req.user.organizationId),
        supabase.from('organizations').select('plan_tier').eq('id', req.user.organizationId).single()
    ]);

    const tokenLimit = getTierLimit(org?.plan_tier || 'starter', 'ai_token_limit');

    res.json({
        usage: budget.userUsed,
        limit: budget.userMax,
        tier: org?.plan_tier || 'starter',
        remaining: budget.userRemaining,
        percent: budget.userMax === Infinity ? 0 : Math.min(100, Math.round((budget.userUsed / Math.max(1, budget.userMax)) * 100)),
        queryUsage: budget.userUsed,
        queryLimit: budget.userMax,
        tokenUsage: usage.tokens,
        tokenLimit,
        tokenRemaining: tokenLimit === Infinity ? Infinity : Math.max(0, tokenLimit - usage.tokens)
    });
};

export const getConfig = async (req, res) => {
    const { persona } = req.query;
    const meta = PERSONA_META[persona] || DEFAULT_META;
    const actions = personaActions[persona] || defaultActions;

    res.json({ meta, actions });
};

export const processChat = async (req, res) => {
    const { query, conversationId, context } = await prepareChat(req);

    // Cache hits are answered before reserving quota, so they are free.
    const cached = await aiOrchestratorService.getCachedResponse(query, context);
    if (cached) {
        cached.conversationId = await persistChatExchange(req, conversationId, query, cached);
        return res.json(cached);
    }

    const credit = await checkAICreditLimit(req);
    if (!credit.allowed) return res.status(200).json(limitReachedPayload());

    const response = await withAICredit(req, credit, () => aiOrchestratorService.processQuery(query, context));
    await recordAIUsage(req, response);
    response.conversationId = await persistChatExchange(req, conversationId, query, response);
    res.json(response);
};

export const processChatStream = async (req, res) => {
    let aborted = false;
    let heartbeatTimer = null;
    let credit = null;
    let completed = false;

    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    let prepared;
    try {
        prepared = await prepareChat(req);
    } catch (error) {
        res.status(error.statusCode || 500).json({ error: error.message || 'AI processing failed.' });
        return;
    }
    const { query, conversationId: incomingConvId, context } = prepared;

    try {
        const cached = await aiOrchestratorService.getCachedResponse(query, context).catch(() => null);
        if (!cached) {
            try {
                credit = await checkAICreditLimit(req);
            } catch (error) {
                res.status(503).json({ error: error.message || 'AI quota service is unavailable.' });
                return;
            }
            if (!credit.allowed) {
                res.status(200).json(limitReachedPayload());
                return;
            }
        }

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('Keep-Alive', 'timeout=120');
        res.setHeader('X-Accel-Buffering', 'no');   // nginx: disable buffering
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.flushHeaders();

        req.on('close', () => { aborted = true; });

        // Heartbeat every 5 s — keeps the connection alive and lets the client
        // detect a stalled stream vs a normal network loss.
        heartbeatTimer = setInterval(() => {
            if (!aborted) {
                try { res.write(': heartbeat\n\n'); } catch { /* ignore */ }
            }
        }, 5000);

        const stream = cached
            ? (async function* () { yield { type: 'complete', ...cached }; })()
            : aiOrchestratorService.processQueryStream(query, context);

        for await (const chunk of stream) {
            if (chunk.type !== 'complete') {
                if (!aborted) send(chunk);
                continue;
            }

            completed = true;
            if (!cached) await recordAIUsage(req, chunk);
            // Persist even if the client disconnected: the answer was produced
            // (and paid for) and should appear in the conversation history.
            const conversationId = await persistChatExchange(req, incomingConvId, query, chunk);

            if (!aborted) {
                send({
                    type: 'complete',
                    text: chunk.text,
                    action: chunk.action,
                    usage: chunk.usage,
                    provider: chunk.provider,
                    conversationId,
                    traceId: chunk.traceId,
                    budget: chunk.budget,
                    data: chunk.data,
                    cached: Boolean(cached)
                });
            }
        }
    } catch (error) {
        console.error('processChatStream error:', error.message);
        if (!completed) await releaseAICredit(req, credit);
        if (!res.headersSent) {
            res.status(error.statusCode || 503).json({ error: error.message || 'AI processing failed.' });
            return;
        }
        if (!aborted) {
            const userMessage = error.message?.includes('GoogleGenerativeAI') ||
                error.message?.includes('parse stream') ||
                error.message?.includes('fetch failed')
                ? 'The AI service hit a temporary issue. Please try again.'
                : (error.message || 'AI processing failed.');
            send({ type: 'error', message: userMessage });
        }
    } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        res.end();
    }
};

export const getDomainWorkspace = async (req, res) => {
    const { domain } = req.params;
    const view = String(req.query?.view || 'overview');

    if (!aiGuidedDeskService.isSupportedDomain(domain)) {
        throw new APIError('Unsupported AI workspace domain', 400);
    }

    const settings = await getOrganizationSettings(req.user.organizationId).catch(() => null);
    const businessType = req.query?.persona || settings?.businessType || 'solopreneur';
    const workspace = await aiGuidedDeskService.getWorkspace(domain, req.user.organizationId, view, { businessType });
    res.json(workspace);
};

export const magicFill = async (req, res) => {
    const { text } = req.body;

    if (!text) throw new APIError('Text input is required', 400);

    const credit = await checkAICreditLimit(req);
    if (!credit.allowed) return res.status(200).json(limitReachedPayload());

    const parsed = await withAICredit(req, credit, () =>
        aiService.parseInvoiceText(text, `${req.user.organizationId}:${req.user.id}`));
    await recordAIUsage(req, parsed);
    res.json(parsed);
};

export const auditInvoice = async (req, res) => {
    const credit = await checkAICreditLimit(req);
    if (!credit.allowed) {
        return res.json({
            riskScore: 0,
            suggestions: ['AI audit is unavailable until your AI usage resets or your plan is upgraded.'],
            is_limit_reached: true
        });
    }

    const audit = await withAICredit(req, credit, () =>
        aiService.auditInvoice(req.body, `${req.user.organizationId}:${req.user.id}`));
    await recordAIUsage(req, audit);
    res.json(audit);
};

// Rule-based (no model call), so it does not consume AI quota.
export const getInsights = async (req, res) => {
    const orgId = req.user.organizationId;
    const { persona } = req.query;
    const cacheKey = `${orgId}:${persona || 'default'}`;

    const cached = insightsCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
        return res.json(cached.data);
    }

    const [
        settingsBundle,
        stats,
        safeToSpend,
        personaStats
    ] = await Promise.all([
        Promise.resolve(getOrganizationSettings(orgId)).catch(() => ({ raw: {}, mapped: {}, currency: 'INR' })),
        analyticsService.getDashboardStats(orgId).catch(() => ({})),
        analyticsService.getSafeToSpend(orgId).catch(() => ({})),
        analyticsService.getPersonaStats(orgId, persona || 'solopreneur').catch(() => ({}))
    ]);

    const insights = await aiService.generateInsights({
        user: req.user,
        organizationId: orgId,
        settings: settingsBundle?.mapped || {},
        currency: settingsBundle?.currency || 'INR',
        stats: stats || {},
        safeToSpend: safeToSpend || {},
        personaStats: personaStats || {},
        businessType: persona
    });

    insightsCache.set(cacheKey, { data: insights, timestamp: Date.now() });
    res.json(insights);
};

// Local trailing-average forecast (no model call), so it does not consume AI quota.
export const predictRevenue = async (req, res) => {
    let historicalData = req.body?.historicalData;
    if (!historicalData || (Array.isArray(historicalData) && historicalData.length === 0)) {
        const { data: invoices } = await supabase
            .from('invoices')
            .select('total, createdAt, status')
            .eq('organization_id', req.user.organizationId)
            .order('createdAt', { ascending: true });

        const monthlyTotals = (invoices || []).reduce((acc, inv) => {
            if (inv.status !== 'paid') return acc;
            const month = new Date(inv.createdAt).toISOString().slice(0, 7);
            acc[month] = (acc[month] || toDecimal(0)).plus(inv.total || 0);
            return acc;
        }, {});
        historicalData = Object.fromEntries(Object.entries(monthlyTotals).map(([month, amount]) => [month, amount.toNumber()]));
    }

    res.json(aiService.predictRevenue(historicalData));
};
