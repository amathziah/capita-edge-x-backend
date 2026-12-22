/**
 * Weekly report: numbers in code, narrative digit-free. Offline, pure.
 * Dates are built relative to the current week so the test never goes stale.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { computeWeeklyReport, writeNarrative, fallbackNarrative, weekStartOf } = await import('../../src/modules/ai/reports/weeklyReport.service.js');

const DAY = 86400000;
const now = new Date();
const thisWeek = weekStartOf(now);
const lastWeek = new Date(thisWeek.getTime() - 7 * DAY);
const prevWeek = new Date(thisWeek.getTime() - 14 * DAY);
// Local (IST) calendar day `d` days after a week start, as YYYY-MM-DD.
const day = (start, d) => new Date(start.getTime() + d * DAY + 330 * 60000).toISOString().slice(0, 10);
const at = (start, d) => new Date(start.getTime() + d * DAY + 6 * 3600000).toISOString();

const customers = [{ id: 'c1', name: 'Alpha' }, { id: 'c2', name: 'Beta' }];
const invoices = [
    // Last week: 1,00,000 to Alpha, due 2 days later, unpaid → overdue and newly overdue.
    { id: 'i1', invoiceNumber: 'W-1', customer_id: 'c1', total: 100000, net_receivable: 100000, amount_paid: 0, status: 'sent', createdAt: at(lastWeek, 1), dueDate: day(lastWeek, 3) },
    // The week before: 50,000 to Beta, paid last week.
    { id: 'i2', invoiceNumber: 'W-2', customer_id: 'c2', total: 50000, net_receivable: 50000, amount_paid: 50000, status: 'paid', createdAt: at(prevWeek, 1), dueDate: day(prevWeek, 10) },
    // A draft last week never counts as billed.
    { id: 'i3', invoiceNumber: 'W-3', customer_id: 'c1', total: 99999, net_receivable: 99999, amount_paid: 0, status: 'draft', createdAt: at(lastWeek, 2), dueDate: day(lastWeek, 20) }
];
const payments = [{ id: 'p1', invoiceId: 'i2', amount: 50000, date: day(lastWeek, 2), status: 'completed' }];
const expenses = [{ id: 'e1', amount: 20000, date: day(lastWeek, 3), category: 'Rent' }];
const logs = [{ action_type: 'email_sent', strategy_used: 'growth_winback', created_at: at(lastWeek, 4) }];

test('weekly report: last full week vs the week before, all numbers from code', () => {
    const r = computeWeeklyReport({ invoices, payments, expenses, customers, logs }, { now, offset: 1, currency: 'INR' });
    assert.equal(r.week.start, day(lastWeek, 0));
    assert.equal(r.week.end, day(lastWeek, 6));
    assert.equal(r.week.partial, false);
    assert.deepEqual(r.metrics.invoiced, { value: 100000, previous: 50000, changePct: 100, count: 1 }, 'draft excluded');
    assert.deepEqual(r.metrics.collected, { value: 50000, previous: 0, changePct: null, count: 1 });
    assert.equal(r.metrics.expenses.value, 20000);
    assert.equal(r.metrics.netCash.value, 30000);
    assert.equal(r.metrics.collectionRatePct, 50);
    assert.equal(r.metrics.overdue.value, 100000);
    assert.equal(r.metrics.overdue.newlyOverdueCount, 1);
    assert.equal(r.ageing.d0_30, 100000);
    assert.deepEqual(r.topPayers, [{ name: 'Beta', amount: 50000 }]);
    assert.equal(r.largestInvoices[0].invoiceNumber, 'W-1');
    assert.deepEqual(r.expenseCategories, [{ category: 'Rent', amount: 20000 }]);
    assert.equal(r.activity.growthOutreach, 1);
    assert.equal(r.trend.length, 8);
    assert.deepEqual(r.trend.at(-1), { weekStart: day(lastWeek, 0), invoiced: 100000, collected: 50000, expenses: 20000 });
    assert.ok(r.highlights.some((h) => h.text === 'Collected ₹50,000 from 1 payment(s).'));
    assert.ok(r.highlights.some((h) => /Invoiced ₹1,00,000 across 1 invoice\(s\) \(\+100% vs last week\)\./.test(h.text)));
});

test('weekly report: this week so far is compared with the same days last week', () => {
    const r = computeWeeklyReport({ invoices, payments, expenses, customers, logs }, { now, offset: 0 });
    assert.equal(r.week.partial, true);
    assert.equal(r.metrics.invoiced.value, 0);
});

test('weekly narrative: digits or "we" from the model fall back to the template', async () => {
    const r = computeWeeklyReport({ invoices, payments, expenses, customers, logs }, { now, offset: 1 });
    const bad = await writeNarrative(r, async () => JSON.stringify({ summary: 'You collected 50,000.', recommendations: ['Chase W-1.'] }));
    assert.equal(bad.source, 'template');
    const ours = await writeNarrative(r, async () => JSON.stringify({ summary: 'Our week was fine. Cash came in.', recommendations: ['Chase late invoices.'] }));
    assert.equal(ours.source, 'template');
    const good = await writeNarrative(r, async () => JSON.stringify({ summary: 'Cash came in but less than you billed. Overdue invoices are holding you back.', recommendations: ['Chase the late invoice this week.', 'Bill new work early.'] }));
    assert.equal(good.source, 'model');
    assert.equal(good.recommendations.length, 2);
    assert.match(fallbackNarrative(r).summary, /came in slower than you billed/);
});
