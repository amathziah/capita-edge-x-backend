import { toDecimal } from '../../../core/lib/financialMath.js';

/**
 * Cash Shortfall Response Skill
 *
 * When the user asks "can I afford X" / "will I run out of cash" / "how do I
 * get through a tight month", this skill gathers the levers they can actually
 * pull — collectible receivables and deferrable spend — and turns them into a
 * ranked action sequence.
 *
 * Forecasting needs a verified cash balance, which the schema does not record
 * yet. Without it the skill does not invent a runway: it reports recorded
 * cash movement (labelled as such) and still recommends concrete actions.
 * When a real forecast becomes available it is used to size the gap.
 */

const SKILL_ID = 'cash_shortfall_response';

async function plan() {
    return {
        skillId: SKILL_ID,
        label: 'Cash Shortfall Response',
        description: 'Check the 30-day cash outlook, then propose a concrete sequence of collections and spend deferrals to strengthen cash.',
        rationale: 'Instead of only predicting, it ranks the receivables you can collect and the spend you can defer, from your live records.',
        domain: null,
        steps: [
            { id: 'predict', kind: 'tool', label: 'Check 30-day cash forecast', tool: 'predict_cash_shortfall', args: {}, status: 'pending' },
            { id: 'cash_flow', kind: 'tool', label: 'Review recorded cash movement (last 3 months)', tool: 'get_cash_flow_trend', args: {}, dependsOn: ['predict'], status: 'pending' },
            { id: 'overdue', kind: 'tool', label: 'List collectible receivables', tool: 'get_overdue_invoices', args: {}, dependsOn: ['predict'], status: 'pending' },
            { id: 'spend', kind: 'tool', label: 'Inspect biggest spend categories', tool: 'get_expense_category_breakdown', args: {}, dependsOn: ['predict'], status: 'pending' },
            { id: 'recommend', kind: 'llm', label: 'Recommend an action sequence', dependsOn: ['predict', 'cash_flow', 'overdue', 'spend'], status: 'pending' }
        ],
        meta: { createdAt: new Date().toISOString() }
    };
}

async function execute(plan, context = {}, runners = {}) {
    const { callTool, callLLM } = runners;
    const updated = [...plan.steps];

    const predictRes = await callTool('predict_cash_shortfall', {}, context);
    _setStep(updated, 'predict', predictRes);
    if (!predictRes.ok) {
        _skip(updated, ['cash_flow', 'overdue', 'spend', 'recommend']);
        return { skillId: SKILL_ID, status: 'failed', steps: updated, summary: 'Could not run the cash forecast check.', requiresApproval: false };
    }

    const prediction = predictRes.data || {};
    const forecastAvailable = prediction.forecastAvailable !== false;

    if (forecastAvailable && !prediction.isShortfall && prediction.riskLevel === 'low') {
        _skip(updated, ['cash_flow', 'overdue', 'spend', 'recommend']);
        return {
            skillId: SKILL_ID,
            status: 'completed',
            steps: updated,
            summary: `Cash position is healthy for the next 30 days. Net cash projected: ${prediction.netCash30Days}.`,
            recommendation: prediction.recommendation,
            prediction,
            requiresApproval: false
        };
    }

    // The cash-flow query in context drives period parsing; force the rolling
    // three-month view regardless of how the user phrased the question.
    const [cashFlowRes, overdueRes, spendRes] = await Promise.all([
        callTool('get_cash_flow_trend', {}, { ...context, query: 'last 3 months' }),
        callTool('get_overdue_invoices', {}, context),
        callTool('get_expense_category_breakdown', {}, context)
    ]);
    _setStep(updated, 'cash_flow', cashFlowRes);
    _setStep(updated, 'overdue', overdueRes);
    _setStep(updated, 'spend', spendRes);

    const cashFlow = cashFlowRes.ok ? cashFlowRes.data : null;
    const overdueList = (overdueRes.ok ? (overdueRes.data?.overdueInvoices || []) : [])
        .slice(0, 5)
        .map(inv => ({
            invoiceNumber: inv.invoiceNumber || inv.id,
            customerName: inv.buyer?.name || 'Customer',
            balanceDue: inv.balanceDue ?? inv.total ?? 0,
            daysOverdue: inv.daysOverdue || 0
        }));
    const topCategories = (spendRes.ok ? (spendRes.data?.categories || []) : []).slice(0, 5);
    const currency = context.currency || cashFlow?.currency || '';

    let recommendation = '';
    if (callLLM) {
        const prompt = `Cash response plan for a small business. Use ONLY the numbers below; do not invent any.

Currency: ${currency}
Forecast: ${forecastAvailable ? JSON.stringify(prediction) : 'UNAVAILABLE — no verified bank or opening balance is recorded. Do not state a runway, balance, or shortfall amount.'}
Recorded cash movement, last 3 calendar months (receipts minus recorded expenses; NOT a bank balance): ${JSON.stringify(cashFlow ? { monthly: cashFlow.monthly, cashIn: cashFlow.cashIn, cashOut: cashFlow.cashOut, net: cashFlow.netCashFlow } : null)}
Top overdue receivables (collect these first): ${JSON.stringify(overdueList)}
Top spend categories this month (candidates to defer): ${JSON.stringify(topCategories)}

Write a 4-step action sequence ranked by impact and likelihood. For each step:
- The action (one line, naming the customer or category)
- The expected ${currency} impact, taken from the numbers above
- Confidence (high/medium/low)

${forecastAvailable ? 'End with one sentence on whether the gap is closeable in 30 days.' : 'End with one sentence noting that adding a verified cash balance would allow a 30-day forecast.'}
Markdown bullets. No filler.`;

        try {
            recommendation = await callLLM(prompt, { maxTokens: 1500, temperature: 0.3 });
        } catch {
            recommendation = '';
        }
    }
    if (!recommendation) {
        recommendation = _fallbackRecommendation({ prediction, forecastAvailable, cashFlow, overdueList, topCategories, currency });
    }
    const recIdx = updated.findIndex(s => s.id === 'recommend');
    updated[recIdx] = { ...updated[recIdx], status: 'completed', result: { recommendation } };

    return {
        skillId: SKILL_ID,
        status: 'completed',
        steps: updated,
        summary: _summary({ prediction, forecastAvailable, cashFlow, overdueList, currency }),
        recommendation,
        prediction,
        cashFlow,
        overdueList,
        topCategories,
        requiresApproval: false
    };
}

