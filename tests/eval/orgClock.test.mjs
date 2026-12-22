import test from 'node:test';
import assert from 'node:assert/strict';
import { runWithAsOf, clockNow, currentAsOf, parseAsOfTags, asOfToDate } from '../../src/core/clock/orgClock.js';
import { getDaysOverdue, resolveInvoiceStatus } from '../../src/modules/invoices/invoiceStatus.service.js';
import { computeWeeklyReport } from '../../src/modules/ai/reports/weeklyReport.service.js';

const inv = { status: 'sent', total: 100, amount_paid: 0, dueDate: '2011-11-30', date: '2011-10-31' };

test('org clock: as-of date drives overdue days; real clock outside it', () => {
    runWithAsOf('2011-12-09', () => {
        assert.equal(currentAsOf(), '2011-12-09');
        assert.equal(clockNow().toISOString().slice(0, 10), '2011-12-09');
        assert.equal(resolveInvoiceStatus(inv), 'overdue');
        assert.equal(getDaysOverdue(inv), 9);
    });
    assert.equal(currentAsOf(), null);
    assert.ok(getDaysOverdue(inv) > 5000); // fifteen years late on the real clock
    runWithAsOf('2011-11-15', () => assert.equal(resolveInvoiceStatus(inv), 'sent'));
});

test('org clock: tags parse strictly; bad dates fall back to the real clock', () => {
    assert.equal(parseAsOfTags(['demo', 'as_of=2011-12-09']), '2011-12-09');
    assert.equal(parseAsOfTags(['as_of=yesterday']), null);
    assert.equal(asOfToDate('2011-13-45'), null);
    runWithAsOf('nonsense', () => assert.equal(currentAsOf(), null));
});

test('org clock: weekly report defaults to the as-of week and formats GBP', () => {
    const data = { invoices: [{ id: 'a', total: 1200, amount_paid: 0, status: 'sent', date: '2011-12-05', createdAt: '2011-12-05T10:00:00Z', dueDate: '2012-01-04' }] };
    const report = runWithAsOf('2011-12-09', () => computeWeeklyReport(data, { offset: 0, currency: 'GBP' }));
    assert.equal(report.metrics.invoiced.value ?? report.metrics.invoiced, 1200);
    assert.ok(JSON.stringify(report.highlights).includes('£'));
});

test('briefing: overdue GST return becomes the first goal; compliance agent reports it', async () => {
    const { complianceGoal, agentStatus } = await import('../../src/modules/ai/growth/dailyBriefing.service.js');
    const now = new Date('2026-12-23T06:00:00Z');
    const tasks = [
        { type: 'GST Return', description: 'GSTR-3B for Nov 2026: pay ₹73,310', due_date: '2026-12-20', status: 'pending' },
        { type: 'TDS Payment', description: 'TDS deposit for Dec 2026', due_date: '2027-01-07', status: 'pending' },
        { type: 'GST Return', description: 'GSTR-1 for Nov 2026', due_date: '2026-12-11', status: 'completed' },
        { type: 'Advance Tax', description: 'Advance tax', due_date: '2027-03-15', status: 'pending' }
    ];
    const goal = complianceGoal(tasks, now);
    assert.equal(goal.id, 'comply');
    assert.equal(goal.overdue, true);
    assert.equal(goal.lines.length, 1); // only the overdue one is inside the 10-day window
    assert.match(goal.lines[0], /3 day\(s\) overdue/);
    assert.equal(complianceGoal(tasks.filter((t) => t.status === 'completed'), now), null);
    const agents = agentStatus([goal], {});
    assert.equal(agents.find((a) => a.id === 'compliance').status, 'watch');
});
