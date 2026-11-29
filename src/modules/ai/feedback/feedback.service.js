import { supabase } from '../../../core/database/supabase.js';
import defaultMemory from '../memory/memory.service.js';

/**
 * Approval feedback (research phase 2), stored in `ai_feedback_events`.
 *
 * Every time a user approves, edits, rejects or dismisses something the agent
 * produced, one event is recorded. Events are the study log (did users accept
 * the agent's work? how much did they change it? how long did they take?) and
 * the personalization signal: a meaningful edit or a rejection of a customer
 * message becomes a procedural memory for that customer.
 */

export const SUBJECT_TYPES = Object.freeze(['collection_draft', 'action', 'answer', 'insight', 'skill_plan']);
export const DECISIONS = Object.freeze(['approved', 'edited', 'rejected', 'dismissed']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_JSON_CHARS = 20_000;
const MAX_TOKENS_FOR_DISTANCE = 1500;
export const MEANINGFUL_EDIT = 0.15;   // word-level edit distance above which an edit teaches a preference

/** Text of a subject payload: subject + message/body/text, or the string itself. */
export function subjectText(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value !== 'object') return String(value);
    return [value.subject, value.message ?? value.body ?? value.text].filter((x) => typeof x === 'string' && x.trim()).join('\n');
}

const tokenize = (text) => String(text || '').toLowerCase().match(/[\p{L}\p{N}₹$%.,]+/gu) || [];

/**
 * Word-level Levenshtein distance normalised by the longer text (0 = same, 1 = rewritten).
 * Word level, not character level: changing "Hi" to "Dear" is one edit, not four.
 */
export function editDistance(a, b) {
    const x = tokenize(a).slice(0, MAX_TOKENS_FOR_DISTANCE);
    const y = tokenize(b).slice(0, MAX_TOKENS_FOR_DISTANCE);
    if (!x.length && !y.length) return 0;
    if (!x.length || !y.length) return 1;
    let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
    for (let i = 1; i <= x.length; i += 1) {
        const cur = [i];
        for (let j = 1; j <= y.length; j += 1) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return Math.round((prev[y.length] / Math.max(x.length, y.length)) * 1000) / 1000;
}

const boundedJson = (value) => {
    if (value == null) return null;
    const json = JSON.stringify(value);
    if (json.length <= MAX_JSON_CHARS) return value;
    return { truncated: true, text: subjectText(value).slice(0, MAX_JSON_CHARS / 2) };
};

const excerpt = (text, n = 280) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > n ? `${clean.slice(0, n - 1)}…` : clean;
};

export class AIFeedbackService {
    constructor({ db = supabase, memory = defaultMemory, summarize = null, logger = console } = {}) {
        this.db = db;
        this.memory = memory;
        // Optional (prompt) => Promise<string>: turns an edit into a one-line preference.
        this.summarize = summarize;
        this.logger = logger;
    }

    /** Validate and normalise an event. Throws on invalid input (callers return 400). */
    normalise(event = {}) {
        const subjectType = String(event.subjectType || '');
        const decision = String(event.decision || '');
        if (!SUBJECT_TYPES.includes(subjectType)) throw new Error(`subjectType must be one of: ${SUBJECT_TYPES.join(', ')}`);
        if (!DECISIONS.includes(decision)) throw new Error(`decision must be one of: ${DECISIONS.join(', ')}`);
        if (!event.organizationId) throw new Error('organizationId is required');

        const original = event.original ?? {};
        const final = event.final ?? null;
        let resolvedDecision = decision;
        let distance = null;
        // Without the agent's original text there is nothing to compare: an
        // empty original would score as a full rewrite and teach a bogus preference.
        if (final != null && subjectText(original).trim() && (decision === 'approved' || decision === 'edited')) {
            distance = editDistance(subjectText(original), subjectText(final));
            // The client may say "approved" for a lightly edited draft; the text decides.
            resolvedDecision = distance > 0 ? 'edited' : 'approved';
        }
        const uuidOrNull = (v) => (typeof v === 'string' && UUID.test(v) ? v : null);
        const latency = Number(event.latencyMs);
        return {
            organization_id: event.organizationId,
            user_id: uuidOrNull(event.userId),
            conversation_id: uuidOrNull(event.conversationId),
            trace_id: uuidOrNull(event.traceId),
            subject_type: subjectType,
            subject_id: event.subjectId != null ? String(event.subjectId).slice(0, 200) : null,
            customer_id: uuidOrNull(event.customerId),
            decision: resolvedDecision,
            original: boundedJson(original) || {},
            final: boundedJson(final),
            edit_distance: distance,
            latency_ms: Number.isFinite(latency) && latency >= 0 ? Math.min(Math.round(latency), 86_400_000) : null,
            metadata: boundedJson(event.metadata) || {}
        };
    }

