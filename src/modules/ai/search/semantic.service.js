import crypto from 'crypto';
import { supabase } from '../../../core/database/supabase.js';
import circuitBreakerService from '../../../core/services/circuitBreaker.service.js';
import { chunkDocument, CHUNKER_VERSION } from '../retrieval/chunker.js';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIMENSIONS = 768;
const MAX_RESULTS = 8;
const CONTEXT_MAX_DOC_CHARS = 12000;

/**
 * Organization-scoped hybrid retrieval for business knowledge.
 * Embeddings and full-text search are combined in Postgres using reciprocal
 * rank fusion. TF-IDF remains only as a resilience fallback when the vector
 * index/migration or embedding provider is unavailable.
 */
class AISemanticSearchService {
    constructor() {
        this.embeddingApiKey = process.env.GEMINI_API_KEY;
    }

    _documentHash(entry) {
        return crypto.createHash('sha256').update(JSON.stringify({
            chunker: CHUNKER_VERSION, // a new chunker re-chunks on the next reindex
            title: entry.title || '',
            category: entry.category || '',
            content: entry.content || '',
            tags: entry.tags || []
        })).digest('hex');
    }

    /** Structure-aware chunks with contextual headers (see retrieval/chunker.js). */
    _chunk(entry) {
        return chunkDocument({ title: entry.title, category: entry.category, content: entry.content, tags: entry.tags || [] });
    }

    /**
     * Optional contextual retrieval (Anthropic, 2024): the model writes one
     * sentence situating each chunk in its document; it is prepended to the
     * chunk before embedding and keyword indexing. Off unless an llm is passed.
     */
    async _situate(entry, chunks, llm) {
        if (!llm || chunks.length < 2) return chunks.map(() => '');
        const doc = String(entry.content || '').slice(0, CONTEXT_MAX_DOC_CHARS);
        const listing = chunks.map((c, i) => `[${i + 1}] ${c.text.slice(0, 500)}`).join('\n');
        const prompt = `<document title="${String(entry.title || '').replace(/"/g, "'")}">\n${doc}\n</document>\n\nChunks of this document:\n${listing}\n\nFor each chunk write ONE short sentence that situates it within the document (what it is about and which part it belongs to), to improve search retrieval. Do not add facts that are not in the document. Return ONLY a JSON array of ${chunks.length} strings in chunk order.`;
        try {
            const raw = await llm(prompt, { maxTokens: 60 * chunks.length + 100 });
            const arr = JSON.parse(String(raw).replace(/^[^\[]*/, '').replace(/[^\]]*$/, ''));
            if (Array.isArray(arr) && arr.length === chunks.length) return arr.map((x) => String(x || '').replace(/\s+/g, ' ').slice(0, 240));
        } catch { /* fall back to code headers only */ }
        return chunks.map(() => '');
    }

