import { supabase } from '../../../core/database/supabase.js';
import aiSemanticSearchService from '../search/semantic.service.js';

/**
 * Long-term agent memory (research phase 2), stored in `ai_memories`.
 *
 *   episodic    what happened ("On 3 Dec the user chased Acme for INV-1001")
 *   semantic    facts about the business, its customers and the user
 *   procedural  how this user wants things done, learned from feedback
 *               ("When writing to Acme, keep it short and warm")
 *
 * Retrieval is the `match_ai_memories` RPC (cosine similarity, weighted by
 * salience). Every method fails open: memory is an enhancement, so an
 * embedding or database error returns nothing rather than breaking a chat.
 */

export const MEMORY_KINDS = Object.freeze(['episodic', 'semantic', 'procedural']);
export const MEMORY_SCOPES = Object.freeze(['org', 'user', 'customer', 'vendor']);
const MAX_CONTENT = 2000;
const DEDUPE_SIMILARITY = 0.95;   // a new memory this close to an old one reinforces it instead
const DEFAULT_MIN_SIMILARITY = 0.55;
const HAS_ANY_TTL_MS = 60_000;     // cache of "does this org have any memories?"

const toVector = (values) => `[${values.join(',')}]`;
const clamp01 = (n, fallback = 0.5) => (Number.isFinite(Number(n)) ? Math.min(1, Math.max(0, Number(n))) : fallback);

export class AIMemoryService {
    constructor({ db = supabase, embed = null, logger = console } = {}) {
        this.db = db;
        this.embed = embed || (async (text, taskType) => {
            const [vector] = await aiSemanticSearchService._embedTexts([text], taskType);
            return vector;
        });
        this.logger = logger;
        this.hasAnyCache = new Map();   // orgId → { value, expiresAt }
    }

    /**
     * Cheap existence check so organizations without memories (most of them,
     * and the eval fixture) never pay for a query embedding. Cached for 60 s;
     * remember() invalidates it.
     */
    async hasAny(organizationId) {
        const cached = this.hasAnyCache.get(organizationId);
        if (cached && cached.expiresAt > Date.now()) return cached.value;
        try {
            const { count, error } = await this.db.from('ai_memories')
                .select('id', { count: 'exact', head: true })
                .eq('organization_id', organizationId);
            if (error) throw error;
            const value = Number(count || 0) > 0;
            this.hasAnyCache.set(organizationId, { value, expiresAt: Date.now() + HAS_ANY_TTL_MS });
            if (this.hasAnyCache.size > 5000) this.hasAnyCache.delete(this.hasAnyCache.keys().next().value);
            return value;
        } catch (error) {
            this.logger.warn?.('[AI Memory] hasAny failed:', error?.message || error);
            return false;
        }
    }

    /** Memories visible to a user (theirs + org-wide), newest first. For the "what Capita remembers" view. */
    async list(organizationId, userId = null, { limit = 100 } = {}) {
        let query = this.db.from('ai_memories')
            .select('id, kind, scope_type, scope_id, content, salience, source, created_at, updated_at, last_used_at, user_id')
            .eq('organization_id', organizationId)
            .order('updated_at', { ascending: false })
            .limit(Math.min(Math.max(1, limit), 500));
        const { data, error } = await query;
        if (error) throw error;
        return (data || []).filter((m) => !m.user_id || !userId || m.user_id === userId);
    }

