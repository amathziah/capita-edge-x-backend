/**
 * Weekly report: what came in, what went out and what needs attention, for
 * one Monday–Sunday week, compared with the week before.
 *
 *   ledger rows ─→ computeWeeklyReport (code: every number) ─→ highlights
 *                                   └─→ writeNarrative (model: summary +
 *                                       recommendations, zero-digit rule)
 *
 * Weeks are calendar weeks in the organization's timezone offset (IST by
 * default). offset 0 = this week so far, 1 = last full week (default), …
 */
import { clockNow } from '../../../core/clock/orgClock.js';
import { supabase } from '../../../core/database/supabase.js';
import { toDecimal } from '../../../core/lib/financialMath.js';
import { getDaysOverdue, getInvoiceAmounts, resolveDocumentStatus } from '../../invoices/invoiceStatus.service.js';
import aiReadModelService from '../workspace/readModel.service.js';
import aiToolRegistryService from '../workspace/toolRegistry.service.js';

const DAY_MS = 86400000;
export const TREND_WEEKS = 8;
const TZ_OFFSET_MIN = 330; // IST; dates are bucketed by the business's local day
const narrativeCache = new Map();

const invoiceDate = (inv) => inv.createdAt || inv.created_at || inv.date || inv.issue_date || null;
const round2 = (d) => Math.round(toDecimal(d).toNumber() * 100) / 100;
const pct = (now, before) => (before ? Math.round(((now - before) / before) * 1000) / 10 : null);

/** Local (IST) midnight of the Monday that starts the week containing `date`. */
export function weekStartOf(date, offsetMin = TZ_OFFSET_MIN) {
    const local = new Date(date.getTime() + offsetMin * 60000);
    const day = (local.getUTCDay() + 6) % 7; // Monday = 0
    const mondayLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - day * DAY_MS;
    return new Date(mondayLocal - offsetMin * 60000);
}

const localIso = (date, offsetMin = TZ_OFFSET_MIN) => new Date(date.getTime() + offsetMin * 60000).toISOString().slice(0, 10);

