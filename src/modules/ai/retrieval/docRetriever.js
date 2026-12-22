/**
 * Document retrieval over business knowledge (policies, SOPs, the playbook).
 *
 *   query variants (original + model rewrites + keywords + HyDE passage)
 *     → hybrid search per variant  (pgvector cosine + Postgres full text, RRF in SQL)
 *     → RRF across variants        (RAG-Fusion)
 *     → parent/neighbour expansion (attach the chunk before/after a hit in the
 *                                   same section, so a passage is never cut off)
 *     → MMR                        (drop near-duplicates, keep coverage)
 *     → listwise LLM rerank        (optional; strict parser, safe fallback)
 *
 * Falls back to keyword search when embeddings are unavailable. Every
 * passage carries its source id, title, section and chunk position.
 */
import { supabase } from '../../../core/database/supabase.js';
import aiSemanticSearchService from '../search/semantic.service.js';
import { rrf, mmr, llmRerank } from './fusion.js';

const PER_VARIANT = 10;

const keyOf = (r) => `${r.business_knowledge_id}:${String(r.content || '').slice(0, 80)}`;
const sectionOf = (content) => (String(content || '').match(/Section: ([^|\n]+)/) || [])[1]?.trim() || null;
const stripHeader = (content) => String(content || '').replace(/^Document:[^\n]*\n(?:Context:[^\n]*\n)?\n?/, '').trim();

async function searchVariant(orgId, variant, limit, search) {
    try {
        return { results: await search._vectorSearch(orgId, variant, limit), mode: 'hybrid' };
    } catch (error) {
        return { results: await search._keywordFallback(orgId, variant, limit), mode: 'keyword_fallback', error: error.message };
    }
}

/** Neighbouring chunks of the hits (same document, adjacent index), keyed by document. */
async function loadNeighbours(orgId, docIds, db) {
    if (!docIds.length) return new Map();
    const { data, error } = await db.from('business_knowledge_chunks')
        .select('business_knowledge_id, chunk_index, content')
        .eq('organization_id', orgId)
        .in('business_knowledge_id', docIds)
        .order('chunk_index', { ascending: true })
        .limit(400);
    if (error) return new Map();
    const byDoc = new Map();
    for (const row of data || []) {
        if (!byDoc.has(row.business_knowledge_id)) byDoc.set(row.business_knowledge_id, []);
        byDoc.get(row.business_knowledge_id).push(row);
    }
    return byDoc;
}

export async function retrieveDocuments(organizationId, { query, variants = [], hyde = null, llm = null, limit = 6, rerank = true, relevantOnly = false, keepAtLeast = 0, db = supabase, search = aiSemanticSearchService } = {}) {
    const all = [...new Set([query, ...variants].map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 4);
    const lists = [];
    let mode = 'hybrid';
    const runs = await Promise.all([
        ...all.map((v) => searchVariant(organizationId, v, PER_VARIANT, search)),
        ...(hyde ? [searchVariant(organizationId, hyde, PER_VARIANT, search)] : [])
    ]);
    runs.forEach((r) => { lists.push(r.results || []); if (r.mode !== 'hybrid') mode = r.mode; });

    // The original question counts double; rewrites and HyDE add recall.
    const fused = rrf(lists, keyOf, { weights: lists.map((_, i) => (i === 0 ? 2 : 1)) });
    if (!fused.length) return { passages: [], mode, variants: all, reranked: false };

    // Neighbour expansion inside the same section.
    const top = fused.slice(0, limit * 2);
    const neighbours = await loadNeighbours(organizationId, [...new Set(top.map((r) => r.business_knowledge_id))], db);
    const expanded = top.map((r) => {
        const chunks = neighbours.get(r.business_knowledge_id) || [];
        const at = chunks.findIndex((c) => c.content === r.content);
        const section = sectionOf(r.content);
        const near = (i) => (chunks[i] && sectionOf(chunks[i].content) === section ? stripHeader(chunks[i].content) : null);
        const before = at > 0 ? near(at - 1) : null;
        const after = at >= 0 ? near(at + 1) : null;
        return {
            id: r.business_knowledge_id,
            title: r.title,
            category: r.category,
            section,
            chunkIndex: at >= 0 ? at : null,
            text: stripHeader(r.content),
            context: [before && `…${before.slice(-280)}`, after && `${after.slice(0, 280)}…`].filter(Boolean),
            score: Math.round(r.rrf * 10000) / 10000,
            matchedBy: r.hits
        };
    });

    let ranked = mmr(expanded, { limit: limit * 2, textOf: (x) => x.text });
    let reranked = false;
    if (rerank && llm && ranked.length > 2) {
        const out = await llmRerank(query, ranked, llm, { textOf: (x) => `${x.title}${x.section ? ` > ${x.section}` : ''}: ${x.text}`, relevantOnly });
        // The reranker may judge nothing relevant; a document question still keeps its best fused passages.
        ranked = out.reranked && out.items.length < keepAtLeast ? [...out.items, ...ranked.filter((x) => !out.items.includes(x))].slice(0, keepAtLeast) : out.items;
        reranked = out.reranked;
    }
    return { passages: ranked.slice(0, limit), mode, variants: all, hyde: Boolean(hyde), reranked };
}

/**
 * get_knowledge_base with the advanced pipeline, in the legacy
 * semantic.service.search() output contract ({ data: { results, grounded }, meta }).
 * Plan (rewrites + HyDE) → hybrid per variant → RRF → neighbours → MMR → rerank.
 * Falls back to the plain hybrid search if anything fails.
 */
export async function searchKnowledgeAdvanced(organizationId, query, { llm = null, limit = 5, search = aiSemanticSearchService, db = supabase } = {}) {
    const q = String(query || '').trim();
    try {
        const { planQuery } = await import('./queryPlanner.js');
        const plan = await planQuery(q, { llm });
        const out = await retrieveDocuments(organizationId, { query: q, variants: [...plan.rewrites, plan.keywords.join(' ')], hyde: plan.hyde, llm, limit, relevantOnly: true, keepAtLeast: 2, search, db });
        if (!out.passages.length) return search.search(organizationId, q);
        const results = out.passages.map((p) => ({
            id: p.id,
            title: p.title,
            category: p.category,
            section: p.section,
            content: [p.text, ...p.context].join('\n'),
            score: p.score,
            source: { type: 'business_knowledge', id: p.id, title: p.title, section: p.section || null }
        }));
        return {
            data: { results, total: results.length, query: q, retrieval: `advanced_${out.mode}`, grounded: true, hasKnowledgeBase: true },
            meta: { source: 'business_knowledge_chunks', organization_id: organizationId, retrieval: `advanced_${out.mode}`, result_count: results.length, planner: plan.planner, variants: out.variants.length, hyde: out.hyde, reranked: out.reranked }
        };
    } catch (error) {
        console.warn('[AI Knowledge Search] advanced retrieval failed; plain hybrid used:', error.message);
        return search.search(organizationId, q);
    }
}