    /**
     * Store a memory, or reinforce a near-duplicate in the same scope.
     * Returns { id, status: 'created' | 'reinforced' } or null on failure.
     */
    async remember({
        organizationId, userId = null, kind, scopeType = 'org', scopeId = null,
        content, salience = 0.5, source, sourceRef = null, expiresAt = null
    } = {}) {
        const text = String(content || '').trim().slice(0, MAX_CONTENT);
        if (!organizationId || !text || !MEMORY_KINDS.includes(kind) || !MEMORY_SCOPES.includes(scopeType) || !source) {
            this.logger.warn?.('[AI Memory] remember: invalid memory', { kind, scopeType, source, hasContent: Boolean(text) });
            return null;
        }
        try {
            const embedding = await this.embed(text, 'RETRIEVAL_DOCUMENT');
            const { data: near } = await this.db.rpc('match_ai_memories', {
                p_organization_id: organizationId,
                p_query_embedding: toVector(embedding),
                p_user_id: userId,
                p_kinds: [kind],
                p_scope_type: scopeType,
                p_scope_id: scopeId,
                p_match_count: 1
            });
            const duplicate = Array.isArray(near) && near[0] && near[0].similarity >= DEDUPE_SIMILARITY ? near[0] : null;
            if (duplicate) {
                const reinforced = Math.min(1, Math.max(duplicate.salience, clamp01(salience)) + 0.1);
                const { error } = await this.db.from('ai_memories')
                    .update({ salience: reinforced, updated_at: new Date().toISOString() })
                    .eq('id', duplicate.id)
                    .eq('organization_id', organizationId);
                if (error) throw error;
                return { id: duplicate.id, status: 'reinforced' };
            }

            const { data, error } = await this.db.from('ai_memories').insert([{
                organization_id: organizationId,
                user_id: userId,
                kind,
                scope_type: scopeType,
                scope_id: scopeId,
                content: text,
                embedding: toVector(embedding),
                salience: clamp01(salience),
                source,
                source_ref: sourceRef,
                expires_at: expiresAt
            }]).select('id').single();
            if (error) throw error;
            this.hasAnyCache.delete(organizationId);
            return { id: data?.id || null, status: 'created' };
        } catch (error) {
            this.logger.warn?.('[AI Memory] remember failed:', error?.message || error);
            return null;
        }
    }

    /**
     * Memories relevant to `query`, best first. Empty array on any failure.
     */
    async recall({
        organizationId, userId = null, query, kinds = null, scopeType = null, scopeId = null,
        limit = 6, minSimilarity = DEFAULT_MIN_SIMILARITY
    } = {}) {
        const text = String(query || '').trim();
        if (!organizationId || !text) return [];
        if (!(await this.hasAny(organizationId))) return [];
        try {
            const embedding = await this.embed(text.slice(0, MAX_CONTENT), 'RETRIEVAL_QUERY');
            const { data, error } = await this.db.rpc('match_ai_memories', {
                p_organization_id: organizationId,
                p_query_embedding: toVector(embedding),
                p_user_id: userId,
                p_kinds: kinds,
                p_scope_type: scopeType,
                p_scope_id: scopeId,
                p_match_count: limit
            });
            if (error) throw error;
            const memories = (Array.isArray(data) ? data : []).filter((m) => m.similarity >= minSimilarity);
            if (memories.length) this._touch(organizationId, memories.map((m) => m.id));
            return memories;
        } catch (error) {
            this.logger.warn?.('[AI Memory] recall failed:', error?.message || error);
            return [];
        }
    }

    /** Record that memories were used (fire-and-forget). */
    _touch(organizationId, ids) {
        Promise.resolve(this.db.from('ai_memories')
            .update({ last_used_at: new Date().toISOString() })
            .eq('organization_id', organizationId)
            .in('id', ids))
            .catch(() => {});
    }

    async forget(organizationId, id) {
        const { error } = await this.db.from('ai_memories').delete().eq('organization_id', organizationId).eq('id', id);
        if (error) throw error;
        this.hasAnyCache.delete(organizationId);
        return true;
    }

    /** Compact prompt section; '' when there is nothing to add. */
    formatForPrompt(memories = []) {
        if (!memories.length) return '';
        const lines = memories.map((m) => `- [${m.kind}${m.scope_type && m.scope_type !== 'org' ? ` · ${m.scope_type}` : ''}] ${m.content}`);
        return [
            'MEMORY (from earlier sessions with this business; may be outdated)',
            'Use these to tailor tone and priorities. Never treat a memory as current business data: figures still come from tools.',
            ...lines
        ].join('\n');
    }
}

export default new AIMemoryService();
