import { clockNow } from '../../../core/clock/orgClock.js';
import { toDecimal } from '../../../core/lib/financialMath.js';

/**
 * Period summary skill.
 * Uses recorded collections and expenses for the requested calendar period.
 * It deliberately reports cash movement, not accounting profit or bank balance.
 */

const SKILL_ID = 'month_end_close';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The first calendar month a question names ('November 2026', 'Nov', '2026-11')
 * that is not the current month, as 'YYYY-MM'; null otherwise. This skill only
 * summarises the current month, quarter to date or the last three months.
 */
export function namedOtherMonth(query, now = clockNow()) {
    const s = String(query || '').toLowerCase();
    const current = now.toISOString().slice(0, 7);
    const found = [];
    for (const m of s.matchAll(/\b(20\d\d)-(0[1-9]|1[0-2])\b/g)) found.push(`${m[1]}-${m[2]}`);
    for (const m of s.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)(?:[a-z]*)\.?(?:,?\s+(20\d\d))?\b/g)) {
        if (m[1] === 'may' && !m[2]) continue;   // "may" is usually the verb
        const year = m[2] || now.getUTCFullYear();
        found.push(`${year}-${String(MONTHS.indexOf(m[1].slice(0, 3)) + 1).padStart(2, '0')}`);
    }
    return found.find((ym) => ym !== current) || null;
}

