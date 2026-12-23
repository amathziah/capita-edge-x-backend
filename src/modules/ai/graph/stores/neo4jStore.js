/**
 * Knowledge-graph store on Neo4j (AuraDB).
 *
 * Model: every node is (:KGNode:<Type> {org, key, type, label, props, hash, updatedAt});
 * relationships carry their ledger type (BOUGHT, PAID_TO, ...) with {props, hash}.
 * `props` is a JSON string (Neo4j properties cannot be nested maps). One database
 * holds every organization; every query is scoped by `org`.
 *
 * Node and relationship types come from a fixed whitelist (ledgerGraph.js), so
 * they can be written into Cypher safely; all values travel as parameters.
 */
import neo4j from 'neo4j-driver';
import { KG_NODE, KG_EDGE, KG_HUB_TYPES } from '../ledgerGraph.js';

const NODE_LABEL = Object.fromEntries(Object.values(KG_NODE).map((t) => [t, t.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('')]));
const EDGE_TYPES = new Set(Object.values(KG_EDGE));
const assertEdge = (t) => { if (!EDGE_TYPES.has(t)) throw new Error(`unknown edge type ${t}`); return t; };
const assertNode = (t) => { if (!NODE_LABEL[t]) throw new Error(`unknown node type ${t}`); return NODE_LABEL[t]; };
const parse = (s) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };
const groupBy = (rows, f) => rows.reduce((m, r) => m.set(f(r), [...(m.get(f(r)) || []), r]), new Map());
const BATCH = 1000;
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

let sharedDriver = null;
function driverFromEnv(env = process.env) {
    if (!sharedDriver) {
        if (!env.NEO4J_URI || !env.NEO4J_USERNAME || !env.NEO4J_PASSWORD) throw new Error('NEO4J_URI / NEO4J_USERNAME / NEO4J_PASSWORD are not set');
        sharedDriver = neo4j.driver(env.NEO4J_URI, neo4j.auth.basic(env.NEO4J_USERNAME, env.NEO4J_PASSWORD), { disableLosslessIntegers: true });
    }
    return sharedDriver;
}

