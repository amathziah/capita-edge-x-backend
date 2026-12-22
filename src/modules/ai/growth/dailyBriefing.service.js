/**
 * Daily briefing: the Control Room's "today's plan", prepared by the agent
 * every time the owner opens it (no prompt needed).
 *
 *   overdue receivables ─┐
 *   growth analysis ─────┼─→ goals (code) ─→ actions (code, approval-gated)
 *   recent outreach ─────┘          └─→ headline (model, zero-digit rule, cached per day)
 *
 * The same rules as the growth plan skill apply: code computes every number
 * and picks every action; the model only writes a two-sentence headline with
 * no digits, which is dropped if it breaks that rule. Nothing executes here:
 * each action goes through POST /ai/actions/execute with approved: true.
 *
 * Customers contacted in the last week are left out of today's actions, so
 * the briefing moves on as the owner works through it.
 */
import { clockNow } from '../../../core/clock/orgClock.js';
import { supabase } from '../../../core/database/supabase.js';
import aiToolRegistryService from '../workspace/toolRegistry.service.js';
import aiReadModelService from '../workspace/readModel.service.js';
import { buildGrowthPlan } from '../skills/growthPlan.skill.js';
import { draftOutreach, draftPaymentReminder } from './outreachTemplates.js';
import playbookService, { DEFAULT_CHECKS, describeChecks } from '../playbook/playbook.service.js';

export const MAX_REMINDERS = 3;
const RECENT_DAYS = 7;
const headlineCache = new Map(); // `${orgId}:${date}:${signature}` → text

const isoDate = (d) => d.toISOString().slice(0, 10);
export const money = (currency) => {
    let f = null;
    try { f = new Intl.NumberFormat((currency || 'INR') === 'INR' ? 'en-IN' : 'en-GB', { style: 'currency', currency: currency || 'INR', maximumFractionDigits: 0 }); } catch { /* unknown code */ }
    return (n) => (f ? f.format(Number(n || 0)) : `${currency} ${Math.round(Number(n || 0)).toLocaleString('en-IN')}`);
};

const AGENTS = [
    { id: 'collections', name: 'Collections agent', role: 'Chases overdue invoices', goals: ['collect'], checks: ['overdue'] },
    { id: 'retention', name: 'Retention agent', role: 'Spots customers drifting away', goals: ['protect', 'quiet'], checks: ['churnRisk', 'quietCustomers'] },
    { id: 'growth', name: 'Growth agent', role: 'Finds upsell and recurring revenue', goals: ['expand', 'recurring'], checks: ['upsell', 'recurring'] },
    { id: 'risk', name: 'Risk agent', role: 'Watches customer concentration', goals: ['concentration'], checks: ['concentration'] },
    { id: 'compliance', name: 'Compliance agent', role: 'Tracks GST and TDS deadlines', goals: ['comply'], checks: [], alwaysOn: true }
];

/** Which agent found what today. Pure. */
export function agentStatus(goals, checks) {
    return AGENTS.map((a) => {
        const enabled = a.alwaysOn || a.checks.some((c) => checks[c]?.enabled);
        const mine = goals.filter((g) => a.goals.includes(g.id));
        const actions = mine.reduce((s, g) => s + g.actions.length, 0);
        const status = !enabled ? 'off' : actions ? 'action' : mine.length ? 'watch' : 'clear';
        return {
            id: a.id, name: a.name, role: a.role, status, actions,
            goalIds: mine.map((g) => g.id),
            finding: !enabled ? 'Turned off in your playbook' : mine[0]?.metric || 'Nothing needs attention'
        };
    });
}

const GOAL_META = {
    collect: { icon: 'cash', horizon: 'This week' },
    quiet: { icon: 'quiet', horizon: 'This week' },
    protect: { icon: 'shield', horizon: 'This month' },
    expand: { icon: 'growth', horizon: 'Next 2 weeks' },
    recurring: { icon: 'repeat', horizon: 'This month' },
    concentration: { icon: 'balance', horizon: 'This quarter' },
    comply: { icon: 'calendar', horizon: 'Next 10 days' }
};

const COMPLIANCE_WINDOW_DAYS = 10;

