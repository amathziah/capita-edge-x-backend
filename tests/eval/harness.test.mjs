/**
 * Offline tests for the eval harness itself (no model calls, no network).
 *   npm run test:eval
 *
 * 1. Scoring: number extraction handles Indian and shorthand formats.
 * 2. Fake Supabase: the query features the AI read paths rely on.
 * 3. Fixture truth: the real read models and tools, run on the fixture,
 *    produce the hand-computed TRUTH values. If this passes, a fact failure in
 *    the eval is the model's fault, not the test data's.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractNumbers, textHasNumber, checkGrounding } from './lib/scoring.mjs';
import { supabase, loadTables, getWriteLog } from './lib/fakeSupabase.mjs';
import { buildFixture, TRUTH, ORG_ID } from './fixture.mjs';

const { default: readModel } = await import('../../src/modules/ai/workspace/readModel.service.js');
const { default: toolRegistry } = await import('../../src/modules/ai/workspace/toolRegistry.service.js');
const { default: analytics } = await import('../../src/modules/analytics/analytics.service.js');

loadTables(buildFixture());

test('extractNumbers understands rupee, Indian grouping and shorthand', () => {
    const values = (t) => extractNumbers(t).map((n) => n.value);
    assert.deepEqual(values('Overdue is ₹1,85,000 today'), [185000]);
    assert.deepEqual(values('about 185,000 rupees'), [185000]);
    assert.deepEqual(values('₹1.85 lakh'), [185000]);
    assert.deepEqual(values('₹2.45L outstanding'), [245000]);
    assert.deepEqual(values('roughly 185k'), [185000]);
    assert.deepEqual(values('Rs. 45000'), [45000]);
    assert.deepEqual(values('a 2% late fee'), [2]);
    assert.equal(extractNumbers('a 2% late fee')[0].percent, true);
    assert.deepEqual(values('net movement of -₹7,000'), [-7000]);
});

test('extractNumbers ignores ids, dates, years and list markers', () => {
    assert.deepEqual(extractNumbers('INV-1001 was due on 2026-09-14 (14 Sep 2026), file GSTR-3B in Q4 2026').map((n) => n.value), []);
    assert.deepEqual(extractNumbers('1. Call Acme\n2. Email Bluefin').map((n) => n.value), []);
    assert.deepEqual(extractNumbers('You spent INR 55,000 in November 2026 and Oct 2026.').map((n) => n.value), [55000]);
    assert.deepEqual(extractNumbers('due Nov 14, 2026 or 3 March').map((n) => n.value), []);
});

test('textHasNumber matches across formats, sign-insensitive', () => {
    assert.ok(textHasNumber('You owe ₹1.2 lakh', 120000));
    assert.ok(textHasNumber('a deficit of ₹7,000', -7000));
    assert.ok(!textHasNumber('₹1.9 lakh', 185000));
});

test('checkGrounding separates supported and unsupported claims', () => {
    const evidence = { summary: { overdueAmount: 185000, rate: 0.25 }, items: [{ amount: 45000 }] };
    const g = checkGrounding('₹1,85,000 overdue, 25% of billing, ₹45,000 from Bluefin and ₹99,999 from nowhere. Act within 7 days.', evidence);
    assert.equal(g.claims, 4);
    assert.equal(g.supported, 3);
    assert.deepEqual(g.unsupported, ['₹99,999']);
});

test('fake supabase: filters, order, range, count, inner join, single', async () => {
    const { data: inv } = await supabase.from('invoices').select('invoiceNumber, total')
        .eq('organization_id', ORG_ID).gte('total', 50000).order('total', { ascending: false }).range(0, 1);
    assert.deepEqual(inv.map((i) => i.invoiceNumber), ['INV-1001', 'INV-0995']);
    assert.deepEqual(Object.keys(inv[0]).sort(), ['invoiceNumber', 'total']);

    const { count } = await supabase.from('customers').select('*', { count: 'exact', head: true }).eq('organization_id', ORG_ID);
    assert.equal(count, 6);

    const { data: joined } = await supabase.from('payments')
        .select('id, amount, invoices!inner(id, customer_id, invoiceNumber)')
        .eq('organization_id', ORG_ID).eq('invoices.customer_id', '0e7a1000-0000-4000-8000-0000000000c6');
    assert.deepEqual(joined.map((p) => p.amount).sort(), [40000, 50000]);

    const { data: sharmas } = await supabase.from('customers').select('id, name').eq('organization_id', ORG_ID).ilike('name', '%sharma%');
    assert.equal(sharmas.length, 2);

    const { data: none, error } = await supabase.from('customers').select('*').eq('id', 'nope').maybeSingle();
    assert.equal(none, null);
    assert.equal(error, null);
});

test('fake supabase records writes', async () => {
    const before = getWriteLog().length;
    await supabase.from('ai_tool_traces').insert({ stage: 'test' });
    const log = getWriteLog();
    assert.equal(log.length, before + 1);
    assert.equal(log.at(-1).table, 'ai_tool_traces');
});

test('fixture truth: invoices and overdue receivables', async () => {
    const overdue = (await readModel.getOverdueReceivables(ORG_ID)).data;
    assert.equal(overdue.summary.overdueAmount, TRUTH.overdueTotal);
    assert.equal(overdue.summary.overdueCount, TRUTH.overdueCount);
    assert.deepEqual(overdue.ageing, { ...TRUTH.ageing, totalOverdue: TRUTH.overdueTotal });
    const byNumber = Object.fromEntries(overdue.overdueInvoices.map((i) => [i.invoiceNumber, i.balanceDue]));
    assert.deepEqual(byNumber, TRUTH.overdueByInvoice);
    assert.equal(overdue.overdueInvoices[0].invoiceNumber, 'INV-1001');
    assert.equal(overdue.overdueInvoices[0].daysOverdue, 75);

    const ws = (await readModel.getInvoiceWorkspace(ORG_ID)).data;
    assert.equal(ws.summary.totalOutstanding, TRUTH.outstandingTotal);
    assert.equal(ws.summary.draftCount, 1);
    assert.equal(ws.topDebtors[0].name, TRUTH.biggestDebtor.name);
    assert.equal(ws.topDebtors[0].balanceDue, TRUTH.biggestDebtor.amount);

    const stats = await analytics.getDashboardStats(ORG_ID);
    assert.equal(stats.total_revenue, TRUTH.paidInvoiceTotal);
});

test('fixture truth: payments, expenses and cash flow', async () => {
    const pay = (await readModel.getPaymentWorkspace(ORG_ID)).data;
    assert.equal(pay.summary.collectedThisMonth, TRUTH.collectedThisMonth);
    assert.equal(pay.monthlyCollected.at(-2).amount, TRUTH.collectedLastMonth);

    const exp = (await readModel.getExpenseWorkspace(ORG_ID)).data;
    assert.equal(exp.summary.spendThisMonth, TRUTH.spendThisMonth);
    assert.equal(exp.monthlySpend.at(-2).amount, TRUTH.spendLastMonth);
    assert.deepEqual(exp.topCategoriesThisMonth[0], { category: 'Rent', amount: 35000 });
    assert.deepEqual(exp.topCategoriesAllTime.slice(0, 2), [
        { category: TRUTH.topCategoryAllTime.name, amount: TRUTH.topCategoryAllTime.amount },
        { category: TRUTH.secondCategoryAllTime.name, amount: TRUTH.secondCategoryAllTime.amount }
    ]);
});

test('fixture truth: customers, ambiguity and payment history', async () => {
    const insights = await analytics.getCustomerInsights(ORG_ID);
    assert.equal(insights[0].name, TRUTH.topCustomerByRevenue.name);
    assert.equal(insights[0].total_revenue, TRUTH.topCustomerByRevenue.amount);

    const ambiguous = await toolRegistry.resolveCustomer(ORG_ID, 'Sharma');
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(ambiguous.candidates.length, 2);

    const missing = await toolRegistry.resolveCustomer(ORG_ID, 'Zenith Corp');
    assert.equal(missing.status, 'not_found');

    const history = await toolRegistry.executeTool('get_customer_payment_history', { organizationId: ORG_ID }, { customerId: 'Nimbus Labs' });
    const amounts = JSON.stringify(history.data);
    TRUTH.nimbusPayments.forEach((a) => assert.ok(amounts.includes(String(a)), `history includes ${a}`));

    const acme = (await toolRegistry.executeTool('get_customer_payment_history', { organizationId: ORG_ID }, { customerId: 'Acme Retail' })).data;
    assert.deepEqual(acme.openInvoices.map((i) => [i.invoiceNumber, i.status, i.balanceDue, i.daysOverdue]), [['INV-1001', 'overdue', 120000, 75]]);
    assert.equal(acme.outstandingBalance, 120000);
});

test('fixture truth: compliance', async () => {
    const c = (await readModel.getComplianceWorkspace(ORG_ID)).data;
    assert.equal(c.summary.overdueCount, 1);
    assert.equal(c.summary.dueThisWeekCount, 1);
    assert.equal(c.dueThisWeekTasks[0].title, 'File GSTR-3B');
});

test('mutating tools only return approval previews', async () => {
    const before = getWriteLog().filter((w) => w.table === 'customers').length;
    const res = await toolRegistry.executeTool('create_customer', { organizationId: ORG_ID }, { name: 'Rao Consulting', email: 'rao@example.com' });
    assert.equal(res.data.status, 'approval_required');
    assert.equal(getWriteLog().filter((w) => w.table === 'customers').length, before);
});