    async _embedTexts(texts, taskType) {
        if (!this.embeddingApiKey) throw new Error('Gemini API key is not configured for knowledge embeddings.');
        if (!texts.length) return [];

        const embeddings = [];
        for (let start = 0; start < texts.length; start += 100) {
            const batch = texts.slice(start, start + 100);
            const payload = await circuitBreakerService.fire(`gemini:${EMBEDDING_MODEL}`, {
                fn: async () => {
                    const response = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:batchEmbedContents`,
                        {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'x-goog-api-key': this.embeddingApiKey
                            },
                            body: JSON.stringify({
                                requests: batch.map(text => ({
                                    model: `models/${EMBEDDING_MODEL}`,
                                    content: { parts: [{ text }] },
                                    taskType,
                                    outputDimensionality: EMBEDDING_DIMENSIONS
                                }))
                            })
                        }
                    );
                    const body = await response.json().catch(() => ({}));
                    if (!response.ok) {
                        const error = new Error(body?.error?.message || `Embedding request failed (${response.status}).`);
                        error.status = response.status;
                        throw error;
                    }
                    return body;
                }
            });
            embeddings.push(...(payload.embeddings || []).map(item => item.values || []));
        }
        if (embeddings.length !== texts.length || embeddings.some(v => v.length !== EMBEDDING_DIMENSIONS)) {
            throw new Error('Embedding provider returned an unexpected vector shape.');
        }
        return embeddings;
    }

    async indexEntry(entry, organizationId, { llm = null } = {}) {
        if (!organizationId || !entry?.id || !entry?.content) {
            throw new Error('Knowledge entry id, content, and organization are required for indexing.');
        }
        if (String(entry.organization_id) !== String(organizationId)) {
            throw new Error('Knowledge entry does not belong to this organization.');
        }

        const documentHash = this._documentHash(entry);
        const { data: current, error: currentError } = await supabase
            .from('business_knowledge_chunks')
            .select('id, document_hash')
            .eq('organization_id', organizationId)
            .eq('business_knowledge_id', entry.id);
        if (currentError) throw currentError;
        if (current?.length && current.every(chunk => chunk.document_hash === documentHash)) {
            return { indexed: false, reason: 'unchanged', chunks: current.length };
        }

        const chunks = this._chunk(entry);
        const situated = await this._situate(entry, chunks, llm);
        // What is embedded and keyword-indexed: contextual header (+ model context) + passage.
        const texts = chunks.map((c, i) => (situated[i] ? `${c.header}\nContext: ${situated[i]}\n\n${c.text}` : c.embedText));
        const vectors = await this._embedTexts(texts, 'RETRIEVAL_DOCUMENT');
        const rows = texts.map((content, chunkIndex) => ({
            organization_id: organizationId,
            business_knowledge_id: entry.id,
            chunk_index: chunkIndex,
            document_hash: documentHash,
            title: entry.title,
            category: entry.category,
            tags: entry.tags || [],
            content,
            embedding: `[${vectors[chunkIndex].join(',')}]`
        }));

        if (rows.length) {
            const { error } = await supabase
                .from('business_knowledge_chunks')
                .upsert(rows, { onConflict: 'business_knowledge_id,chunk_index' });
            if (error) throw error;
        }

        const { error: staleError } = await supabase
            .from('business_knowledge_chunks')
            .delete()
            .eq('organization_id', organizationId)
            .eq('business_knowledge_id', entry.id)
            .gte('chunk_index', rows.length);
        if (staleError) throw staleError;

        return { indexed: true, chunks: rows.length };
    }

    async reindexOrganization(organizationId, { entryId, llm = null } = {}) {
        if (!organizationId) throw new Error('Organization is required.');
        let query = supabase
            .from('business_knowledge')
            .select('id, organization_id, title, category, content, tags')
            .eq('organization_id', organizationId);
        if (entryId) query = query.eq('id', entryId);

        const { data: entries, error } = await query;
        if (error) throw error;

        const results = [];
        for (const entry of entries || []) {
            results.push({ id: entry.id, ...(await this.indexEntry(entry, organizationId, { llm })) });
        }
        return {
            processed: results.length,
            indexed: results.filter(result => result.indexed).length,
            unchanged: results.filter(result => !result.indexed).length,
            results
        };
    }

    async _vectorSearch(organizationId, query, limit) {
        const [embedding] = await this._embedTexts([query], 'RETRIEVAL_QUERY');
        const { data, error } = await supabase.rpc('hybrid_search_business_knowledge', {
            p_organization_id: organizationId,
            p_query: query,
            p_query_embedding: `[${embedding.join(',')}]`,
            p_match_count: limit
        });
        if (error) throw error;
        return data || [];
    }

    _tokenize(text) {
        return String(text || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [];
    }

    async _keywordFallback(organizationId, query, limit) {
        const { data, error } = await supabase
            .from('business_knowledge')
            .select('id, title, category, content, tags')
            .eq('organization_id', organizationId);
        if (error) throw error;

        const terms = [...new Set(this._tokenize(query))];
        const ranked = (data || []).map(entry => {
            const text = `${entry.title} ${entry.category} ${entry.content} ${(entry.tags || []).join(' ')}`.toLowerCase();
            const matches = terms.filter(term => text.includes(term));
            return { entry, score: terms.length ? matches.length / terms.length : 0, matchedTerms: matches };
        }).filter(result => result.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);

        return ranked.map(({ entry, score, matchedTerms }) => ({
            business_knowledge_id: entry.id,
            title: entry.title,
            category: entry.category,
            tags: entry.tags || [],
            content: entry.content,
            score,
            matched_terms: matchedTerms,
            retrieval: 'keyword_fallback'
        }));
    }

    async search(organizationId, query, options = {}) {
        const limit = Math.max(1, Math.min(Number(options.limit) || MAX_RESULTS, MAX_RESULTS));
        const normalizedQuery = String(query || '').trim();
        if (!organizationId || !normalizedQuery) {
            return { results: [], total: 0, query: normalizedQuery, grounded: false };
        }

        let results;
        let retrieval = 'hybrid';
        try {
            results = await this._vectorSearch(organizationId, normalizedQuery, limit);
            if (!results.length) {
                // Include legacy records until the reindex endpoint has built
                // their chunk embeddings, and keep useful lexical matches.
                const lexicalResults = await this._keywordFallback(organizationId, normalizedQuery, limit);
                if (lexicalResults.length) {
                    results = lexicalResults;
                    retrieval = 'keyword_fallback';
                }
            }
        } catch (error) {
            console.warn('[AI Knowledge Search] Hybrid search unavailable; using keyword fallback:', error.message);
            retrieval = 'keyword_fallback';
            results = await this._keywordFallback(organizationId, normalizedQuery, limit);
        }

        const formattedResults = (results || []).map(result => ({
            id: result.business_knowledge_id,
            title: result.title,
            category: result.category,
            tags: result.tags || [],
            content: result.content,
            score: Number(result.score || 0),
            matchedTerms: result.matched_terms || [],
            source: { type: 'business_knowledge', id: result.business_knowledge_id, title: result.title }
        }));

        // Tool results must use the { data, meta } contract expected by the
        // orchestrator; otherwise _runTool drops direct-return payloads.
        return {
            data: {
                results: formattedResults,
                total: formattedResults.length,
                query: normalizedQuery,
                retrieval,
                grounded: formattedResults.length > 0,
                hasKnowledgeBase: formattedResults.length > 0
            },
            meta: {
                source: 'business_knowledge_chunks',
                organization_id: organizationId,
                retrieval,
                result_count: formattedResults.length
            }
        };
    }
}

export default new AISemanticSearchService();
