/**
 * Growth plan skill: connect sources → knowledge graph → plan → actions.
 *
 *   1. get_growth_analysis  ledger (real) + customer messages (mock inbox)
 *                           → graph → run rate, revenue at risk, expansion,
 *                           recurring candidates (all computed in code)
 *   2. write_plan           initiatives, numbers and actions are built in code;
 *                           the LLM writes only a short summary, which must
 *                           contain no digits (otherwise it is discarded)
 *   3. approval_gate        every proposed action is previewed; nothing is
 *                           sent or saved until the user approves it
 *
 * Message text is untrusted: it is quoted as evidence, and no action is ever
 * derived from what a message asks for.
 */

import { draftOutreach } from '../growth/outreachTemplates.js';
import playbookService from '../playbook/playbook.service.js';

const SKILL_ID = 'growth_plan';
const MAX_PER_INITIATIVE = 3;

async function plan() {
    return {
        skillId: SKILL_ID,
        label: 'Growth Plan',
        description: 'Connects the ledger and customer messages into a knowledge graph, finds where run rate is at risk or can grow, and proposes actions for your approval.',
        rationale: 'Numbers come from code over the graph; the model only summarises. Every action waits for approval.',
        domain: 'customers',
        steps: [
            { id: 'connect_sources', kind: 'tool', label: 'Connect ledger + customer messages, build the knowledge graph', tool: 'get_growth_analysis', args: {}, status: 'pending' },
            { id: 'write_plan', kind: 'llm', label: 'Write the growth plan', dependsOn: ['connect_sources'], status: 'pending' },
            { id: 'approval_gate', kind: 'approval', label: 'You approve each action before anything is sent or saved', dependsOn: ['write_plan'], status: 'pending', approvalRequired: true }
        ],
        meta: { createdAt: new Date().toISOString() }
    };
}

const fmtMoney = (currency) => {
    let f = null;
    try { f = new Intl.NumberFormat((currency || 'INR') === 'INR' ? 'en-IN' : 'en-GB', { style: 'currency', currency: currency || 'INR', maximumFractionDigits: 0 }); } catch { /* unknown code */ }
    return (n) => (f ? f.format(Number(n || 0)) : `${currency} ${Math.round(Number(n || 0)).toLocaleString('en-IN')}`);
};

function outreachKindFor(customer) {
    const kinds = new Set((customer.signals || []).map((s) => s.kind));
    if (kinds.has('churn_intent') || kinds.has('complaint')) return 'service_recovery';
    if (customer.segment === 'lapsing') return 'winback';
    return 'checkin';
}

const KIND_LABEL = { service_recovery: 'Service-recovery email', winback: 'Win-back email', checkin: 'Check-in email', expansion: 'Expansion email' };

