import crypto from 'crypto';
import { supabase } from '../../../core/database/supabase.js';
import circuitBreakerService from '../../../core/services/circuitBreaker.service.js';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIMENSIONS = 768;
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 160;
const MAX_RESULTS = 8;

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
            title: entry.title || '',
            category: entry.category || '',
            content: entry.content || '',
            tags: entry.tags || []
        })).digest('hex');
    }

    _splitIntoChunks(text) {
        const normalized = String(text || '').replace(/\s+/g, ' ').trim();
        if (!normalized) return [];

        const chunks = [];
        let start = 0;
        while (start < normalized.length) {
            let end = Math.min(start + CHUNK_SIZE, normalized.length);
            if (end < normalized.length) {
                const boundary = normalized.lastIndexOf(' ', end);
                if (boundary > start + Math.floor(CHUNK_SIZE * 0.65)) end = boundary;
            }
            chunks.push(normalized.slice(start, end).trim());
            if (end >= normalized.length) break;
            start = Math.max(start + 1, end - CHUNK_OVERLAP);
        }
        return chunks;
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

    async indexEntry(entry, organizationId) {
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

        const header = [entry.title, entry.category, ...(entry.tags || [])].filter(Boolean).join('\n');
        const chunks = this._splitIntoChunks(entry.content);
        const texts = chunks.map(chunk => `${header}\n\n${chunk}`);
        const vectors = await this._embedTexts(texts, 'RETRIEVAL_DOCUMENT');
        const rows = chunks.map((content, chunkIndex) => ({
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

    async reindexOrganization(organizationId, { entryId } = {}) {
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
            results.push({ id: entry.id, ...(await this.indexEntry(entry, organizationId)) });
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