function money(currency) {
    let f;
    try { f = new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-GB', { style: 'currency', currency, maximumFractionDigits: 0 }); } catch { f = null; }
    return (n) => (f ? f.format(Number(n || 0)) : `${currency} ${Math.round(Number(n || 0)).toLocaleString('en-IN')}`);
}

/**
 * Pure: rows in, report out.
 * @param {object} data { invoices, payments, expenses, customers, logs, growth }
 * @param {object} opts { now, offset, currency }
 */
export function computeWeeklyReport(data = {}, { now = clockNow(), offset = 1, currency = 'INR' } = {}) {
    const fmt = money(currency);
    const thisWeek = weekStartOf(now);
    const start = new Date(thisWeek.getTime() - offset * 7 * DAY_MS);
    const end = new Date(start.getTime() + 7 * DAY_MS);
    const partial = offset === 0;
    const effectiveEnd = partial ? now : end;
    const prevStart = new Date(start.getTime() - 7 * DAY_MS);

    const customerName = new Map((data.customers || []).map((c) => [c.id, c.name]));
    const invoices = data.invoices || [];
    const invoiceById = new Map(invoices.map((i) => [i.id, i]));
    const nameFor = (inv) => customerName.get(inv?.customer_id) || inv?.buyer?.name || 'Unknown customer';

    const issued = invoices
        .filter((inv) => resolveDocumentStatus(inv) === 'issued' && invoiceDate(inv))
        .map((inv) => ({ inv, at: new Date(invoiceDate(inv)), amount: getInvoiceAmounts(inv).totalAmount }));
    const payments = (data.payments || [])
        .filter((p) => (p.status || 'completed') === 'completed' && p.date)
        .map((p) => ({ p, at: new Date(`${String(p.date).slice(0, 10)}T00:00:00+05:30`), amount: Number(p.amount || 0) }));
    const expenses = (data.expenses || [])
        .filter((e) => e.date)
        .map((e) => ({ e, at: new Date(`${String(e.date).slice(0, 10)}T00:00:00+05:30`), amount: Number(e.amount || 0) }));

    const inRange = (from, to) => (x) => x.at >= from && x.at < to;
    const sum = (rows) => round2(rows.reduce((s, r) => s.plus(r.amount), toDecimal(0)));
    const window = (from, to) => {
        const inv = issued.filter(inRange(from, to));
        const pay = payments.filter(inRange(from, to));
        const exp = expenses.filter(inRange(from, to));
        const invoiced = sum(inv);
        const collected = sum(pay);
        const spent = sum(exp);
        return { invoiced, invoiceCount: inv.length, collected, paymentCount: pay.length, expenses: spent, netCash: round2(toDecimal(collected).minus(spent)), _inv: inv, _pay: pay, _exp: exp };
    };
    const cur = window(start, effectiveEnd);
    // Compare like with like: a partial week is compared with the same days last week.
    const prev = window(prevStart, new Date(prevStart.getTime() + (effectiveEnd - start)));

    // Receivables, from current balances.
    const open = invoices
        .filter((inv) => resolveDocumentStatus(inv) === 'issued')
        .map((inv) => ({ inv, balance: getInvoiceAmounts(inv).balanceDue, due: inv.dueDate || inv.due_date ? new Date(inv.dueDate || inv.due_date) : null }))
        .filter((x) => x.balance > 0);
    const overdueNow = open.filter((x) => getDaysOverdue(x.inv) > 0);
    const newlyOverdue = overdueNow.filter((x) => x.due && x.due >= start && x.due < effectiveEnd);
    const ageing = { d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
    for (const x of overdueNow) {
        const d = getDaysOverdue(x.inv);
        const key = d <= 30 ? 'd0_30' : d <= 60 ? 'd31_60' : d <= 90 ? 'd61_90' : 'd90_plus';
        ageing[key] = round2(toDecimal(ageing[key]).plus(x.balance));
    }
    const overdueTotal = round2(overdueNow.reduce((s, x) => s.plus(x.balance), toDecimal(0)));
    const outstandingTotal = round2(open.reduce((s, x) => s.plus(x.balance), toDecimal(0)));

    // Who paid, what was billed, where money went.
    const payers = new Map();
    for (const { p, amount } of cur._pay) {
        const name = nameFor(invoiceById.get(p.invoiceId || p.invoice_id));
        payers.set(name, (payers.get(name) || 0) + amount);
    }
    const topPayers = [...payers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, amount]) => ({ name, amount: round2(amount) }));
    const largestInvoices = [...cur._inv].sort((a, b) => b.amount - a.amount).slice(0, 5)
        .map(({ inv, amount, at }) => ({ invoiceNumber: inv.invoiceNumber || inv.invoice_number, customer: nameFor(inv), amount: round2(amount), date: localIso(at) }));
    const byCategory = new Map();
    for (const { e, amount } of cur._exp) byCategory.set(e.category || 'Other', (byCategory.get(e.category || 'Other') || 0) + amount);
    const expenseCategories = [...byCategory.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([category, amount]) => ({ category, amount: round2(amount) }));

    // Eight-week trend, oldest first.
    const trend = [];
    for (let i = TREND_WEEKS - 1; i >= 0; i -= 1) {
        const ws = new Date(start.getTime() - i * 7 * DAY_MS);
        const we = i === 0 ? effectiveEnd : new Date(ws.getTime() + 7 * DAY_MS);
        const w = window(ws, we);
        trend.push({ weekStart: localIso(ws), invoiced: w.invoiced, collected: w.collected, expenses: w.expenses });
    }

    const weekLogs = (data.logs || []).filter((l) => l.created_at && new Date(l.created_at) >= start && new Date(l.created_at) < effectiveEnd);
    const activity = {
        emailsSent: weekLogs.filter((l) => l.action_type === 'email_sent').length,
        growthOutreach: weekLogs.filter((l) => String(l.strategy_used || '').startsWith('growth_')).length
    };

    const metrics = {
        invoiced: { value: cur.invoiced, previous: prev.invoiced, changePct: pct(cur.invoiced, prev.invoiced), count: cur.invoiceCount },
        collected: { value: cur.collected, previous: prev.collected, changePct: pct(cur.collected, prev.collected), count: cur.paymentCount },
        expenses: { value: cur.expenses, previous: prev.expenses, changePct: pct(cur.expenses, prev.expenses) },
        netCash: { value: cur.netCash, previous: prev.netCash },
        collectionRatePct: cur.invoiced > 0 ? Math.round((cur.collected / cur.invoiced) * 1000) / 10 : null,
        outstanding: outstandingTotal,
        overdue: { value: overdueTotal, count: overdueNow.length, newlyOverdueCount: newlyOverdue.length, newlyOverdueAmount: round2(newlyOverdue.reduce((s, x) => s.plus(x.balance), toDecimal(0))) },
        revenueAtRisk: data.growth?.revenueAtRisk?.total ?? null,
        customersAtRisk: data.growth?.revenueAtRisk?.customerCount ?? null
    };

    // Code-written highlights: every figure comes from the metrics above.
    const highlights = [];
    const change = (m) => (m.changePct === null ? '' : ` (${m.changePct > 0 ? '+' : ''}${m.changePct}% vs last week)`);
    highlights.push({ tone: cur.collected > 0 ? 'good' : 'neutral', text: `Collected ${fmt(cur.collected)} from ${cur.paymentCount} payment(s)${change(metrics.collected)}.` });
    highlights.push({ tone: 'neutral', text: `Invoiced ${fmt(cur.invoiced)} across ${cur.invoiceCount} invoice(s)${change(metrics.invoiced)}.` });
    if (cur.expenses > 0 || prev.expenses > 0) highlights.push({ tone: cur.netCash < 0 ? 'bad' : 'neutral', text: `Spent ${fmt(cur.expenses)}; net cash for the week ${fmt(cur.netCash)}.` });
    if (overdueNow.length) {
        const late90 = ageing.d90_plus >= overdueTotal ? 'all of it is' : ageing.d90_plus > 0 ? `${fmt(ageing.d90_plus)} of it is` : null;
        highlights.push({ tone: 'bad', text: `${fmt(overdueTotal)} is overdue across ${overdueNow.length} invoice(s)${late90 ? `; ${late90} more than 90 days late` : ''}.` });
    }
    if (newlyOverdue.length) highlights.push({ tone: 'bad', text: `${newlyOverdue.length} invoice(s) worth ${fmt(metrics.overdue.newlyOverdueAmount)} became overdue this week.` });
    if (topPayers[0]) highlights.push({ tone: 'good', text: `Top payer: ${topPayers[0].name} (${fmt(topPayers[0].amount)}).` });
    if (metrics.revenueAtRisk) highlights.push({ tone: 'bad', text: `${fmt(metrics.revenueAtRisk)} of yearly billing is at risk across ${metrics.customersAtRisk} customer(s).` });

    // Tax deadlines as of today (not the week's end): overdue, and due in the next 7 days.
    const todayIso = now.toISOString().slice(0, 10);
    const soonIso = new Date(now.getTime() + 7 * DAY_MS).toISOString().slice(0, 10);
    const openTasks = (data.compliance || []).filter((t) => t && t.status !== 'completed' && t.due_date);
    const compliance = {
        overdue: openTasks.filter((t) => t.due_date < todayIso).map((t) => ({ type: t.type, description: t.description, dueDate: t.due_date })),
        dueSoon: openTasks.filter((t) => t.due_date >= todayIso && t.due_date <= soonIso).map((t) => ({ type: t.type, description: t.description, dueDate: t.due_date }))
    };
    if (compliance.overdue.length) highlights.push({ tone: 'bad', text: `${compliance.overdue.length} tax filing(s) overdue: ${compliance.overdue.map((t) => t.description.split(':')[0]).join(', ')}.` });
    if (compliance.dueSoon.length) highlights.push({ tone: 'neutral', text: `${compliance.dueSoon.length} tax filing(s) due in the next 7 days.` });

    return {
        week: { start: localIso(start), end: localIso(new Date(end.getTime() - DAY_MS)), offset, partial, asOf: now.toISOString() },
        currency,
        metrics,
        ageing,
        trend,
        topPayers,
        largestInvoices,
        expenseCategories,
        activity,
        highlights,
        compliance,
        basis: 'Invoices: issued (drafts and voids excluded) by invoice date. Collected: completed payments by payment date. Overdue and ageing: current balances. Weeks run Monday to Sunday.'
    };
}

