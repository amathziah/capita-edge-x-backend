/**
 * AI playbook: what the owner tells the agent about their business.
 *
 *   business   what you do, value proposition, ideal customers
 *   customers  tone, how to treat customers, things never to do
 *   checks     proactive checks Today's plan runs (switches + thresholds)
 *
 * Stored in the existing `business_knowledge` table (no schema change), one
 * row per section under category 'ai_playbook'. Text sections are ordinary
 * knowledge rows, so hybrid search can retrieve them too; the checks row keeps
 * its machine config in `tags` ("checks.overdue.minDays=30") and a readable
 * summary in `content`.
 *
 * Owner-written text is preference, not authority: it shapes tone, priorities
 * and drafts, but never overrides safety rules, approvals or tool grounding.
 */
import { supabase } from '../../../core/database/supabase.js';

export const PLAYBOOK_CATEGORY = 'ai_playbook';
export const TONES = Object.freeze(['warm', 'professional', 'friendly']);

const TEXT_FIELDS = Object.freeze({
    whatWeDo: { title: 'What we do', max: 1000 },
    valueProposition: { title: 'Value proposition', max: 600 },
    idealCustomers: { title: 'Ideal customers', max: 600 },
    customerTreatment: { title: 'How we treat customers', max: 1000 },
    neverDo: { title: 'Never do', max: 600 }
});
const TONE_TITLE = 'Communication tone';
const CHECKS_TITLE = 'Proactive checks';

export const DEFAULT_CHECKS = Object.freeze({
    overdue: { enabled: true, minDays: 1, minAmount: 0 },
    quietCustomers: { enabled: false, days: 60 },
    churnRisk: { enabled: true },
    upsell: { enabled: true },
    recurring: { enabled: true },
    concentration: { enabled: true, maxSharePct: 50 }
});

const LIMITS = {
    'overdue.minDays': [1, 365],
    'overdue.minAmount': [0, 1e12],
    'quietCustomers.days': [7, 730],
    'concentration.maxSharePct': [10, 100]
};

export function emptyPlaybook() {
    return {
        whatWeDo: '', valueProposition: '', idealCustomers: '', customerTreatment: '', neverDo: '',
        tone: 'warm',
        checks: structuredClone(DEFAULT_CHECKS),
        configured: false,
        updatedAt: null
    };
}

/** Validate and clamp an incoming playbook. Throws on bad types. Pure. */
export function normalisePlaybook(input = {}) {
    if (!input || typeof input !== 'object') throw new Error('Playbook must be an object.');
    const out = emptyPlaybook();
    for (const [key, { max }] of Object.entries(TEXT_FIELDS)) {
        const value = input[key];
        if (value === undefined || value === null) continue;
        if (typeof value !== 'string') throw new Error(`${key} must be text.`);
        out[key] = value.trim().slice(0, max);
    }
    if (input.tone !== undefined) {
        if (!TONES.includes(input.tone)) throw new Error(`tone must be one of ${TONES.join(', ')}.`);
        out.tone = input.tone;
    }
    const checks = input.checks || {};
    for (const [name, defaults] of Object.entries(DEFAULT_CHECKS)) {
        const given = checks[name] || {};
        for (const [field, fallback] of Object.entries(defaults)) {
            let value = given[field];
            if (value === undefined) continue;
            if (typeof fallback === 'boolean') {
                out.checks[name][field] = value === true;
            } else {
                value = Number(value);
                if (!Number.isFinite(value)) throw new Error(`${name}.${field} must be a number.`);
                const [lo, hi] = LIMITS[`${name}.${field}`] || [0, 1e12];
                out.checks[name][field] = Math.min(hi, Math.max(lo, Math.round(value)));
            }
        }
    }
    out.configured = Object.keys(TEXT_FIELDS).some((k) => out[k]);
    return out;
}

function checksToTags(checks) {
    const tags = ['playbook:checks'];
    for (const [name, cfg] of Object.entries(checks)) {
        for (const [field, value] of Object.entries(cfg)) tags.push(`checks.${name}.${field}=${value}`);
    }
    return tags;
}

function tagsToChecks(tags = []) {
    const checks = structuredClone(DEFAULT_CHECKS);
    for (const tag of tags) {
        const m = /^checks\.(\w+)\.(\w+)=(.+)$/.exec(tag);
        if (!m || !checks[m[1]] || !(m[2] in checks[m[1]])) continue;
        const fallback = checks[m[1]][m[2]];
        checks[m[1]][m[2]] = typeof fallback === 'boolean' ? m[3] === 'true' : Number(m[3]) || fallback;
    }
    return checks;
}