/** Statutory deadlines that are overdue or due within the window. Pure. */
export function complianceGoal(tasks = [], now = clockNow()) {
    const today = isoDate(now);
    const horizon = isoDate(new Date(now.getTime() + COMPLIANCE_WINDOW_DAYS * 86400000));
    const open = (tasks || []).filter((t) => t && t.status !== 'completed' && t.due_date && t.due_date <= horizon)
        .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));
    if (!open.length) return null;
    const days = (d) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
    const overdue = open.filter((t) => t.due_date < today);
    return {
        id: 'comply',
        title: overdue.length ? 'File overdue tax returns' : 'Prepare for upcoming tax deadlines',
        metric: overdue.length
            ? `${overdue.length} filing(s) past the due date${open.length > overdue.length ? `, ${open.length - overdue.length} more due in ${COMPLIANCE_WINDOW_DAYS} days` : ''}`
            : `${open.length} filing(s) due in the next ${COMPLIANCE_WINDOW_DAYS} days`,
        lines: open.slice(0, 5).map((t) => {
            const d = days(t.due_date);
            const when = d < 0 ? `${-d} day(s) overdue` : d === 0 ? 'due today' : `due in ${d} day(s)`;
            return `**${t.type}**: ${t.description || ''} (${when}, ${t.due_date}).`;
        }),
        target: overdue.length ? 'File today to stop late fees and interest.' : 'File before the due dates.',
        impact: 0,
        overdue: overdue.length > 0,
        actions: []
    };
}