    /**
     * Record one event, then learn from it in the background.
     * Returns the stored row summary { id, decision, editDistance }.
     */
    async record(event, { learn = true } = {}) {
        const row = this.normalise(event);
        const { data, error } = await this.db.from('ai_feedback_events').insert([row]).select('id').single();
        if (error) throw error;
        const stored = { id: data?.id || null, decision: row.decision, editDistance: row.edit_distance };
        if (learn) {
            this.learn({ ...row, id: stored.id, customer_name: event.customerName || null })
                .catch((err) => this.logger.warn?.('[AI Feedback] learn failed:', err?.message || err));
        }
        return stored;
    }

    /** Record several events (e.g. one per draft in a collections sweep). Never throws. */
    async recordMany(events = [], options) {
        const out = [];
        for (const event of events) {
            try {
                out.push(await this.record(event, options));
            } catch (error) {
                this.logger.warn?.('[AI Feedback] record failed:', error?.message || error);
                out.push(null);
            }
        }
        return out;
    }

    /**
     * Turn a feedback row into a procedural memory when it says something about
     * how this user wants to address a customer. Returns the memory result or null.
     */
    async learn(row) {
        if (row.subject_type !== 'collection_draft' || !row.customer_id) return null;
        const who = row.customer_name || row.original?.customerName || 'this customer';
        let content = null;
        let salience = 0.5;

        if (row.decision === 'edited' && row.edit_distance >= MEANINGFUL_EDIT) {
            content = await this._describeEdit(who, subjectText(row.original), subjectText(row.final));
            salience = Math.min(0.9, 0.5 + row.edit_distance / 2);
        } else if (row.decision === 'rejected') {
            const reason = typeof row.metadata?.reason === 'string' && row.metadata.reason.trim() ? ` Reason given: ${excerpt(row.metadata.reason, 200)}` : '';
            content = `The user rejected an AI-drafted payment reminder to ${who} without sending it.${reason}`;
            salience = 0.6;
        }
        if (!content) return null;

        return this.memory.remember({
            organizationId: row.organization_id,
            userId: row.user_id,
            kind: 'procedural',
            scopeType: 'customer',
            scopeId: row.customer_id,
            content,
            salience,
            source: 'feedback',
            sourceRef: row.id
        });
    }

    async _describeEdit(who, original, final) {
        if (this.summarize) {
            const prompt = `A user edited an AI-drafted payment reminder to ${who} before sending it.
Describe in ONE sentence (max 30 words) what the edit says about how this user wants to write to ${who}: tone, length, formality, what was added or removed.
Do not repeat amounts, dates or invoice numbers. Start with "When writing to ${who},".

AI draft:
"""${excerpt(original, 1200)}"""

User's version:
"""${excerpt(final, 1200)}"""`;
            try {
                const sentence = String(await this.summarize(prompt) || '').trim().split('\n')[0];
                if (sentence.length >= 20) return sentence.slice(0, 400);
            } catch { /* fall through to the deterministic description */ }
        }
        return `When writing to ${who}, the user rewrote the AI draft. Their sent version: "${excerpt(final)}"`;
    }
}

// The orchestrator's _llmCall walks the model fallback chain and rejects
// truncated output. Imported lazily: the orchestrator imports this module's
// dependencies, so a static import would be circular.
const summarizeWithAgentModel = async (prompt) => {
    const { default: orchestrator } = await import('../core/orchestrator.service.js');
    return orchestrator._llmCall(prompt, { maxTokens: 200 });
};

export default new AIFeedbackService({ summarize: summarizeWithAgentModel });
