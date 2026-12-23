/**
 * Knowledge-graph store on Postgres (kg_nodes / kg_edges / kg_sync_state, see
 * database/migrations/20261224_knowledge_graph.sql). Takes a supabase-js client.
 * Same interface as neo4jStore.js.
 */
const PAGE = 1000;
const WRITE_BATCH = 500;
const NODE_COLS = 'node_key, type, label, props';
const EDGE_COLS = 'src_key, type, dst_key, props';
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

export function createPostgresStore(db) {
    const must = (r, what) => { if (r.error) throw new Error(`${what}: ${r.error.message}`); return r.data; };
    return {
        kind: 'postgres',
        async ensureSchema() {},

        async state(org) {
            const { data } = await db.from('kg_sync_state').select('*').eq('organization_id', org).maybeSingle();
            return data || null;
        },

        async saveState(org, row) {
            await db.from('kg_sync_state').upsert({ organization_id: org, ...row }, { onConflict: 'organization_id' });
        },

        async hashes(org) {
            const nodes = new Map();
            const edges = new Map();
            for (let from = 0; ; from += PAGE) {
                const data = must(await db.from('kg_nodes').select('node_key, props_hash').eq('organization_id', org).order('node_key').range(from, from + PAGE - 1), 'kg_nodes');
                for (const r of data || []) nodes.set(r.node_key, r.props_hash);
                if (!data || data.length < PAGE) break;
            }
            for (let from = 0; ; from += PAGE) {
                const data = must(await db.from('kg_edges').select('src_key, type, dst_key, props_hash').eq('organization_id', org)
                    .order('src_key').order('type').order('dst_key').range(from, from + PAGE - 1), 'kg_edges');
                for (const r of data || []) edges.set(`${r.src_key}|${r.type}|${r.dst_key}`, r.props_hash);
                if (!data || data.length < PAGE) break;
            }
            return { nodes, edges };
        },

        async apply(org, diff) {
            const now = new Date().toISOString();
            const stamp = (rows) => rows.map((r) => ({ ...r, organization_id: org, updated_at: now }));
            for (const batch of chunks(stamp(diff.nodeRows), WRITE_BATCH)) must(await db.from('kg_nodes').upsert(batch, { onConflict: 'organization_id,node_key' }), 'kg_nodes upsert');
            for (const batch of chunks(stamp(diff.edgeRows), WRITE_BATCH)) must(await db.from('kg_edges').upsert(batch, { onConflict: 'organization_id,src_key,type,dst_key' }), 'kg_edges upsert');
            for (const e of diff.deleteEdges) must(await db.from('kg_edges').delete().eq('organization_id', org).eq('src_key', e.src_key).eq('type', e.type).eq('dst_key', e.dst_key), 'kg_edges delete');
            for (const batch of chunks(diff.deleteNodes, 200)) must(await db.from('kg_nodes').delete().eq('organization_id', org).in('node_key', batch), 'kg_nodes delete');
        },

        async getNodes(org, keys) {
            const uniq = [...new Set(keys)].filter(Boolean);
            const out = new Map();
            for (const batch of chunks(uniq, 300)) {
                for (const n of must(await db.from('kg_nodes').select(NODE_COLS).eq('organization_id', org).in('node_key', batch), 'kg_nodes') || []) out.set(n.node_key, n);
            }
            return out;
        },

        async edgesOf(org, keys, { types = null, limit = 4000 } = {}) {
            const uniq = [...new Set(keys)].filter(Boolean);
            const seen = new Map();
            for (const batch of chunks(uniq, 150)) {
                for (const col of ['src_key', 'dst_key']) {
                    let q = db.from('kg_edges').select(EDGE_COLS).eq('organization_id', org).in(col, batch).limit(limit);
                    if (types) q = q.in('type', types);
                    for (const e of must(await q, 'kg_edges') || []) seen.set(`${e.src_key}|${e.type}|${e.dst_key}`, e);
                }
            }
            return [...seen.values()];
        },

        async search(org, { tokens, types, limit = 200 }) {
            if (!tokens.length) return [];
            return must(await db.from('kg_nodes').select(NODE_COLS).eq('organization_id', org).in('type', types)
                .textSearch('search_tsv', tokens.slice(0, 12).join(' | '), { config: 'simple' }).limit(limit), 'kg_nodes search') || [];
        },

        async findByLabel(org, type, label) {
            return must(await db.from('kg_nodes').select(NODE_COLS).eq('organization_id', org).eq('type', type).ilike('label', label).limit(1), 'kg_nodes') || [];
        },

        async neighborhood(org, keys, { depth = 1, edgeTypes = null, limit = 400 } = {}) {
            return must(await db.rpc('kg_neighborhood', { p_org: org, p_start: keys, p_depth: depth, p_edge_types: edgeTypes, p_limit: limit }), 'kg_neighborhood') || [];
        },

        shortestPath: null,   // kgQuery runs a bidirectional BFS over edgesOf

        async listLabels(org, types, perType = 25) {
            const data = must(await db.from('kg_nodes').select('type, label').eq('organization_id', org).in('type', types).limit(2000), 'kg_nodes') || [];
            const out = {};
            for (const r of data.sort((x, y) => x.label.localeCompare(y.label))) if ((out[r.type] ||= []).length < perType) out[r.type].push(r.label);
            return out;
        },

        async countsByType(org) {
            const data = must(await db.from('kg_nodes').select('type').eq('organization_id', org).limit(100000), 'kg_nodes') || [];
            return data.reduce((m, r) => ((m[r.type] = (m[r.type] || 0) + 1), m), {});
        }
    };
}