/** Goals and actions from already-loaded inputs. Pure: exported for tests. */
export function composeBriefing({ growth, overdue, allCustomers = [], recentlyContacted = new Set(), now = clockNow(), playbook = null, orgProfile = {}, compliance = [] }) {
    const currency = growth?.currency || overdue?.currency || 'INR';
    const checks = playbook?.checks || DEFAULT_CHECKS;
    const style = { tone: playbook?.tone, valueProposition: playbook?.valueProposition };
    const fmt = money(currency);
    const goals = [];
    let skippedAsDone = 0;

    // 1. Collect cash that is already owed (the fastest money there is).
    const overdueInvoices = !checks.overdue.enabled ? [] : (overdue?.overdueInvoices || []).filter((i) =>
        Number(i.balanceDue) > 0 && i.daysOverdue >= checks.overdue.minDays && Number(i.balanceDue) >= checks.overdue.minAmount);
    if (overdueInvoices.length) {
        const total = overdueInvoices.reduce((s, i) => s + Number(i.balanceDue || 0), 0);
        const top = [...overdueInvoices].sort((a, b) => b.balanceDue - a.balanceDue || b.daysOverdue - a.daysOverdue).slice(0, MAX_REMINDERS);
        const actions = top.map((inv, i) => {
            const customerName = inv.buyer?.name || inv.buyer?.businessName || inv.buyer?.company || 'this customer';
            return {
                id: `collect-${i + 1}`,
                type: 'send_reminder',
                label: `Payment reminder for ${inv.invoiceNumber}`,
                reason: `${fmt(inv.balanceDue)} owed by ${customerName}, ${inv.daysOverdue} days overdue`,
                // The exact email, so the owner sees what will be sent before approving.
                data: {
                    invoiceNumber: inv.invoiceNumber,
                    customerName,
                    customerId: inv.customerId || null,
                    recipientEmail: inv.buyer?.email || null,
                    amount: inv.balanceDue,
                    ...draftPaymentReminder(
                        { invoiceNumber: inv.invoiceNumber, customerName, balanceDue: inv.balanceDue, dueDate: inv.dueDate, daysOverdue: inv.daysOverdue },
                        { currency, paymentInstructions: orgProfile.paymentInstructions, upiId: orgProfile.upiId, tone: playbook?.tone }
                    )
                }
            };
        });
        goals.push({
            id: 'collect',
            title: 'Collect cash you are already owed',
            metric: `${fmt(total)} overdue across ${overdueInvoices.length} invoice(s)`,
            lines: top.map((inv) => `**${inv.invoiceNumber}**: ${fmt(inv.balanceDue)}, ${inv.daysOverdue} days overdue.`),
            target: 'Get a payment or a promised date on each of these this week.',
            impact: total,
            actions
        });
    }

    // 2–5. Growth initiatives, from the same builder the chat skill uses.
    const ENABLED = { protect: checks.churnRisk.enabled, expand: checks.upsell.enabled, recurring: checks.recurring.enabled, concentration: false };
    const built = growth ? buildGrowthPlan(growth, { style }) : { initiatives: [], actions: [] };
    const initiatives = built.initiatives.filter((i) => ENABLED[i.id]);
    const { actions } = built;
    const impactFor = {
        protect: growth?.revenueAtRisk?.total || 0,
        expand: 0,
        recurring: (growth?.recurringCandidates || []).reduce((s, r) => s + Number(r.typicalAmount || 0), 0),
        concentration: 0
    };
    const actionGroup = (a) => (a.type === 'setup_recurring_invoice' ? 'recurring' : a.data?.kind === 'expansion' ? 'expand' : 'protect');
    for (const initiative of initiatives) {
        const own = actions.filter((a) => actionGroup(a) === initiative.id);
        const fresh = own.filter((a) => a.type !== 'send_customer_checkin' || !recentlyContacted.has(a.data.customerId));
        skippedAsDone += own.length - fresh.length;
        goals.push({
            id: initiative.id,
            title: initiative.title,
            metric: initiative.metric,
            lines: initiative.lines.map((l) => l.replace(/^- /, '')),
            target: initiative.target,
            impact: impactFor[initiative.id] || 0,
            actions: fresh
        });
    }

    // Owner's check: customers quiet for longer than they chose, even if their rhythm looks normal.
    if (checks.quietCustomers.enabled) {
        const flagged = new Set(goals.flatMap((g) => g.actions).filter((a) => a.type === 'send_customer_checkin').map((a) => a.data?.customerId).filter(Boolean));
        const quiet = allCustomers
            .filter((c) => c.segment === 'healthy' && c.daysSinceLastOrder !== null && c.daysSinceLastOrder >= checks.quietCustomers.days)
            .sort((a, b) => (b.annualValue || 0) - (a.annualValue || 0));
        const fresh = quiet.filter((c) => !flagged.has(c.customerId) && !recentlyContacted.has(c.customerId)).slice(0, MAX_REMINDERS);
        skippedAsDone += quiet.filter((c) => recentlyContacted.has(c.customerId)).length;
        if (fresh.length) {
            goals.push({
                id: 'quiet',
                title: 'Check in with quiet customers',
                metric: `${quiet.length} customer(s) with no order in ${checks.quietCustomers.days}+ days`,
                lines: fresh.map((c) => `**${c.name}**: last order ${c.lastOrderDate} (${c.daysSinceLastOrder} days ago).`),
                target: 'Hear back from each of them this week.',
                impact: fresh.reduce((sum, c) => sum + Number(c.annualValue || 0), 0),
                actions: fresh.map((c, i) => {
                    const data = { customerId: c.customerId, customerName: c.name, kind: 'checkin', lastOrderDate: c.lastOrderDate };
                    return {
                        id: `quiet-${i + 1}`,
                        type: 'send_customer_checkin',
                        label: `Check-in email to ${c.name}`,
                        reason: `No order in ${c.daysSinceLastOrder} days (your check: ${checks.quietCustomers.days}+)`,
                        data: { ...draftOutreach('checkin', data, style), ...data }
                    };
                })
            });
        }
    }

    // Concentration, at the owner's threshold.
    const conc = growth?.concentration || {};
    if (checks.concentration.enabled && conc.top3SharePct !== null && conc.top3SharePct !== undefined
        && conc.top3SharePct >= checks.concentration.maxSharePct && conc.activeCustomers > 3) {
        goals.push({
            id: 'concentration',
            title: 'Reduce dependence on a few customers',
            metric: `Top 3 customers are ${conc.top3SharePct}% of billing in the last 365 days (your limit: ${checks.concentration.maxSharePct}%)`,
            lines: [(conc.top3 || []).map((t) => `${t.name} ${fmt(t.annualValue)}`).join(', ') + '.'],
            target: 'Win new customers so no single customer exceeds a quarter of billing.',
            impact: 0,
            actions: []
        });
    }

    // Statutory deadlines: an overdue return outranks everything else.
    const comply = complianceGoal(compliance, now);
    if (comply) comply.overdue ? goals.unshift(comply) : goals.push(comply);

    for (const g of goals) Object.assign(g, GOAL_META[g.id] || {});

    const rr = growth?.runRate || null;
    return {
        date: isoDate(now),
        generatedAt: now.toISOString(),
        currency,
        kpis: {
            runRate: rr?.annualizedBilled ?? null,
            runRateTrendPct: rr?.trendPct ?? null,
            collectedLast90: rr?.collectedLast90 ?? null,
            revenueAtRisk: growth?.revenueAtRisk?.total ?? 0,
            customersAtRisk: growth?.revenueAtRisk?.customerCount ?? 0,
            overdue: overdue?.ageing?.totalOverdue ?? 0,
            overdueCount: overdueInvoices.length
        },
        goals,
        actionCount: goals.reduce((s, g) => s + g.actions.length, 0),
        skippedAsDone,
        sources: growth?.sources || [],
        agents: agentStatus(goals, checks),
        playbook: {
            configured: Boolean(playbook?.configured),
            tone: playbook?.tone || 'warm',
            checks: describeChecks(checks, currency)
        }
    };
}