export function fallbackNarrative(report) {
    const m = report.metrics;
    const summary = m.collected.value > 0 || m.invoiced.value > 0
        ? `This week money ${m.collected.value >= m.invoiced.value ? 'came in faster than you billed' : 'came in slower than you billed'}.${m.overdue.count ? ' Overdue invoices are the main thing holding cash back.' : ''}`
        : `It was a quiet week with no new invoices or payments.${m.overdue.count ? ' Overdue invoices are still waiting to be collected.' : ''}`;
    const recommendations = [];
    if (m.overdue.count) recommendations.push('Chase the oldest overdue invoices first and ask each customer for a payment date.');
    if (!m.invoiced.value) recommendations.push('Get new work invoiced so next week has cash coming in.');
    if (m.revenueAtRisk) recommendations.push('Reach out to customers who have gone quiet before they move to a competitor.');
    if (m.netCash.value < 0) recommendations.push('Review this week’s spending against what came in.');
    return { summary, recommendations: recommendations.slice(0, 3), source: 'template' };
}

/** Summary + recommendations from the model, digit-free; template otherwise. */
export async function writeNarrative(report, llm, playbook = null) {
    if (!llm) return fallbackNarrative(report);
    const m = report.metrics;
    const facts = {
        collected_vs_last_week: m.collected.changePct === null ? 'no comparison' : m.collected.changePct > 0 ? 'up' : m.collected.changePct < 0 ? 'down' : 'flat',
        invoiced_vs_last_week: m.invoiced.changePct === null ? 'no comparison' : m.invoiced.changePct > 0 ? 'up' : m.invoiced.changePct < 0 ? 'down' : 'flat',
        net_cash: m.netCash.value > 0 ? 'positive' : m.netCash.value < 0 ? 'negative' : 'zero',
        any_new_invoices: m.invoiced.count > 0,
        any_payments: m.collected.count > 0,
        overdue_invoices_exist: m.overdue.count > 0,
        most_overdue_is_over_ninety_days: report.ageing.d90_plus > m.overdue.value / 2,
        newly_overdue_this_week: m.overdue.newlyOverdueCount > 0,
        customers_at_risk: Boolean(m.customersAtRisk)
    };
    const about = playbook?.configured && playbook.whatWeDo ? `\nAbout the business (from the owner): ${playbook.whatWeDo}` : '';
    const prompt = `You are the CFO of a small business writing the owner's weekly report.${about}
Facts about the week (computed by code):
${JSON.stringify(facts)}

Return JSON: {"summary": "two short sentences to the owner (\\"you\\") on how the week went", "recommendations": ["up to three short, concrete actions for next week"]}
Rules: no digits, amounts, percentages or dates anywhere. No customer names. Do not write as the business ("we", "our", "us").`;
    try {
        const raw = String(await llm(prompt, { maxTokens: 400, json: true }) || '').trim();
        const parsed = JSON.parse(raw.replace(/^```json\s*|```$/g, ''));
        const ok = (t) => typeof t === 'string' && t.trim() && !/\d/.test(t) && !/\b(we|our|us)\b/i.test(t) && t.length <= 300;
        const recommendations = (Array.isArray(parsed.recommendations) ? parsed.recommendations : []).filter(ok).slice(0, 3);
        if (ok(parsed.summary) && recommendations.length) return { summary: parsed.summary.trim(), recommendations: recommendations.map((r) => r.trim()), source: 'model' };
    } catch { /* template below */ }
    return fallbackNarrative(report);
}