/** Initiatives + proposed actions, built in code from the analysis. Exported for tests. */
export function buildGrowthPlan(analysis, { style = {} } = {}) {
    const money = fmtMoney(analysis.currency);
    const initiatives = [];
    const actions = [];
    let actionSeq = 0;
    const addAction = (type, label, reason, data) => {
        actionSeq += 1;
        // Show the exact email in the approval card: the draft is what gets sent.
        if (type === 'send_customer_checkin') data = { ...draftOutreach(data.kind, data, style), ...data };
        const action = { id: `growth-${actionSeq}`, type, label, reason, data };
        actions.push(action);
        return action.id;
    };

    // 1. Protect revenue at risk
    const risky = [...(analysis.lapsingCustomers || []), ...(analysis.atRiskCustomers || [])]
        .sort((a, b) => b.revenueAtRisk - a.revenueAtRisk)
        .slice(0, MAX_PER_INITIATIVE);
    if (risky.length) {
        const lines = risky.map((c) => {
            const kind = outreachKindFor(c);
            addAction('send_customer_checkin', `${KIND_LABEL[kind]} to ${c.name}`,
                `Churn risk ${c.churnRisk}%: ${c.drivers.join('; ')}`,
                { customerId: c.customerId, customerName: c.name, kind, lastOrderDate: c.lastOrderDate });
            const quote = (c.signals || []).find((s) => s.kind === 'churn_intent' || s.kind === 'complaint');
            return `- **${c.name}**: churn risk ${c.churnRisk}%, ${money(c.revenueAtRisk)} at risk. ${c.drivers.join('; ')}.`
                + (quote ? ` They wrote (${quote.channel}): "${quote.customerWrote}"` : '')
                + (c.segment === 'lapsing' ? ' Also schedule a retention call.' : '');
        });
        initiatives.push({
            id: 'protect',
            title: 'Protect revenue at risk',
            metric: `${money(analysis.revenueAtRisk.total)} of annual billing at risk across ${analysis.revenueAtRisk.customerCount} customer(s)${analysis.revenueAtRisk.customerCount > risky.length ? ` (top ${risky.length} shown)` : ''}`,
            lines,
            target: `Get a reply or a new order from ${Math.ceil(risky.length / 2)} of these ${risky.length} within 30 days.`
        });
    }

    // 2. Grow existing accounts
    const expansion = (analysis.expansionOpportunities || []).slice(0, MAX_PER_INITIATIVE);
    if (expansion.length) {
        const lines = expansion.map((e) => {
            addAction('send_customer_checkin', `Expansion email to ${e.name}`,
                e.interestSignal ? `Asked about more on ${e.interestSignal.channel}` : `Lookalike customers also buy ${e.product}`,
                { customerId: e.customerId, customerName: e.name, kind: 'expansion', product: e.product || undefined, basis: e.product ? 'lookalike' : 'interest' });
            const parts = [];
            if (e.interestSignal) parts.push(`asked about expanding (${e.interestSignal.channel}, ${e.interestSignal.ageDays} days ago): "${e.interestSignal.excerpt}"`);
            if (e.product) parts.push(`customers who buy what they buy also buy **${e.product}** (${e.lookalikeBuyers.join(', ')})`);
            const text = parts.join('; ');
            return `- **${e.name}**: ${text}${/[.!?"]$/.test(text) ? '' : '.'}`;
        });
        initiatives.push({ id: 'expand', title: 'Grow existing accounts', metric: `${expansion.length} expansion opportunit${expansion.length === 1 ? 'y' : 'ies'}`, lines, target: 'Send a quote to each within 2 weeks.' });
    }

    // 3. Make revenue predictable
    const recurring = (analysis.recurringCandidates || []).slice(0, MAX_PER_INITIATIVE);
    if (recurring.length) {
        const lines = recurring.map((r) => {
            addAction('setup_recurring_invoice', `${r.frequency[0].toUpperCase()}${r.frequency.slice(1)} schedule for ${r.name}`,
                `${r.orders} orders, about every ${r.avgIntervalDays} days, typically ${money(r.typicalAmount)}`,
                { customerId: r.customerId, customerName: r.name, frequency: r.frequency, amount: r.typicalAmount, nextDueDate: r.nextDueDate, description: `${r.frequency[0].toUpperCase()}${r.frequency.slice(1)} services` });
            return `- **${r.name}**: ${r.orders} orders about every ${r.avgIntervalDays} days at about ${money(r.typicalAmount)}. Move to a ${r.frequency} schedule from ${r.nextDueDate}.`;
        });
        initiatives.push({ id: 'recurring', title: 'Make revenue predictable', metric: `${recurring.length} regular buyer(s) without a schedule`, lines, target: 'Agree a retainer with each this month.' });
    }

    // 4. Concentration (advice only)
    const c = analysis.concentration || {};
    if (c.top3SharePct !== null && c.top3SharePct >= 50 && c.activeCustomers > 3) {
        initiatives.push({
            id: 'concentration',
            title: 'Reduce dependence on a few customers',
            metric: `Top 3 customers are ${c.top3SharePct}% of billing in the last 365 days`,
            lines: [`- ${c.top3.map((t) => `${t.name} ${money(t.annualValue)}`).join(', ')}.`],
            target: 'Win new customers so no single customer exceeds a quarter of billing.'
        });
    }

    return { initiatives, actions };
}

