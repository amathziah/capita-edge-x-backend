/**
 * The ledger knowledge graph, in memory.
 *
 *   load ledger from Supabase (paged, read-only) → buildLedgerGraph (pure)
 *   → cache per organization (60 s) → query through a small store interface
 *
 * Nothing is persisted: the graph is derived from the ledger on demand, which
 * at small-business scale takes well under a second, so it can never drift
 * from the books. Any successful ledger write drops the org's cached graph
 * (ledgerGraphMiddleware), so the next question sees the change.
 */
import { supabase } from '../../../core/database/supabase.js';
import { buildLedgerGraph, KG_BUILDER_VERSION } from './ledgerGraph.js';

const PAGE = 1000;
const TTL_MS = 10 * 60_000;   // writes through this server invalidate sooner (ledgerGraphMiddleware)
const MAX_ORGS = 200;

async function pagedSelect(db, table, columns, orgId) {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await db.from(table).select(columns).eq('organization_id', orgId).range(from, from + PAGE - 1);
        if (error) throw new Error(`${table}: ${error.message}`);
        rows.push(...(data || []));
        if (!data || data.length < PAGE) break;
    }
    return rows;
}

/** Everything the builder needs, scoped to one organization. */
export async function loadLedger(orgId, db = supabase) {
    const [org, config, customers, invoices, items, products, payments, expenses, compliance, recurring] = await Promise.all([
        db.from('organizations').select('id, name').eq('id', orgId).maybeSingle().then((r) => r.data || null),
        db.from('organization_configs').select('business_name, gstin, currency, is_gst_registered, business_type, state, city').eq('organization_id', orgId).maybeSingle().then((r) => r.data || null),
        pagedSelect(db, 'customers', 'id, name, gstin, state, city, country, createdAt', orgId),
        pagedSelect(db, 'invoices', 'id, invoiceNumber, date, dueDate, subtotal, taxAmount, total, net_receivable, amount_paid, status, customer_id, gst_type, place_of_supply', orgId),
        pagedSelect(db, 'invoice_items', 'id, invoiceId, productId, description, quantity, price, taxable_value, hsn_code', orgId),
        pagedSelect(db, 'products', 'id, name, sku, price, unit, category, vendor, hsn_code, sac_code, tax_rate, item_type', orgId),
        pagedSelect(db, 'payments', 'id, invoiceId, amount, date, method, payment_mode, status, reference_number, customer_id, days_late', orgId),
        pagedSelect(db, 'expenses', 'id, description, amount, date, category, vendor_name, gst_amount, is_itc_eligible, payment_mode, reference_number', orgId),
        pagedSelect(db, 'compliance_tasks', 'id, type, description, due_date, status, priority, updated_at', orgId),
        pagedSelect(db, 'recurring_invoices', 'id, customer_id, frequency, next_due_date, is_active, auto_send', orgId)
    ]);
    return { organization: org, config, customers, invoices, items, products, payments, expenses, compliance, recurring };
}

/**
 * Query interface over one built LedgerGraph (or a loader of them, per org).
 * Shapes match what kgQuery expects: nodes { node_key, type, label, props },
 * edges { src_key, type, dst_key, props }.
 */
