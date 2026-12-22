import aiToolRegistryService from '../workspace/toolRegistry.service.js';
import { buildBrainGraph } from '../growth/brainGraph.js';
import { getDailyBriefing as getBriefing } from '../growth/dailyBriefing.service.js';
import { getWeeklyReport as buildWeeklyReport } from '../reports/weeklyReport.service.js';
import aiOrchestratorService from '../core/orchestrator.service.js';
import playbookService, { describeChecks } from '../playbook/playbook.service.js';
import aiSemanticSearchService from '../search/semantic.service.js';
import { getOrganizationSettings } from './shared.js';
import { APIError } from '../../../core/middleware/errorHandler.js';
import { currentAsOf } from '../../../core/clock/orgClock.js';

/**
 * GET /ai/brain
 * The company brain: the growth knowledge graph projected for display.
 * Read-only and model-free (no AI credits): the same analysis the growth
 * agent plans from. Organization comes from the authenticated request only.
 */
export const getCompanyBrain = async (req, res) => {
    const analysis = await aiToolRegistryService.computeGrowthAnalysis(req.user.organizationId, {});
    res.json({ ...buildBrainGraph(analysis), asOf: currentAsOf() });
};

/**
 * GET /ai/briefing[?refresh=1]
 * Today's plan for the Control Room: goals and approval-gated actions built in
 * code, plus a short model-written headline (cached per org per day).
 * Read-only: every action still needs POST /ai/actions/execute with approved: true.
 */
export const getDailyBriefing = async (req, res) => {
    const llm = (prompt, opts) => aiOrchestratorService._llmCall(prompt, opts);
    const briefing = await getBriefing(req.user.organizationId, { llm, refresh: req.query.refresh === '1' });
    res.json({ ...briefing, asOf: currentAsOf() });
};

/** GET /ai/playbook — the owner's business playbook (empty defaults if none). */
export const getPlaybook = async (req, res) => {
    const playbook = await playbookService.get(req.user.organizationId, { fresh: true });
    res.json({ ...playbook, checkSummary: describeChecks(playbook.checks) });
};

/**
 * PUT /ai/playbook — save the playbook. Validated and clamped server-side;
 * organization comes from the authenticated request only.
 */
export const savePlaybook = async (req, res) => {
    let saved;
    try {
        const { currency } = await getOrganizationSettings(req.user.organizationId).catch(() => ({ currency: '' }));
        saved = await playbookService.save(req.user.organizationId, req.body || {}, { currency });
    } catch (error) {
        if (!error?.code) throw new APIError(error.message || 'Invalid playbook', 400);
        throw error;
    }
    // Keep hybrid search in step (best effort: needs the embedding model).
    aiSemanticSearchService.reindexOrganization(req.user.organizationId).catch(() => {});
    res.json({ ...saved, checkSummary: describeChecks(saved.checks) });
};

/**
 * GET /ai/reports/weekly?offset=1
 * Weekly report (offset 0 = this week so far, 1 = last full week). Numbers
 * are computed in code; the model writes only a digit-free summary and
 * recommendations (cached per org per week).
 */
export const getWeeklyReport = async (req, res) => {
    const llm = (prompt, opts) => aiOrchestratorService._llmCall(prompt, opts);
    const playbook = await playbookService.getSafe(req.user.organizationId);
    res.json({ ...(await buildWeeklyReport(req.user.organizationId, { offset: req.query.offset ?? 1, llm, playbook })), asOf: currentAsOf() });
};