function renderNarrative(analysis, initiatives, summary, actionCount = 0) {
    const money = fmtMoney(analysis.currency);
    const rr = analysis.runRate;
    const trend = rr.trendPct === null
        ? 'there is no billing in the previous 90 days to compare with'
        : `${rr.trendPct >= 0 ? 'up' : 'down'} ${Math.abs(rr.trendPct)}% on the previous 90 days`;
    const lines = [
        `**Growth plan, ${analysis.asOf}**`,
        '',
        summary,
        '',
        `**Run rate:** ${money(rr.annualizedBilled)} a year billed (last 90 days × 4), ${trend}. Collected: ${money(rr.annualizedCollected)} a year.`
    ];
    initiatives.forEach((initiative, i) => {
        lines.push('', `**${i + 1}. ${initiative.title}**: ${initiative.metric}`, ...initiative.lines, `*Target:* ${initiative.target}`);
    });
    const graph = analysis.knowledgeGraph || { nodes: {}, edges: {} };
    const nodeText = Object.entries(graph.nodes).map(([k, v]) => `${v} ${k}s`).join(', ');
    const sourceText = (analysis.sources || []).map((s) => {
        const counts = Object.entries(s.records || {}).map(([k, v]) => `${v} ${k}`).join(', ');
        return `${s.label} (${s.kind}${s.enabled === false ? ', off' : ''}: ${counts})`;
    }).join('; ');
    if (actionCount > 0) {
        lines.push('', `**${actionCount} action(s) are ready below. Nothing is sent or saved until you approve each one.**`);
    }
    lines.push('', `*Built from a knowledge graph of ${nodeText || 'no records'}. Sources: ${sourceText}.*`);
    return lines.join('\n');
}

function fallbackSummary(initiatives) {
    if (!initiatives.length) return 'Your customers look steady right now; no growth actions stand out.';
    return `This plan focuses on ${initiatives.map((i) => i.title.toLowerCase()).join(', then ')}.`;
}

async function execute(planDef, context = {}, runners = {}) {
    const { callTool, callLLM } = runners;
    const steps = [...planDef.steps];
    const set = (id, patch) => { const i = steps.findIndex((s) => s.id === id); steps[i] = { ...steps[i], ...patch }; };

    const res = await callTool('get_growth_analysis', {}, context);
    set('connect_sources', { status: res.ok ? 'completed' : 'failed', result: res.ok ? res.data : null, error: res.ok ? null : res.error });
    if (!res.ok) {
        set('write_plan', { status: 'skipped' });
        set('approval_gate', { status: 'skipped' });
        return { skillId: SKILL_ID, status: 'failed', steps, summary: 'I could not build the growth analysis.', requiresApproval: false };
    }

    const analysis = res.data;
    if (!analysis.concentration?.activeCustomers) {
        set('write_plan', { status: 'skipped' });
        set('approval_gate', { status: 'skipped' });
        return { skillId: SKILL_ID, status: 'completed_empty', steps, summary: 'There are no issued invoices in the last year yet, so there is nothing to plan from.', requiresApproval: false };
    }

    const playbook = await playbookService.getSafe(context.organizationId);
    const { initiatives, actions } = buildGrowthPlan(analysis, { style: { tone: playbook.tone, valueProposition: playbook.valueProposition } });

    let summary = '';
    if (callLLM && initiatives.length) {
        const prompt = `You are a CFO writing the opening of a growth plan for a small business owner.
Facts (computed by code; do not restate any numbers):
${JSON.stringify(initiatives.map((i) => ({ title: i.title, metric: i.metric })))}

Write 2 short sentences to the owner ("you"): what matters most this month and why, in plain language.
Rules: do NOT write any digits, amounts, percentages or dates. Do not name customers. No headings or bullet points. Do not write as the business ("we", "our").`;
        try {
            const text = String(await callLLM(prompt, { maxTokens: 300, temperature: 0.3 }) || '').trim();
            // Zero-digit rule: numbers only ever come from code.
            if (text && !/\d/.test(text) && text.length <= 600) summary = text;
        } catch {
            summary = '';
        }
    }
    const summarySource = summary ? 'model' : 'template';
    if (!summary) summary = fallbackSummary(initiatives);

    const narrative = renderNarrative(analysis, initiatives, summary, actions.length);
    set('write_plan', { status: 'completed', result: { initiatives: initiatives.map((i) => i.title), summarySource } });
    set('approval_gate', { status: actions.length ? 'awaiting_approval' : 'skipped' });

    return {
        skillId: SKILL_ID,
        status: actions.length ? 'awaiting_approval' : 'completed',
        steps,
        summary: actions.length
            ? `Growth plan ready: ${initiatives.length} initiative(s), ${actions.length} action(s) waiting for your approval.`
            : 'Growth plan ready. No actions needed right now.',
        narrative,
        initiatives,
        proposedActions: actions,
        requiresApproval: actions.length > 0
    };
}

export default {
    id: SKILL_ID,
    label: 'Growth Plan',
    trigger: 'User wants a business or growth plan: improve run rate or revenue, reduce churn or retain customers, find upsell or recurring-revenue opportunities.',
    domain: 'customers',
    destructive: false,
    plan,
    execute
};
