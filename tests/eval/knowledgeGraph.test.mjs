/**
 * Stored knowledge graph: builder, diff sync, queries. Offline: a small
 * in-memory fake of the Supabase query builder stands in for Postgres.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { buildLedgerGraph, filingTypeOf, KG_NODE, KG_EDGE } = await import('../../src/modules/ai/graph/ledgerGraph.js');
const { diffGraph, hashOf, syncKnowledgeGraph, autoSyncAllowed, __test } = await import('../../src/modules/ai/graph/kgSync.service.js');
const { scoreLabel, monthKeysIn, findPath, pathSentence, describeEntity, exploreKnowledgeGraph } = await import('../../src/modules/ai/graph/kgQuery.service.js');
const { runWithAsOf } = await import('../../src/core/clock/orgClock.js');
const { createPostgresStore } = await import('../../src/modules/ai/graph/stores/postgresStore.js');

const ORG = '00000000-0000-0000-0000-000000000001';

function ledger() {
    return {
        organization: { id: ORG, name: 'Demo Wholesale' },
        config: { business_name: 'Demo Wholesale', currency: 'INR', state: 'Karnataka', city: 'Bengaluru', is_gst_registered: true },
        customers: [
            { id: 'c1', name: 'Asha Traders', state: 'Karnataka', city: 'Bengaluru', country: 'India' },
            { id: 'c2', name: 'Mumbai Gifts', state: 'Maharashtra', city: 'Mumbai', country: 'India' },
            { id: 'c3', name: 'Pune Decor', state: 'Maharashtra', city: 'Pune', country: 'India' }
        ],
        products: [
            { id: 'p1', name: 'Heart T-light Holder', price: 250, category: 'Candles', vendor: 'Bharat Packaging' },
            { id: 'p2', name: 'Paper Lantern', price: 120, category: 'Decor' }
        ],
        invoices: [
            { id: 'i1', invoiceNumber: 'INV-1001', date: '2026-11-03', dueDate: '2026-12-03', subtotal: 1000, taxAmount: 180, total: 1180, amount_paid: 1180, status: 'paid', customer_id: 'c1', gst_type: 'intra', place_of_supply: 'Karnataka' },
            { id: 'i2', invoiceNumber: 'INV-1002', date: '2026-11-10', dueDate: '2026-12-10', subtotal: 2000, taxAmount: 360, total: 2360, amount_paid: 0, status: 'sent', customer_id: 'c2', gst_type: 'inter', place_of_supply: 'Maharashtra' },
            { id: 'i3', invoiceNumber: 'INV-1003', date: '2026-12-01', dueDate: '2026-12-31', subtotal: 500, taxAmount: 90, total: 590, amount_paid: 0, status: 'sent', customer_id: 'c3', gst_type: 'inter', place_of_supply: 'Maharashtra' }
        ],
        items: [
            { id: 'l1', invoiceId: 'i1', productId: 'p1', description: 'Heart T-light Holder', quantity: 4, price: 250, taxable_value: 1000 },
            { id: 'l2', invoiceId: 'i2', productId: 'p1', description: 'Heart T-light Holder', quantity: 4, price: 250, taxable_value: 1000 },
            { id: 'l3', invoiceId: 'i2', productId: 'p2', description: 'Paper Lantern', quantity: 8, price: 125, taxable_value: 1000 },
            { id: 'l4', invoiceId: 'i3', productId: null, description: 'Gift  Wrap', quantity: 10, price: 50, taxable_value: 500 }
        ],
        payments: [{ id: 'pay1', invoiceId: 'i1', amount: 1180, date: '2026-11-28', payment_mode: 'UPI', days_late: 0 }],
        expenses: [
            { id: 'e1', description: 'Stock purchase', amount: 5000, date: '2026-11-05', category: 'Inventory', vendor_name: 'Bharat Packaging', gst_amount: 900, is_itc_eligible: true },
            { id: 'e2', description: 'Office rent', amount: 65000, date: '2026-11-01', category: 'Rent', vendor_name: 'Lakshmi Estates' }
        ],
        compliance: [
            { id: 't1', type: 'gst', description: 'File GSTR-3B for Nov 2026 (pay ₹73,310)', due_date: '2026-12-20', status: 'pending', priority: 'high' },
            { id: 't2', type: 'tds', description: 'Deposit TDS for November 2026', due_date: '2026-12-07', status: 'completed', updated_at: '2026-12-06' }
        ],
        recurring: [{ id: 'r1', customer_id: 'c1', frequency: 'monthly', next_due_date: '2027-01-01', is_active: true, auto_send: false }]
    };
}

// ---- Minimal fake of the supabase-js query builder ----------------------------------------
function fakeDb(seed = {}) {
    const tables = { kg_nodes: [], kg_edges: [], kg_sync_state: [], ...seed };
    const pk = { kg_nodes: ['organization_id', 'node_key'], kg_edges: ['organization_id', 'src_key', 'type', 'dst_key'], kg_sync_state: ['organization_id'] };
    const calls = { upserted: {}, deleted: {} };
    class Q {
        constructor(t) { this.t = t; this.filters = []; this.op = 'select'; this.lim = Infinity; this.from0 = 0; }
        select() { return this; }
        eq(c, v) { this.filters.push((r) => r[c] === v); return this; }
        in(c, vs) { const s = new Set(vs); this.filters.push((r) => s.has(r[c])); return this; }
        ilike(c, v) { this.filters.push((r) => String(r[c]).toLowerCase() === String(v).toLowerCase()); return this; }
        textSearch(c, q) { const toks = q.split('|').map((x) => x.trim().toLowerCase()); this.filters.push((r) => toks.some((t) => String(r.label).toLowerCase().includes(t))); return this; }
        order() { return this; }
        limit(n) { this.lim = n; return this; }
        range(a, b) { this.from0 = a; this.lim = b - a + 1; return this; }
        maybeSingle() { this.single = true; return this; }
        delete() { this.op = 'delete'; return this; }
        rows() { return (tables[this.t] || []).filter((r) => this.filters.every((f) => f(r))); }
        then(res, rej) {
            try {
                if (this.op === 'delete') {
                    const kill = new Set(this.rows());
                    tables[this.t] = tables[this.t].filter((r) => !kill.has(r));
                    calls.deleted[this.t] = (calls.deleted[this.t] || 0) + kill.size;
                    if (this.t === 'kg_nodes') {   // ON DELETE CASCADE
                        const gone = new Set([...kill].map((r) => r.node_key));
                        tables.kg_edges = tables.kg_edges.filter((e) => !gone.has(e.src_key) && !gone.has(e.dst_key));
                    }
                    return Promise.resolve({ data: null, error: null }).then(res, rej);
                }
                const out = this.rows().slice(this.from0, this.from0 + this.lim);
                return Promise.resolve({ data: this.single ? out[0] || null : out, error: null }).then(res, rej);
            } catch (e) { return Promise.reject(e).then(res, rej); }
        }
    }
    return {
        tables, calls,
        from(t) {
            const q = new Q(t);
            q.upsert = (rows) => {
                const list = Array.isArray(rows) ? rows : [rows];
                tables[t] = tables[t] || [];
                for (const row of list) {
                    const i = tables[t].findIndex((r) => pk[t].every((k) => r[k] === row[k]));
                    if (i >= 0) tables[t][i] = { ...tables[t][i], ...row }; else tables[t].push({ ...row });
                }
                calls.upserted[t] = (calls.upserted[t] || 0) + list.length;
                return Promise.resolve({ data: null, error: null });
            };
            return q;
        },
        async rpc(name, args) {
            assert.equal(name, 'kg_neighborhood');
            const seen = new Map(args.p_start.map((k) => [k, 0]));
            let frontier = [...args.p_start];
            for (let d = 1; d <= args.p_depth; d++) {
                const next = [];
                for (const e of tables.kg_edges.filter((x) => x.organization_id === args.p_org)) {
                    for (const [a, b] of [[e.src_key, e.dst_key], [e.dst_key, e.src_key]]) if (frontier.includes(a) && !seen.has(b)) { seen.set(b, d); next.push(b); }
                }
                frontier = next;
            }
            return { data: [...seen].map(([node_key, depth]) => ({ node_key, depth })), error: null };
        }
    };
}

test('ledger graph: ontology covers the whole ledger with stable keys', () => {
    const g = buildLedgerGraph(ledger());
    const s = g.stats();
    assert.equal(s.nodes.customer, 3);
    assert.equal(s.nodes.invoice, 3);
    assert.equal(s.nodes.vendor, 2, 'vendors from expenses and product suppliers merge by name');
    assert.equal(s.nodes.filing_type, 2);
    assert.deepEqual(Object.keys(s.nodes).sort(), ['business', 'city', 'customer', 'expense', 'expense_category', 'filing', 'filing_type', 'invoice', 'month', 'payment', 'product', 'product_category', 'recurring', 'state', 'vendor'].sort());
    assert.ok(g.nodes.has('month:2026-11') && g.nodes.has('month:2026-12'));
    assert.ok(g.nodes.has('product:desc:gift wrap'), 'unlinked lines get a description key');
    assert.ok(g.edges.has('city:pune|maharashtra|IN_STATE|state:maharashtra'));
    assert.ok(g.edges.has('product:p1|SUPPLIED_BY|vendor:bharat packaging'));
    assert.ok(g.edges.has('expense:e1|PAID_TO|vendor:bharat packaging'));

    const bought = g.edges.get('customer:c2|BOUGHT|product:p2');
    assert.deepEqual([bought.props.invoices, bought.props.quantity, bought.props.amount], [1, 8, 1000]);
    const inv = g.nodes.get('invoice:i2').props;
    assert.equal(inv.balanceDue, 2360);
    assert.equal(inv.overdue, undefined, 'date-dependent status is never stored');

    const again = buildLedgerGraph(ledger());
    assert.deepEqual([...again.nodes.keys()], [...g.nodes.keys()], 'same ledger → same keys');
});

test('ledger graph: filing types are parsed from the task text', () => {
    assert.equal(filingTypeOf({ type: 'gst', description: 'File GSTR-3B for Nov 2026' }), 'GSTR-3B');
    assert.equal(filingTypeOf({ type: 'gst', description: 'gstr1 return for Oct' }), 'GSTR-1');
    assert.equal(filingTypeOf({ type: 'tds', description: 'Deposit TDS for November' }), 'TDS deposit');
    assert.equal(filingTypeOf({ type: 'tds', description: 'File 26Q for Q3' }), '26Q');
    assert.equal(filingTypeOf({ type: 'income_tax', description: 'Pay advance tax instalment' }), 'Advance tax');
});

test('diff sync: first run writes everything, a re-run writes nothing, a change writes only what changed', async () => {
    const db = fakeDb();
    const first = await syncKnowledgeGraph(ORG, { store: createPostgresStore(db), ledger: ledger() });
    assert.equal(first.change.nodesUpserted, first.nodeCount);
    assert.equal(first.change.edgesUpserted, first.edgeCount);
    assert.equal(db.tables.kg_nodes.length, first.nodeCount);
    assert.equal(db.tables.kg_sync_state[0].status, 'ok');

    const second = await syncKnowledgeGraph(ORG, { store: createPostgresStore(db), ledger: ledger() });
    assert.deepEqual(second.change, { nodesUpserted: 0, edgesUpserted: 0, nodesDeleted: 0, edgesDeleted: 0 });

    // A new payment on INV-1002 and the rent expense deleted.
    const next = ledger();
    next.invoices[1].amount_paid = 1000;
    next.payments.push({ id: 'pay2', invoiceId: 'i2', amount: 1000, date: '2026-12-15', payment_mode: 'NEFT' });
    next.expenses = next.expenses.filter((e) => e.id !== 'e2');
    const third = await syncKnowledgeGraph(ORG, { store: createPostgresStore(db), ledger: next });
    // payment node + invoice node changed; Dec month exists already. Rent expense, its vendor and its category go.
    assert.equal(third.change.nodesUpserted, 2);
    assert.equal(third.change.nodesDeleted, 3);
    assert.equal(third.change.edgesUpserted, 3, 'SETTLES, PAID, RECEIVED_IN for the new payment');
    assert.ok(!db.tables.kg_nodes.some((n) => n.node_key === 'vendor:lakshmi estates'));
    assert.ok(!db.tables.kg_edges.some((e) => e.src_key === 'expense:e2'), 'cascade removed its edges');
    assert.equal(db.tables.kg_nodes.length, third.nodeCount);
    assert.equal(db.tables.kg_edges.length, third.edgeCount);
});

test('diff: hashes ignore key order and missing fields', () => {
    assert.equal(hashOf({ a: 1, b: { c: 2, d: 3 } }), hashOf({ b: { d: 3, c: 2 }, a: 1 }));
    const g = buildLedgerGraph(ledger());
    const stored = new Map([...g.nodes.values()].map((n) => [n.key, hashOf({ t: n.type, l: n.label, p: n.props })]));
    const storedE = new Map([...g.edges.values()].map((e) => [`${e.src}|${e.type}|${e.dst}`, hashOf(e.props)]));
    stored.set('customer:ghost', 'x');
    const d = diffGraph(g, stored, storedE);
    assert.deepEqual([d.nodeRows.length, d.edgeRows.length, d.deleteNodes], [0, 0, ['customer:ghost']]);
});

test('entity linking helpers: full names beat partial matches; months parse in several forms', () => {
    assert.ok(scoreLabel('what did we spend with Bharat Packaging?', 'Bharat Packaging') >= 1);
    assert.ok(scoreLabel('how much went to Bharat?', 'Bharat Packaging') < 1);
    assert.equal(scoreLabel('rent this year', 'Lakshmi Estates'), 0);
    assert.deepEqual(monthKeysIn('compare Nov 2026 with 2026-10 and 9/2026').sort(), ['month:2026-09', 'month:2026-10', 'month:2026-11']);
    assert.deepEqual(monthKeysIn('what happened in November 2026?'), ['month:2026-11']);
});

test('path: shortest connection through shared products, never through hub nodes', async () => {
    const db = fakeDb();
    await syncKnowledgeGraph(ORG, { store: createPostgresStore(db), ledger: ledger() });
    const p = await findPath(ORG, 'customer:c1', 'customer:c2', { store: createPostgresStore(db), edgesFn: null });
    assert.equal(p.found, true);
    assert.deepEqual(p.path, ['customer:c1', 'product:p1', 'customer:c2']);
    const labels = new Map(db.tables.kg_nodes.map((n) => [n.node_key, n.label]));
    assert.equal(pathSentence(p.path, p.edges, labels), 'Asha Traders —BOUGHT→ Heart T-light Holder ←BOUGHT— Mumbai Gifts');

    // c2 and c3 share only a state (a hub) → the path goes through their invoices' shared state? No: hubs are not walked.
    const viaHub = await findPath(ORG, 'customer:c1', 'customer:c3', { store: createPostgresStore(db), edgesFn: null });
    assert.equal(viaHub.found, false, 'Asha and Pune Decor share no product, vendor or invoice');

    const vendorToCustomer = await findPath(ORG, 'vendor:bharat packaging', 'customer:c2', { store: createPostgresStore(db), edgesFn: null });
    assert.deepEqual(vendorToCustomer.path, ['vendor:bharat packaging', 'product:p1', 'customer:c2']);
});

test('describe: facts are computed from neighbours; overdue uses the org clock at read time', async () => {
    const db = fakeDb();
    await syncKnowledgeGraph(ORG, { store: createPostgresStore(db), ledger: ledger() });
    const v = await describeEntity(ORG, 'vendor:bharat packaging', { store: createPostgresStore(db) });
    assert.equal(v.data.spent, 5000);
    assert.equal(v.data.productsSupplied, 1);
    assert.match(v.facts[0], /1 expense\(s\) totalling ₹5,000 \(GST ₹900\)/);

    const st = await describeEntity(ORG, 'state:maharashtra', { store: createPostgresStore(db) });
    assert.equal(st.data.customers, 2);
    assert.equal(st.data.invoicesSupplied, 2);

    const m = await describeEntity(ORG, 'month:2026-11', { store: createPostgresStore(db) });
    assert.deepEqual([m.data.invoiced, m.data.collected, m.data.spent], [3540, 1180, 70000]);

    const before = await runWithAsOf('2026-12-05', () => describeEntity(ORG, 'customer:c2', { store: createPostgresStore(db) }));
    const after = await runWithAsOf('2026-12-20', () => describeEntity(ORG, 'customer:c2', { store: createPostgresStore(db) }));
    assert.equal(before.data.overdueInvoices, 0);
    assert.equal(after.data.overdueInvoices, 1);
    assert.match(after.facts[1], /₹2,360 overdue \(oldest 10 days\)/);

    const ft = await runWithAsOf('2026-12-24', () => describeEntity(ORG, 'filing_type:gstr-3b', { store: createPostgresStore(db) }));
    assert.equal(ft.data.overdue, 1);
});

test('explore: links names, describes them and connects two entities; unbuilt graph says so', async () => {
    const empty = await exploreKnowledgeGraph(ORG, { entity: 'Asha', store: createPostgresStore(fakeDb()) });
    assert.equal(empty.available, false);

    const db = fakeDb();
    await syncKnowledgeGraph(ORG, { store: createPostgresStore(db), ledger: ledger() });
    const r = await exploreKnowledgeGraph(ORG, { entity: 'How much did we spend with Bharat Packaging?', store: createPostgresStore(db) });
    assert.equal(r.entities[0].key, 'vendor:bharat packaging');
    const link = await exploreKnowledgeGraph(ORG, { entity: 'Bharat Packaging', relatedTo: 'Mumbai Gifts', store: createPostgresStore(db) });
    assert.equal(link.path.hops, 2);
    assert.match(link.path.sentence, /Bharat Packaging \(vendor\) ←SUPPLIED_BY— Heart T-light Holder \(product\) ←BOUGHT— Mumbai Gifts \(customer\)/);
});

test('auto sync: write routes only, and the KG_SYNC_ORGS allowlist', () => {
    const re = __test.WRITE_PATH;
    for (const ok of ['/api/invoices', '/api/payments/123', '/api/expenses?x=1', '/api/ai/actions/execute', '/api/ai/skills/collections_sweep/send']) assert.ok(re.test(ok), ok);
    for (const no of ['/api/ai/chat', '/api/invoicesx', '/api/ai/brain', '/api/reports']) assert.ok(!re.test(no), no);
    assert.equal(autoSyncAllowed('a', {}), false, 'off unless enabled: the store may be an external service');
    assert.equal(autoSyncAllowed('a', { KG_SYNC_ORGS: 'all' }), true);
    assert.equal(autoSyncAllowed('a', { KG_SYNC_ORGS: 'b,a' }), true);
    assert.equal(autoSyncAllowed('c', { KG_SYNC_ORGS: 'b,a' }), false);
});

test('month_end_close declines named months it cannot summarise (router sends them to the graph)', async () => {
    const { namedOtherMonth } = await import('../../src/modules/ai/skills/monthEndClose.skill.js');
    const now = new Date('2026-12-24T12:00:00Z');
    assert.equal(namedOtherMonth('What happened in November 2026?', now), '2026-11');
    assert.equal(namedOtherMonth('close the books for Dec 2026', now), null, 'current month is fine');
    assert.equal(namedOtherMonth('month end close', now), null);
    assert.equal(namedOtherMonth('compare 2026-10 spend', now), '2026-10');
    assert.equal(namedOtherMonth('we may need a summary', now), null, '"may" as a verb is not May');
    assert.equal(namedOtherMonth('summary for May 2026', now), '2026-05');
});