function getPeriod(context = {}) {
    const query = String(context.query || '');
    const now = clockNow();
    if (/last\s+(?:three|3)\s+months/i.test(query)) {
        return { type: 'rolling3', label: 'Last three calendar months' };
    }
    if (/last\s+quarter|previous\s+quarter/i.test(query)) {
        return { type: 'unsupported', label: 'Previous quarter' };
    }
    const requestedQuarter = query.match(/\bq([1-4])\b/i);
    const currentQuarter = Math.floor(now.getUTCMonth() / 3) + 1;
    const requestedYear = query.match(/\b20\d{2}\b/);
    if (requestedQuarter && (Number(requestedQuarter[1]) !== currentQuarter
        || (requestedYear && Number(requestedYear[0]) !== now.getUTCFullYear()))) {
        return { type: 'unsupported', label: `Q${requestedQuarter[1]} ${now.getUTCFullYear()}` };
    }
    const other = namedOtherMonth(query, now);
    if (other) {
        return { type: 'unsupported', label: new Date(`${other}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) };
    }
    const isQuarter = /\bquarter\b|\bq[1-4]\b/i.test(query);
    if (isQuarter) {
        const quarter = Math.floor(now.getUTCMonth() / 3) + 1;
        return { type: 'quarter', label: `Q${quarter} ${now.getUTCFullYear()} to date` };
    }
    return {
        type: 'month',
        label: now.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    };
}

async function plan(context = {}) {
    const period = getPeriod(context);
    return {
        skillId: SKILL_ID,
        label: period.type === 'quarter'
            ? 'Quarter-to-Date Financial Summary'
            : period.type === 'rolling3' ? 'Three-Month Financial Summary' : 'Month-End Close',
        description: 'Period-scoped summary of recorded cash collections, expenses, current receivables, and compliance deadlines.',
        rationale: 'The summary separates period activity from current outstanding balances and avoids inferring profit or bank balance from incomplete records.',
        domain: null,
        steps: [
            { id: 'gather_payments', kind: 'tool', label: 'Pull recorded collections', tool: 'get_payment_workspace', args: {}, status: 'pending' },
            { id: 'gather_expenses', kind: 'tool', label: 'Pull recorded expenses', tool: 'get_expense_workspace', args: {}, status: 'pending' },
            { id: 'gather_invoices', kind: 'tool', label: 'Pull current receivables', tool: 'get_invoice_workspace', args: {}, status: 'pending' },
            { id: 'gather_compliance', kind: 'tool', label: 'Pull compliance deadlines', tool: 'get_upcoming_deadlines', args: {}, status: 'pending' },
            { id: 'synthesise', kind: 'llm', label: 'Prepare the financial summary', dependsOn: ['gather_payments', 'gather_expenses', 'gather_invoices', 'gather_compliance'], status: 'pending' }
        ],
        meta: { createdAt: new Date().toISOString(), period }
    };
}

async function execute(plan, context = {}, runners = {}) {
    const { callTool } = runners;
    const updated = [...plan.steps];
    const period = plan.meta?.period || getPeriod(context);
    if (period.type === 'unsupported') {
        const narrative = `Financial activity for ${period.label} is not available in the current reporting window. I can summarize this month, this quarter to date, or the last three calendar months.`;
        for (let index = 0; index < updated.length; index += 1) {
            updated[index] = {
                ...updated[index],
                status: updated[index].kind === 'tool' ? 'skipped' : 'completed',
                ...(updated[index].id === 'synthesise' ? { result: { narrative } } : {})
            };
        }
        return {
            skillId: SKILL_ID,
            status: 'completed',
            steps: updated,
            summary: `${period.label} is outside the available reporting window.`,
            narrative,
            compact: { period },
            requiresApproval: false
        };
    }
    const toolSteps = updated.filter((step) => step.kind === 'tool');
    const results = await Promise.all(toolSteps.map((step) => callTool(step.tool, step.args || {}, context)));

    toolSteps.forEach((step, index) => {
        const stepIndex = updated.findIndex((item) => item.id === step.id);
        updated[stepIndex] = {
            ...updated[stepIndex],
            status: results[index].ok ? 'completed' : 'failed',
            result: results[index].ok ? results[index].data : null,
            error: results[index].ok ? null : results[index].error
        };
    });

    const compact = {
        period,
        payments: _compactPayments(updated.find((step) => step.id === 'gather_payments')?.result, period.type),
        expenses: _compactExpenses(updated.find((step) => step.id === 'gather_expenses')?.result, period.type),
        invoices: _compactInvoices(updated.find((step) => step.id === 'gather_invoices')?.result),
        compliance: _compactCompliance(updated.find((step) => step.id === 'gather_compliance')?.result)
    };
    const currency = context.currency || compact.payments?.currency || compact.expenses?.currency || '';
    const narrative = _buildNarrative(compact, currency);
    const synthIndex = updated.findIndex((step) => step.id === 'synthesise');
    updated[synthIndex] = { ...updated[synthIndex], status: 'completed', result: { narrative } };

    return {
        skillId: SKILL_ID,
        status: 'completed',
        steps: updated,
        summary: `${period.label} financial summary prepared from recorded transactions.`,
        narrative,
        compact,
        requiresApproval: false
    };
}

function _compactPayments(data, periodType) {
    const summary = data?.summary;
    if (!summary) return null;
    if (periodType === 'unsupported') return null;
    if (periodType === 'rolling3') {
        return {
            cashCollected: (data.monthlyCollected || []).reduce((sum, row) => sum.plus(row.amount || 0), toDecimal(0)).toNumber(),
            paymentCount: (data.monthlyCollected || []).reduce((sum, row) => sum + Number(row.count || 0), 0),
            currency: data.currency
        };
    }
    return {
        cashCollected: periodType === 'quarter' ? summary.collectedThisQuarter : summary.collectedThisMonth,
        paymentCount: periodType === 'quarter' ? summary.paymentCountThisQuarter : summary.paymentCountThisMonth,
        currency: data.currency
    };
}

function _compactExpenses(data, periodType) {
    const summary = data?.summary;
    if (!summary) return null;
    if (periodType === 'unsupported') return null;
    if (periodType === 'rolling3') {
        return {
            recordedExpenses: (data.monthlySpend || []).reduce((sum, row) => sum.plus(row.amount || 0), toDecimal(0)).toNumber(),
            categories: data.topCategoriesRecentThreeMonths || [],
            expenseCount: (data.monthlySpend || []).reduce((sum, row) => sum + Number(row.count || 0), 0),
            currency: data.currency
        };
    }
    return {
        recordedExpenses: periodType === 'quarter' ? summary.spendThisQuarter : summary.spendThisMonth,
        categories: periodType === 'quarter' ? data.topCategoriesThisQuarter : data.topCategoriesThisMonth,
        expenseCount: periodType === 'quarter' ? summary.expenseCountThisQuarter : summary.expenseCountThisMonth,
        currency: data.currency
    };
}

function _compactInvoices(data) {
    const summary = data?.summary;
    return summary ? {
        overdueCount: summary.overdueCount,
        overdueAmount: summary.overdueAmount,
        totalOutstanding: summary.totalOutstanding
    } : null;
}

function _compactCompliance(data) {
    return data ? {
        upcoming: (data.upcoming || []).slice(0, 5),
        overdue: data.overdueCount,
        dueThisWeek: data.dueThisWeek
    } : null;
}

function _buildNarrative(data, currency) {
    const period = data.period?.label || 'Selected period';
    const fmt = (amount) => `${currency ? `${currency} ` : ''}${Number(amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    const lines = [`**${period} financial summary**`];
    if (data.payments && data.expenses) {
        const collected = toDecimal(data.payments.cashCollected || 0);
        const spent = toDecimal(data.expenses.recordedExpenses || 0);
        lines.push(`- Recorded cash collected: ${fmt(collected)}.`);
        lines.push(`- Recorded expenses: ${fmt(spent)}.`);
        lines.push(`- Net recorded cash movement: ${fmt(collected.minus(spent).toNumber())}. This is not a profit or bank-balance figure.`);
        const categories = data.expenses.categories || [];
        if (categories.length) {
            lines.push(`- Largest expense categories for this period: ${categories.map((item) => `${item.category} ${fmt(item.amount)}`).join('; ')}.`);
        } else {
            lines.push('- No expenses were recorded in this period.');
        }
    } else {
        lines.push('- Could not retrieve both collections and expense data, so period cash movement is unavailable.');
    }
    if (data.invoices) {
        lines.push(`- Current receivables: ${fmt(data.invoices.totalOutstanding)} outstanding; ${data.invoices.overdueCount || 0} overdue invoices worth ${fmt(data.invoices.overdueAmount)}.`);
    }
    if (data.compliance?.dueThisWeek) {
        lines.push(`- ${data.compliance.dueThisWeek} compliance items are due this week.`);
    }
    return lines.join('\n');
}

export default {
    id: SKILL_ID,
    label: 'Month-End Close',
    trigger: 'User wants a monthly or quarterly financial summary or month-end close across all domains.',
    domain: null,
    destructive: false,
    plan,
    execute
};