export function createNeo4jStore({ driver = null, database = process.env.NEO4J_DATABASE || undefined } = {}) {
    const run = async (cypher, params = {}, mode = 'READ') => {
        const d = driver || driverFromEnv();
        const res = await d.executeQuery(cypher, params, { database, routing: mode === 'WRITE' ? neo4j.routing.WRITE : neo4j.routing.READ });
        return res.records.map((r) => r.toObject());
    };
    let schemaReady = null;
    const ensureSchema = () => (schemaReady ||= (async () => {
        await run('CREATE CONSTRAINT kg_node_org_key IF NOT EXISTS FOR (n:KGNode) REQUIRE (n.org, n.key) IS UNIQUE', {}, 'WRITE');
        await run('CREATE INDEX kg_node_org_type IF NOT EXISTS FOR (n:KGNode) ON (n.org, n.type)', {}, 'WRITE');
        await run('CREATE FULLTEXT INDEX kg_node_label IF NOT EXISTS FOR (n:KGNode) ON EACH [n.label]', {}, 'WRITE');
        await run('CREATE CONSTRAINT kg_sync_org IF NOT EXISTS FOR (s:KGSyncState) REQUIRE s.org IS UNIQUE', {}, 'WRITE');
    })().catch((e) => { schemaReady = null; throw e; }));
    const nodeRow = (r) => ({ node_key: r.key, type: r.type, label: r.label, props: parse(r.props) });

    return {
        kind: 'neo4j',
        ensureSchema,

        async state(org) {
            const rows = await run('MATCH (s:KGSyncState {org: $org}) RETURN properties(s) AS s', { org });
            if (!rows.length) return null;
            const s = rows[0].s;
            return { ...s, last_change: parse(s.last_change) };
        },

        async saveState(org, row) {
            await ensureSchema();
            const props = { ...row, organization_id: org, last_change: JSON.stringify(row.last_change || {}) };
            delete props.organization_id;
            await run('MERGE (s:KGSyncState {org: $org}) SET s += $props', { org, props: Object.fromEntries(Object.entries(props).filter(([, v]) => v !== undefined)) }, 'WRITE');
        },

        async hashes(org) {
            const [n, e] = await Promise.all([
                run('MATCH (n:KGNode {org: $org}) RETURN n.key AS key, n.hash AS hash', { org }),
                run('MATCH (a:KGNode {org: $org})-[e]->(b:KGNode {org: $org}) RETURN a.key AS src, type(e) AS type, b.key AS dst, e.hash AS hash', { org })
            ]);
            return { nodes: new Map(n.map((r) => [r.key, r.hash])), edges: new Map(e.map((r) => [`${r.src}|${r.type}|${r.dst}`, r.hash])) };
        },

        async apply(org, diff) {
            await ensureSchema();
            const now = new Date().toISOString();
            for (const [type, rows] of groupBy(diff.nodeRows, (r) => r.type)) {
                const label = assertNode(type);
                for (const batch of chunks(rows, BATCH)) {
                    await run(`UNWIND $rows AS r
                        MERGE (n:KGNode {org: $org, key: r.key})
                        SET n:${label}, n.type = r.type, n.label = r.label, n.props = r.props, n.hash = r.hash, n.updatedAt = $now`,
                    { org, now, rows: batch.map((r) => ({ key: r.node_key, type: r.type, label: r.label, props: JSON.stringify(r.props), hash: r.props_hash })) }, 'WRITE');
                }
            }
            for (const [type, rows] of groupBy(diff.edgeRows, (r) => r.type)) {
                const rel = assertEdge(type);
                for (const batch of chunks(rows, BATCH)) {
                    await run(`UNWIND $rows AS r
                        MATCH (a:KGNode {org: $org, key: r.src}) MATCH (b:KGNode {org: $org, key: r.dst})
                        MERGE (a)-[e:${rel}]->(b)
                        SET e.props = r.props, e.hash = r.hash, e.updatedAt = $now`,
                    { org, now, rows: batch.map((r) => ({ src: r.src_key, dst: r.dst_key, props: JSON.stringify(r.props), hash: r.props_hash })) }, 'WRITE');
                }
            }
            for (const [type, rows] of groupBy(diff.deleteEdges, (r) => r.type)) {
                const rel = assertEdge(type);
                for (const batch of chunks(rows, BATCH)) {
                    await run(`UNWIND $rows AS r
                        MATCH (a:KGNode {org: $org, key: r.src})-[e:${rel}]->(b:KGNode {org: $org, key: r.dst}) DELETE e`,
                    { org, rows: batch.map((r) => ({ src: r.src_key, dst: r.dst_key })) }, 'WRITE');
                }
            }
            for (const batch of chunks(diff.deleteNodes, BATCH)) {
                await run('MATCH (n:KGNode {org: $org}) WHERE n.key IN $keys DETACH DELETE n', { org, keys: batch }, 'WRITE');
            }
        },

        async getNodes(org, keys) {
            const uniq = [...new Set(keys)].filter(Boolean);
            if (!uniq.length) return new Map();
            const rows = await run('MATCH (n:KGNode {org: $org}) WHERE n.key IN $keys RETURN n.key AS key, n.type AS type, n.label AS label, n.props AS props', { org, keys: uniq });
            return new Map(rows.map((r) => [r.key, nodeRow(r)]));
        },

        async edgesOf(org, keys, { types = null, limit = 4000 } = {}) {
            const uniq = [...new Set(keys)].filter(Boolean);
            if (!uniq.length) return [];
            const typeFilter = types ? `AND type(e) IN $types` : '';
            const rows = await run(`MATCH (a:KGNode {org: $org})-[e]-(b:KGNode {org: $org})
                WHERE a.key IN $keys ${typeFilter}
                RETURN DISTINCT startNode(e).key AS src, type(e) AS type, endNode(e).key AS dst, e.props AS props
                LIMIT $limit`, { org, keys: uniq, types, limit: neo4j.int(limit) });
            return rows.map((r) => ({ src_key: r.src, type: r.type, dst_key: r.dst, props: parse(r.props) }));
        },

        async search(org, { tokens, types, limit = 200 }) {
            if (!tokens.length) return [];
            // Tokens are already [a-z0-9] words (see kgQuery.tokens), so they are Lucene-safe.
            const q = tokens.map((t) => `${t}~1`).join(' OR ');
            const rows = await run(`CALL db.index.fulltext.queryNodes('kg_node_label', $q) YIELD node, score
                WHERE node.org = $org AND node.type IN $types
                RETURN node.key AS key, node.type AS type, node.label AS label, node.props AS props
                LIMIT $limit`, { org, q, types, limit: neo4j.int(limit) });
            return rows.map(nodeRow);
        },

        async findByLabel(org, type, label) {
            const rows = await run(`MATCH (n:KGNode {org: $org, type: $type}) WHERE toLower(n.label) = toLower($label)
                RETURN n.key AS key, n.type AS type, n.label AS label, n.props AS props LIMIT 1`, { org, type, label });
            return rows.map(nodeRow);
        },

        async neighborhood(org, keys, { depth = 1, edgeTypes = null, limit = 400 } = {}) {
            const d = Math.min(Math.max(Number(depth) || 1, 1), 3);
            const rels = edgeTypes?.length ? `:${edgeTypes.map(assertEdge).join('|')}` : '';
            return run(`MATCH (s:KGNode {org: $org}) WHERE s.key IN $keys
                MATCH p = (s)-[${rels}*0..${d}]-(n:KGNode {org: $org})
                RETURN n.key AS node_key, min(length(p)) AS depth
                ORDER BY depth, node_key LIMIT $limit`, { org, keys, limit: neo4j.int(limit) });
        },

        /** Native shortest path; hubs (months, states, categories) are not walked through. */
        async shortestPath(org, fromKey, toKey, { maxDepth = 4 } = {}) {
            const d = Math.min(Math.max(Number(maxDepth) || 4, 1), 6);
            const rows = await run(`MATCH (a:KGNode {org: $org, key: $from}), (b:KGNode {org: $org, key: $to})
                MATCH p = shortestPath((a)-[*..${d}]-(b))
                WHERE all(x IN nodes(p)[1..-1] WHERE NOT x.type IN $hubs)
                RETURN [x IN nodes(p) | x.key] AS path,
                       [r IN relationships(p) | {src_key: startNode(r).key, type: type(r), dst_key: endNode(r).key}] AS edges`,
            { org, from: fromKey, to: toKey, hubs: KG_HUB_TYPES });
            if (!rows.length) return { found: false, path: [], edges: [] };
            return { found: true, path: rows[0].path, edges: rows[0].edges };
        },

        async listLabels(org, types, perType = 25) {
            const rows = await run(`MATCH (n:KGNode {org: $org}) WHERE n.type IN $types
                WITH n.type AS type, n.label AS label ORDER BY label
                RETURN type, collect(label)[0..$per] AS labels`, { org, types, per: neo4j.int(perType) });
            return Object.fromEntries(rows.map((r) => [r.type, r.labels]));
        },

        async countsByType(org) {
            const rows = await run('MATCH (n:KGNode {org: $org}) RETURN n.type AS type, count(*) AS c', { org });
            return Object.fromEntries(rows.map((r) => [r.type, r.c]));
        }
    };
}