export async function getWeeklyReport(organizationId, { offset = 1, now = clockNow(), llm = null, playbook = null } = {}) {
    const safeOffset = Math.min(52, Math.max(0, Number.parseInt(offset, 10) || 0));
    const since = new Date(now.getTime() - (safeOffset + 2) * 7 * DAY_MS).toISOString();
    const readCache = new Map();
    const [ctx, invoices, payments, expenses, customers, logs, growth, compliance] = await Promise.all([
        aiReadModelService.getOrganizationContext(organizationId).catch(() => ({})),
        aiReadModelService.getAllOrganizationRows('invoices', organizationId),
        aiReadModelService.getAllOrganizationRows('payments', organizationId),
        aiReadModelService.getAllOrganizationRows('expenses', organizationId).catch(() => []),
        aiReadModelService.getAllOrganizationRows('customers', organizationId).catch(() => []),
        supabase.from('collection_logs').select('action_type, strategy_used, created_at')
            .eq('organization_id', organizationId).gte('created_at', since).limit(2000)
            .then(({ data }) => data || [], () => []),
        aiToolRegistryService.getGrowthAnalysis(organizationId, { readCache }).then((r) => r?.data || null, () => null),
        supabase.from('compliance_tasks').select('type, description, due_date, status')
            .eq('organization_id', organizationId).neq('status', 'completed').limit(200)
            .then(({ data }) => data || [], () => [])
    ]);
    const report = computeWeeklyReport({ invoices, payments, expenses, customers, logs, growth, compliance }, { now, offset: safeOffset, currency: ctx?.currency || 'INR' });

    const key = `${organizationId}:${report.week.start}:${report.week.partial ? localIso(now) : 'full'}:${JSON.stringify(report.metrics)}`;
    let narrative = narrativeCache.get(key);
    if (!narrative) {
        narrative = await writeNarrative(report, llm, playbook);
        if (narrative.source === 'model') {
            narrativeCache.set(key, narrative);
            if (narrativeCache.size > 1000) narrativeCache.delete(narrativeCache.keys().next().value);
        }
    }
    return { ...report, narrative };
}