export function createMemoryStore({ graphFor }) {
    const nodeOut = (n) => ({ node_key: n.key, type: n.type, label: n.label, props: n.props });
    const edgeOut = (e) => ({ src_key: e.src, type: e.type, dst_key: e.dst, props: e.props });
    const indexOf = (g) => {
        if (!g._adj) {
            g._adj = new Map();
            for (const e of g.edges.values()) {
                for (const k of [e.src, e.dst]) {
                    if (!g._adj.has(k)) g._adj.set(k, []);
                    g._adj.get(k).push(e);
                }
            }
        }
        return g._adj;
    };

    return {
        kind: 'memory',

        async state(org) {
            const g = await graphFor(org);
            return { builder_version: KG_BUILDER_VERSION, node_count: g.nodes.size, edge_count: g.edges.size, built_at: g.builtAt || null };
        },

        async getNodes(org, keys) {
            const g = await graphFor(org);
            const out = new Map();
            for (const k of new Set(keys)) { const n = g.nodes.get(k); if (n) out.set(k, nodeOut(n)); }
            return out;
        },

        async edgesOf(org, keys, { types = null, limit = 4000 } = {}) {
            const g = await graphFor(org);
            const adj = indexOf(g);
            const seen = new Set();
            const out = [];
            for (const k of new Set(keys)) {
                for (const e of adj.get(k) || []) {
                    if (types && !types.includes(e.type)) continue;
                    const id = `${e.src}|${e.type}|${e.dst}`;
                    if (seen.has(id)) continue;
                    seen.add(id);
                    out.push(edgeOut(e));
                    if (out.length >= limit) return out;
                }
            }
            return out;
        },

        /** Candidates whose label shares a token (or a 4+ letter prefix) with the question; kgQuery scores them. */
        async search(org, { tokens, types, limit = 200 }) {
            const g = await graphFor(org);
            const want = new Set(tokens);
            const out = [];
            for (const n of g.nodes.values()) {
                if (!types.includes(n.type)) continue;
                const words = n.label.toLowerCase().split(/[^a-z0-9\u0900-\u097f]+/).filter(Boolean);
                if (words.some((w) => want.has(w) || tokens.some((t) => t.length >= 4 && (w.startsWith(t) || t.startsWith(w)) && w.length >= 4))) {
                    out.push(nodeOut(n));
                    if (out.length >= limit) break;
                }
            }
            return out;
        },

        async findByLabel(org, type, label) {
            const g = await graphFor(org);
            const l = String(label).toLowerCase();
            for (const n of g.nodes.values()) if (n.type === type && n.label.toLowerCase() === l) return [nodeOut(n)];
            return [];
        },

        async neighborhood(org, keys, { depth = 1, edgeTypes = null, limit = 400 } = {}) {
            const g = await graphFor(org);
            const adj = indexOf(g);
            const d = Math.min(Math.max(Number(depth) || 1, 1), 3);
            const seen = new Map(keys.filter((k) => g.nodes.has(k)).map((k) => [k, 0]));
            let frontier = [...seen.keys()];
            for (let level = 1; level <= d && seen.size < limit; level++) {
                const next = [];
                for (const k of frontier) {
                    for (const e of adj.get(k) || []) {
                        if (edgeTypes && !edgeTypes.includes(e.type)) continue;
                        const other = e.src === k ? e.dst : e.src;
                        if (!seen.has(other)) { seen.set(other, level); next.push(other); }
                    }
                }
                frontier = next;
            }
            return [...seen].slice(0, limit).map(([node_key, dep]) => ({ node_key, depth: dep }));
        },

        shortestPath: null,   // kgQuery runs a bidirectional BFS over edgesOf

        async listLabels(org, types, perType = 25) {
            const g = await graphFor(org);
            const out = {};
            for (const n of [...g.nodes.values()].sort((a, b) => a.label.localeCompare(b.label))) {
                if (types.includes(n.type) && (out[n.type] ||= []).length < perType) out[n.type].push(n.label);
            }
            return out;
        },

        async countsByType(org) {
            return (await graphFor(org)).stats().nodes;
        }
    };
}

// ---- Per-org cache ----------------------------------------------------------------

const cache = new Map();   // orgId → { at, promise }

export async function getLedgerGraph(orgId, { db = supabase } = {}) {
    const hit = cache.get(orgId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
    const promise = loadLedger(orgId, db).then((data) => {
        const g = buildLedgerGraph(data);
        g.builtAt = new Date().toISOString();
        return g;
    });
    cache.set(orgId, { at: Date.now(), promise });
    promise.catch(() => cache.delete(orgId));
    if (cache.size > MAX_ORGS) cache.delete(cache.keys().next().value);
    return promise;
}

export function invalidateLedgerGraph(orgId) {
    cache.delete(orgId);
}

let defaultStore = null;
export async function getGraphStore() {
    return (defaultStore ||= createMemoryStore({ graphFor: (org) => getLedgerGraph(org) }));
}

const WRITE_PATH = /^\/api\/(invoices|payments|customers|expenses|products|compliance|recurring|ai\/actions\/execute|ai\/skills\/[^/]+\/send|ai\/collections\/send)(\/|\?|$)/;

/** Express middleware: after a successful ledger write, drop the org's cached graph. */
export function ledgerGraphMiddleware(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || !WRITE_PATH.test(req.originalUrl || req.url)) return next();
    res.on('finish', () => {
        const orgId = req.user?.organizationId;
        if (res.statusCode >= 200 && res.statusCode < 300 && orgId) invalidateLedgerGraph(orgId);
    });
    next();
}

export const __test = { WRITE_PATH, cache };