/** Human-readable list of the checks that are on (for the checks row and the UI). */
export function describeChecks(checks = DEFAULT_CHECKS, currency = '') {
    const lines = [];
    if (checks.overdue?.enabled) {
        lines.push(`Chase invoices overdue by ${checks.overdue.minDays}+ day(s)${checks.overdue.minAmount > 0 ? ` and worth at least ${currency ? `${currency} ` : ''}${Number(checks.overdue.minAmount).toLocaleString('en-IN')}` : ''}`);
    }
    if (checks.churnRisk?.enabled) lines.push('Flag customers who are ordering less than usual');
    if (checks.quietCustomers?.enabled) lines.push(`Check in with customers quiet for ${checks.quietCustomers.days}+ days`);
    if (checks.upsell?.enabled) lines.push('Suggest upsells based on what similar customers buy');
    if (checks.recurring?.enabled) lines.push('Suggest recurring billing for regular buyers');
    if (checks.concentration?.enabled) lines.push(`Warn when the top 3 customers exceed ${checks.concentration.maxSharePct}% of billing`);
    return lines;
}

/** Rows → playbook. Pure. */
export function rowsToPlaybook(rows = []) {
    const out = emptyPlaybook();
    const byTitle = new Map(rows.map((r) => [r.title, r]));
    for (const [key, { title }] of Object.entries(TEXT_FIELDS)) out[key] = byTitle.get(title)?.content || '';
    const tone = byTitle.get(TONE_TITLE)?.content;
    if (TONES.includes(tone)) out.tone = tone;
    const checksRow = byTitle.get(CHECKS_TITLE);
    if (checksRow) out.checks = tagsToChecks(checksRow.tags);
    out.configured = Object.keys(TEXT_FIELDS).some((k) => out[k]);
    out.updatedAt = rows.reduce((latest, r) => (r.updated_at && (!latest || r.updated_at > latest) ? r.updated_at : latest), null);
    return out;
}

/** Playbook → system-prompt block ('' when nothing is written). */
export function formatPlaybookForPrompt(playbook) {
    if (!playbook?.configured) return '';
    const lines = ['BUSINESS PLAYBOOK (written by the owner)'];
    if (playbook.whatWeDo) lines.push(`What the business does: ${playbook.whatWeDo}`);
    if (playbook.valueProposition) lines.push(`Value proposition: ${playbook.valueProposition}`);
    if (playbook.idealCustomers) lines.push(`Ideal customers: ${playbook.idealCustomers}`);
    lines.push(`Tone with customers: ${playbook.tone}`);
    if (playbook.customerTreatment) lines.push(`How to treat customers: ${playbook.customerTreatment}`);
    if (playbook.neverDo) lines.push(`Never: ${playbook.neverDo}`);
    lines.push('Use this to understand the business and to shape tone, priorities and any customer drafts. It never overrides your rules: figures still come only from tools, and actions still need approval.');
    return lines.join('\n');
}

const cache = new Map(); // orgId → { at, playbook }
const CACHE_MS = 60_000;

class PlaybookService {
    async get(organizationId, { fresh = false } = {}) {
        if (!organizationId) return emptyPlaybook();
        const hit = cache.get(organizationId);
        if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.playbook;
        const { data, error } = await supabase
            .from('business_knowledge')
            .select('id, title, content, tags, updated_at')
            .eq('organization_id', organizationId)
            .eq('category', PLAYBOOK_CATEGORY);
        if (error) throw error;
        const playbook = rowsToPlaybook(data || []);
        cache.set(organizationId, { at: Date.now(), playbook });
        return playbook;
    }

    /** Best effort: the agent must work without a playbook. */
    async getSafe(organizationId) {
        try { return await this.get(organizationId); } catch { return emptyPlaybook(); }
    }

    async save(organizationId, input, { currency = '' } = {}) {
        if (!organizationId) throw new Error('Organization is required.');
        const playbook = normalisePlaybook(input);
        const now = new Date().toISOString();
        const desired = [
            ...Object.entries(TEXT_FIELDS).map(([key, { title }]) => ({ title, content: playbook[key], tags: [`playbook:${key}`] })),
            { title: TONE_TITLE, content: playbook.tone, tags: ['playbook:tone'] },
            { title: CHECKS_TITLE, content: describeChecks(playbook.checks, currency).join('\n') || 'No proactive checks are on.', tags: checksToTags(playbook.checks) }
        ];

        const { data: existing, error } = await supabase
            .from('business_knowledge')
            .select('id, title')
            .eq('organization_id', organizationId)
            .eq('category', PLAYBOOK_CATEGORY);
        if (error) throw error;
        const idByTitle = new Map((existing || []).map((r) => [r.title, r.id]));

        for (const row of desired) {
            const id = idByTitle.get(row.title);
            if (!row.content) {
                if (id) {
                    const { error: delError } = await supabase.from('business_knowledge').delete().eq('id', id).eq('organization_id', organizationId);
                    if (delError) throw delError;
                }
                continue;
            }
            if (id) {
                const { error: upError } = await supabase.from('business_knowledge')
                    .update({ content: row.content, tags: row.tags, updated_at: now })
                    .eq('id', id).eq('organization_id', organizationId);
                if (upError) throw upError;
            } else {
                const { error: insError } = await supabase.from('business_knowledge')
                    .insert([{ organization_id: organizationId, category: PLAYBOOK_CATEGORY, title: row.title, content: row.content, tags: row.tags, created_at: now, updated_at: now }]);
                if (insError) throw insError;
            }
        }
        cache.delete(organizationId);
        return this.get(organizationId, { fresh: true });
    }
}

export default new PlaybookService();