function _summary({ prediction, forecastAvailable, cashFlow, overdueList, currency }) {
    const fmt = (n) => `${currency ? `${currency} ` : ''}${toDecimal(n || 0).toDecimalPlaces(0).toNumber().toLocaleString()}`;
    const collectible = overdueList.reduce((sum, i) => sum.plus(i.balanceDue || 0), toDecimal(0)).toNumber();
    const parts = [];
    if (forecastAvailable) {
        parts.push(prediction.isShortfall
            ? `Shortfall of ${fmt(prediction.shortfallAmount)} predicted.`
            : `Cash is tight (${prediction.riskLevel} risk).`);
    } else {
        parts.push('A 30-day forecast needs a verified cash balance, which is not recorded yet.');
        if (cashFlow?.available) parts.push(`Recorded cash movement over the last three months: ${fmt(cashFlow.netCashFlow)} (not a bank balance).`);
    }
    if (overdueList.length) parts.push(`${fmt(collectible)} is collectible from the top ${overdueList.length} overdue invoices.`);
    parts.push('Action sequence below.');
    return parts.join(' ');
}

function _setStep(steps, id, result) {
    const idx = steps.findIndex(s => s.id === id);
    if (idx === -1) return;
    steps[idx] = {
        ...steps[idx],
        status: result.ok ? 'completed' : 'failed',
        result: result.ok ? result.data : null,
        error: result.ok ? null : result.error
    };
}

function _skip(steps, ids) {
    for (const id of ids) {
        const idx = steps.findIndex(s => s.id === id);
        if (idx !== -1) steps[idx] = { ...steps[idx], status: 'skipped' };
    }
}

function _fallbackRecommendation({ prediction, forecastAvailable, overdueList, topCategories, currency }) {
    const fmt = (n) => `${currency ? `${currency} ` : ''}${toDecimal(n || 0).toDecimalPlaces(0).toNumber().toLocaleString()}`;
    const lines = ['**Action sequence**'];
    if (overdueList.length) {
        const amount = overdueList.reduce((s, i) => s.plus(i.balanceDue || 0), toDecimal(0));
        const top = overdueList[0];
        lines.push(`- Chase ${top.customerName} (${top.invoiceNumber}, ${fmt(top.balanceDue)}, ${top.daysOverdue} days overdue) first; top ${overdueList.length} overdue total ${fmt(amount)}. High confidence.`);
    }
    if (topCategories.length) {
        lines.push(`- Defer or trim the top spend category this month: ${topCategories[0]?.category || 'unknown'} (${fmt(topCategories[0]?.amount)}). Medium confidence.`);
    }
    lines.push('- Review pending invoices for early-payment discount offers. Medium confidence.');
    if (forecastAvailable) {
        lines.push(prediction.isShortfall ? `Gap: ${fmt(prediction.shortfallAmount)}. Closeable if collections move.` : 'Headroom limited but stable.');
    } else {
        lines.push('Add a verified opening or current cash balance to unlock a 30-day forecast.');
    }
    return lines.join('\n');
}

export default {
    id: SKILL_ID,
    label: 'Cash Shortfall Response',
    trigger: 'User asks about cash runway, "can I afford", "will I run out", or how to handle a tight cash month.',
    domain: null,
    destructive: false,
    plan,
    execute
};