export function fallbackHeadline(goals) {
    if (!goals.length) return 'Nothing needs your attention today. Your customers are buying on schedule and nothing is overdue.';
    const titles = goals.slice(0, 2).map((g) => g.title.toLowerCase());
    return `Today, focus on ${titles.join(', then ')}. Each step below is drafted and waits for your approval.`;
}

/** Two sentences from the model, or null. The zero-digit rule keeps numbers in code. */
export async function writeHeadline(goals, llm, playbook = null) {
    if (!llm || !goals.length) return null;
    const about = playbook?.configured
        ? `\nAbout the business (from the owner): ${[playbook.whatWeDo, playbook.valueProposition && `Value proposition: ${playbook.valueProposition}`, playbook.customerTreatment && `How they treat customers: ${playbook.customerTreatment}`].filter(Boolean).join(' ')}\n`
        : '';
    const prompt = `You are the CFO of a small business, briefing the owner at the start of their day.${about}
Today's goals, in priority order (computed by code; do not restate any numbers):
${JSON.stringify(goals.map((g) => ({ goal: g.title, why: g.metric, target: g.target })))}

Write exactly 2 short sentences to the owner ("you"): what to do first today and why it matters for this kind of business.
Rules: do NOT write any digits, amounts, percentages or dates. Do not name customers or invoices. No headings, lists or emojis. Do not write as the business ("we", "our").`;
    try {
        const text = String(await llm(prompt, { maxTokens: 200 }) || '').trim();
        // Zero-digit rule, and the CFO speaks to the owner, never as the business.
        if (text && !/\d/.test(text) && !/\b(we|our|us)\b/i.test(text) && text.length <= 400) return text;
    } catch { /* fall through to the template */ }
    return null;
}

async function recentlyContactedCustomers(organizationId, now) {
    const since = new Date(now.getTime() - RECENT_DAYS * 86400000).toISOString();
    const { data, error } = await supabase
        .from('collection_logs')
        .select('customer_id, strategy_used, created_at')
        .eq('organization_id', organizationId)
        .like('strategy_used', 'growth_%')
        .gte('created_at', since)
        .limit(500);
    if (error) return new Set();
    return new Set((data || []).map((r) => r.customer_id).filter(Boolean));
}

/**
 * Build today's briefing for an organization.
 * @param {object} opts { now, llm, refresh } — llm(prompt, opts) → text
 */
export async function getDailyBriefing(organizationId, { now = clockNow(), llm = null, refresh = false } = {}) {
    const readCache = new Map(); // one ledger read shared by both growth views
    const [growthRes, fullAnalysis, overdueRes, recentlyContacted, playbook, orgConfig, compliance] = await Promise.all([
        aiToolRegistryService.getGrowthAnalysis(organizationId, { readCache }).catch(() => null),
        aiToolRegistryService.computeGrowthAnalysis(organizationId, { readCache }).catch(() => null),
        aiReadModelService.getOverdueReceivables(organizationId).catch(() => null),
        recentlyContactedCustomers(organizationId, now).catch(() => new Set()),
        playbookService.getSafe(organizationId),
        supabase.from('organization_configs').select('payment_instructions, upi_id')
            .eq('organization_id', organizationId).maybeSingle()
            .then(({ data }) => data || {}, () => ({})),
        supabase.from('compliance_tasks').select('type, description, due_date, status, priority')
            .eq('organization_id', organizationId).neq('status', 'completed').order('due_date', { ascending: true }).limit(50)
            .then(({ data }) => data || [], () => [])
    ]);
    const briefing = composeBriefing({
        growth: growthRes?.data || null, overdue: overdueRes?.data || null,
        allCustomers: fullAnalysis?.customers || [], recentlyContacted, now, playbook,
        orgProfile: { paymentInstructions: orgConfig.payment_instructions || '', upiId: orgConfig.upi_id || '' },
        compliance
    });

    // One headline per org per day while the goals stay the same: about one model call a day.
    const signature = `${briefing.goals.map((g) => `${g.id}:${g.actions.length}`).join('|')}#${playbook.updatedAt || ''}`;
    const key = `${organizationId}:${briefing.date}:${signature}`;
    let headline = refresh ? null : headlineCache.get(key) || null;
    let headlineSource = headline ? 'model' : 'template';
    if (!headline) {
        headline = await writeHeadline(briefing.goals, llm, playbook);
        if (headline) {
            headlineCache.set(key, headline);
            headlineSource = 'model';
            if (headlineCache.size > 2000) headlineCache.delete(headlineCache.keys().next().value);
        }
    }
    return { ...briefing, headline: headline || fallbackHeadline(briefing.goals), headlineSource: headline ? headlineSource : 'template' };
}
