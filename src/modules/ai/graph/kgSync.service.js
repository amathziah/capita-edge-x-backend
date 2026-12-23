/**
 * Stored knowledge graph: sync from the ledger into kg_nodes / kg_edges.
 *
 *   load ledger (paged) → buildLedgerGraph (pure) → diff against stored hashes
 *   → upsert new/changed rows, delete removed rows → kg_sync_state
 *
 * Only real changes are written: a rebuild after one new payment writes that
 * payment node, its edges and the touched invoice / month rows, not the whole
 * graph. Syncs are debounced per org and never overlap (single flight).
 *
 * Mock connectors (the demo customer inbox) are NOT stored: the stored graph
 * holds ledger facts only.
 */
import crypto from 'crypto';
import { supabase } from '../../../core/database/supabase.js';
import { buildLedgerGraph, KG_BUILDER_VERSION } from './ledgerGraph.js';
import { getGraphStore } from './store.js';

const PAGE = 1000;
const DEBOUNCE_MS = 3000;

const stable = (value) => {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
    return JSON.stringify(value);
};
export const hashOf = (value) => crypto.createHash('sha1').update(stable(value)).digest('hex').slice(0, 20);
export const edgeKey = (e) => `${e.src}|${e.type}|${e.dst}`;

async function pagedSelect(db, table, columns, orgId, { orgColumn = 'organization_id' } = {}) {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await db.from(table).select(columns).eq(orgColumn, orgId).range(from, from + PAGE - 1);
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

/** Plan the writes: what to upsert and delete, given the built graph and stored hashes. */
export function diffGraph(graph, storedNodes, storedEdges) {
    const nodeRows = [];
    const edgeRows = [];
    for (const n of graph.nodes.values()) {
        const h = hashOf({ t: n.type, l: n.label, p: n.props });
        if (storedNodes.get(n.key) !== h) nodeRows.push({ node_key: n.key, type: n.type, label: n.label, props: n.props, props_hash: h });
    }
    for (const e of graph.edges.values()) {
        const h = hashOf(e.props);
        if (storedEdges.get(edgeKey(e)) !== h) edgeRows.push({ src_key: e.src, type: e.type, dst_key: e.dst, props: e.props, props_hash: h });
    }
    const deleteNodes = [...storedNodes.keys()].filter((k) => !graph.nodes.has(k));
    const deleteEdges = [...storedEdges.keys()].filter((k) => !graph.edges.has(k)).map((k) => {
        const [src, type, ...rest] = k.split('|');
        return { src_key: src, type, dst_key: rest.join('|') };
    });
    return { nodeRows, edgeRows, deleteNodes, deleteEdges };
}

/**
 * Sync one organization's graph. Returns stats; throws only on a database error
 * (the state row records it).
 */
export async function syncKnowledgeGraph(orgId, { db = supabase, store = null, ledger = null } = {}) {
    const started = Date.now();
    store = store || await getGraphStore();
    try {
        const data = ledger || await loadLedger(orgId, db);
        const graph = buildLedgerGraph(data);
        const stored = await store.hashes(orgId);
        const diff = diffGraph(graph, stored.nodes, stored.edges);
        await store.apply(orgId, diff);
        const stats = graph.stats();
        const change = { nodesUpserted: diff.nodeRows.length, edgesUpserted: diff.edgeRows.length, nodesDeleted: diff.deleteNodes.length, edgesDeleted: diff.deleteEdges.length };
        const ms = Date.now() - started;
        await store.saveState(orgId, {
            builder_version: KG_BUILDER_VERSION, status: 'ok', node_count: stats.nodeCount, edge_count: stats.edgeCount,
            last_change: change, duration_ms: ms, error: null, synced_at: new Date().toISOString()
        });
        return { ok: true, store: store.kind, ...stats, change, ms };
    } catch (error) {
        await store.saveState(orgId, {
            builder_version: KG_BUILDER_VERSION, status: 'error', error: String(error.message || error).slice(0, 500),
            duration_ms: Date.now() - started, synced_at: new Date().toISOString()
        }).catch(() => {});
        throw error;
    }
}

// ---- Debounced background sync -------------------------------------------------

const timers = new Map();
const running = new Map();
const again = new Set();

/**
 * Which organizations may have their ledger copied into the graph store.
 * KG_SYNC_ORGS: unset / 'off' = none (default: the store may be an external
 * service such as Neo4j Aura), 'all' = every org, or a comma-separated list of
 * organization ids. Applies to background and manual syncs.
 */
export function autoSyncAllowed(orgId, env = process.env) {
    const mode = String(env.KG_SYNC_ORGS ?? 'off').trim();
    if (!orgId || mode === 'off' || mode === 'false' || mode === '') return false;
    if (mode === 'all') return true;
    return mode.split(',').map((s) => s.trim()).includes(orgId);
}

async function runSync(orgId) {
    if (running.has(orgId)) { again.add(orgId); return running.get(orgId); }
    const p = syncKnowledgeGraph(orgId)
        .catch((e) => console.warn('[KG] sync failed:', e.message))
        .finally(() => {
            running.delete(orgId);
            if (again.delete(orgId)) scheduleGraphSync(orgId, { delayMs: 0 });
        });
    running.set(orgId, p);
    return p;
}

export function scheduleGraphSync(orgId, { delayMs = DEBOUNCE_MS } = {}) {
    if (!autoSyncAllowed(orgId)) return false;
    clearTimeout(timers.get(orgId));
    timers.set(orgId, setTimeout(() => { timers.delete(orgId); runSync(orgId); }, delayMs).unref?.() ?? null);
    return true;
}

const WRITE_PATH = /^\/api\/(invoices|payments|customers|expenses|products|compliance|recurring|ai\/actions\/execute|ai\/skills\/[^/]+\/send|ai\/collections\/send)(\/|\?|$)/;

/** Express middleware: after a successful ledger write, schedule a graph sync for the org. */
export function graphSyncMiddleware(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || !WRITE_PATH.test(req.originalUrl || req.url)) return next();
    res.on('finish', () => {
        const orgId = req.user?.organizationId;
        if (res.statusCode >= 200 && res.statusCode < 300 && orgId) scheduleGraphSync(orgId);
    });
    next();
}

export const __test = { WRITE_PATH };
