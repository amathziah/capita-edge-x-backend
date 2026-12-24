/**
 * Ledger knowledge graph: builder, in-memory store, queries and cache. Offline.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { buildLedgerGraph, filingTypeOf } = await import('../../src/modules/ai/graph/ledgerGraph.js');
const { createMemoryStore, getLedgerGraph, invalidateLedgerGraph, ledgerGraphMiddleware, __test } = await import('../../src/modules/ai/graph/store.js');
const { scoreLabel, monthKeysIn, findPath, pathSentence, describeEntity, exploreKnowledgeGraph } = await import('../../src/modules/ai/graph/kgQuery.service.js');
const { runWithAsOf } = await import('../../src/core/clock/orgClock.js');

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

function memory(data = ledger()) {
    const g = buildLedgerGraph(data);
    return { g, store: createMemoryStore({ graphFor: async () => g }) };
}

/** Just enough of supabase-js for loadLedger: from().select().eq().range() / maybeSingle(). */
function ledgerDb(data, counter) {
    const table = { organizations: [data.organization], organization_configs: [data.config], customers: data.customers, invoices: data.invoices,
        invoice_items: data.items, products: data.products, payments: data.payments, expenses: data.expenses, compliance_tasks: data.compliance, recurring_invoices: data.recurring };
    return {
        from(t) {
            if (t === 'customers') counter.loads++;
            const q = { select: () => q, eq: () => q, range: (a, b) => Promise.resolve({ data: (table[t] || []).slice(a, b + 1), error: null }), maybeSingle: () => Promise.resolve({ data: (table[t] || [])[0] || null }) };
            return q;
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

test('entity linking helpers: full names beat partial matches; months parse in several forms', () => {
    assert.ok(scoreLabel('what did we spend with Bharat Packaging?', 'Bharat Packaging') >= 1);
    assert.ok(scoreLabel('how much went to Bharat?', 'Bharat Packaging') < 1);
    assert.equal(scoreLabel('rent this year', 'Lakshmi Estates'), 0);
    assert.deepEqual(monthKeysIn('compare Nov 2026 with 2026-10 and 9/2026').sort(), ['month:2026-09', 'month:2026-10', 'month:2026-11']);
    assert.deepEqual(monthKeysIn('what happened in November 2026?'), ['month:2026-11']);
});

test('path: shortest connection through shared products, never through hub nodes', async () => {
    const { store, g } = memory();
    const p = await findPath(ORG, 'customer:c1', 'customer:c2', { store });
    assert.equal(p.found, true);
    assert.deepEqual(p.path, ['customer:c1', 'product:p1', 'customer:c2']);
    const labels = new Map([...g.nodes.values()].map((n) => [n.key, n.label]));
    assert.equal(pathSentence(p.path, p.edges, labels), 'Asha Traders —BOUGHT→ Heart T-light Holder ←BOUGHT— Mumbai Gifts');

    // Asha and Pune Decor share only hubs (months, states), which are not walked.
    // Mumbai Gifts and Pune Decor share a state, but meeting at a hub does not count as a connection.
    const sameState = await findPath(ORG, 'customer:c2', 'customer:c3', { store });
    assert.ok(!sameState.path.includes('state:maharashtra'));
    const viaHub = await findPath(ORG, 'customer:c1', 'customer:c3', { store });
    assert.equal(viaHub.found, false, 'Asha and Pune Decor share no product, vendor or invoice');

    const vendorToCustomer = await findPath(ORG, 'vendor:bharat packaging', 'customer:c2', { store });
    assert.deepEqual(vendorToCustomer.path, ['vendor:bharat packaging', 'product:p1', 'customer:c2']);
});

test('describe: facts are computed from neighbours; overdue uses the org clock at read time', async () => {
    const { store } = memory();
    const v = await describeEntity(ORG, 'vendor:bharat packaging', { store });
    assert.equal(v.data.spent, 5000);
    assert.equal(v.data.productsSupplied, 1);
    assert.match(v.facts[0], /1 expense\(s\) totalling ₹5,000 \(GST ₹900\)/);

    const st = await describeEntity(ORG, 'state:maharashtra', { store });
    assert.equal(st.data.customers, 2);
    assert.equal(st.data.invoicesSupplied, 2);

    const m = await describeEntity(ORG, 'month:2026-11', { store });
    assert.deepEqual([m.data.invoiced, m.data.collected, m.data.spent], [3540, 1180, 70000]);

    const before = await runWithAsOf('2026-12-05', () => describeEntity(ORG, 'customer:c2', { store }));
    const after = await runWithAsOf('2026-12-20', () => describeEntity(ORG, 'customer:c2', { store }));
    assert.equal(before.data.overdueInvoices, 0);
    assert.equal(after.data.overdueInvoices, 1);
    assert.match(after.facts[1], /₹2,360 overdue \(oldest 10 days\)/);

    const ft = await runWithAsOf('2026-12-24', () => describeEntity(ORG, 'filing_type:gstr-3b', { store }));
    assert.equal(ft.data.overdue, 1);
});

test('explore: links names, describes them and connects two entities; an empty ledger says so', async () => {
    const empty = await exploreKnowledgeGraph(ORG, { entity: 'Asha', store: createMemoryStore({ graphFor: async () => buildLedgerGraph({}) }) });
    assert.equal(empty.available, false);

    const { store } = memory();
    const r = await exploreKnowledgeGraph(ORG, { entity: 'How much did we spend with Bharat Packaging?', store });
    assert.equal(r.entities[0].key, 'vendor:bharat packaging');
    const link = await exploreKnowledgeGraph(ORG, { entity: 'Bharat Packaging', relatedTo: 'Mumbai Gifts', store });
    assert.equal(link.path.hops, 2);
    assert.match(link.path.sentence, /Bharat Packaging \(vendor\) ←SUPPLIED_BY— Heart T-light Holder \(product\) ←BOUGHT— Mumbai Gifts \(customer\)/);
});

test('cache: one ledger load per org within the TTL; a successful write drops it', async () => {
    const counter = { loads: 0 };
    const db = ledgerDb(ledger(), counter);
    const org = 'cache-test-org';
    const a = await getLedgerGraph(org, { db });
    const b = await getLedgerGraph(org, { db });
    assert.equal(a, b);
    assert.equal(counter.loads, 1);
    assert.equal(a.nodes.get('vendor:bharat packaging').label, 'Bharat Packaging');

    // The middleware invalidates after a 2xx write, not after reads or failed writes.
    const fire = (method, url, status) => {
        const handlers = {};
        const res = { statusCode: status, on: (ev, fn) => { handlers[ev] = fn; } };
        ledgerGraphMiddleware({ method, originalUrl: url, user: { organizationId: org } }, res, () => {});
        handlers.finish?.();
    };
    fire('GET', '/api/invoices', 200);
    fire('POST', '/api/payments', 500);
    assert.ok(__test.cache.has(org));
    fire('POST', '/api/payments', 201);
    assert.ok(!__test.cache.has(org));
    await getLedgerGraph(org, { db });
    assert.equal(counter.loads, 2);
    invalidateLedgerGraph(org);
});

test('cache: write routes only', () => {
    const re = __test.WRITE_PATH;
    for (const ok of ['/api/invoices', '/api/payments/123', '/api/expenses?x=1', '/api/ai/actions/execute', '/api/ai/skills/collections_sweep/send']) assert.ok(re.test(ok), ok);
    for (const no of ['/api/ai/chat', '/api/invoicesx', '/api/ai/brain', '/api/reports']) assert.ok(!re.test(no), no);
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
