import { clockNow } from '../../../core/clock/orgClock.js';
import { toDecimal } from '../../../core/lib/financialMath.js';
import { CUSTOMER_HEALTH } from '../../../core/config/constants.js';
import { getInvoiceAmounts, resolveDocumentStatus, resolveInvoiceStatus } from '../../invoices/invoiceStatus.service.js';
import { buildKnowledgeGraph, EDGE, NODE } from './knowledgeGraph.js';

/**
 * Growth analysis: run rate, revenue at risk, concentration, expansion gaps and
 * recurring-revenue candidates, computed in code from the knowledge graph.
 * The LLM never does this arithmetic ("the model reads, code counts").
 *
 * Pure: the same rows and `now` always give the same result, so it is unit
 * tested against hand-computed numbers (tests/eval/growth.test.mjs).
 */

export const WINDOW_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const SIGNAL_LOOKBACK_DAYS = 90;
const MIN_LOOKALIKES = 2;

// Message signals add to the app's base churn formula, as separately listed
// drivers, so the plan can say exactly why a customer is at risk.
export const SIGNAL_RISK = Object.freeze({ churn_intent: 25, complaint: 15, praise: -10, expansion_interest: 0 });

const SIGNAL_RULES = [
    { kind: 'churn_intent', pattern: /\b(cheaper (quote|option|supplier)|another (supplier|vendor)|other (supplier|vendor)|switch(ing)? (to|vendor|supplier)|cancel(l?ing)?|stop (ordering|using)|competitor|not (renew|continue))\b/i },
    { kind: 'complaint', pattern: /\b(delay(ed|s)?|late deliver(y|ies)|unhappy|disappoint(ed|ing)?|poor|problem|issue|damaged|wrong|complain(t|ed)?)\b/i },
    { kind: 'expansion_interest', pattern: /\b(additional|more|extra) (seats|units|licen[cs]es|orders|work)\b|\bnew (branch|location|outlet|office)\b|\bquote for\b|\bexpand(ing)?\b/i },
    { kind: 'praise', pattern: /\b(thanks|thank you|excellent|great (job|work)|happy with|love)\b/i }
];

/** Every signal kind a message shows, in priority order (rules, not an LLM). */
const SIGNAL_DETAIL = {
    churn_intent: 'mentioned switching suppliers or cancelling',
    complaint: 'complained',
    praise: 'praised the work',
    expansion_interest: 'asked about buying more'
};

export function classifyMessage(text = '') {
    return SIGNAL_RULES.filter((rule) => rule.pattern.test(String(text))).map((rule) => rule.kind);
}

const invoiceDate = (inv) => inv.createdAt || inv.created_at || inv.date || inv.issue_date || null;
const daysBetween = (later, earlier) => Math.floor((later.getTime() - earlier.getTime()) / DAY_MS);
const sum = (values) => values.reduce((acc, v) => acc.plus(v || 0), toDecimal(0));
const round2 = (d) => Number(toDecimal(d).toDecimalPlaces(2).toString());
const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const coefficientOfVariation = (values) => {
    if (values.length < 2) return null;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    if (mean === 0) return null;
    const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance) / mean;
};
const frequencyForInterval = (days) => {
    if (days >= 6 && days <= 8) return 'weekly';
    if (days >= 25 && days <= 35) return 'monthly';
    if (days >= 80 && days <= 100) return 'quarterly';
    return null;
};
const isoDate = (d) => d.toISOString().slice(0, 10);

/**
 * @param {object} data   { customers, invoices, items, products, payments, recurring, messages }
 * @param {object} opts   { now: Date, currency: string, sources: [] }
 */
export function analyzeGrowth(data = {}, { now = clockNow(), currency = 'INR', sources = [] } = {}) {
    const customers = data.customers || [];
    const graph = buildKnowledgeGraph({
        customers,
        invoices: data.invoices || [],
        items: data.items || [],
        products: data.products || [],
        messages: data.messages || []
    });

    const issued = (data.invoices || [])
        .filter((inv) => resolveDocumentStatus(inv) === 'issued' && invoiceDate(inv))
        .map((inv) => ({ inv, date: new Date(invoiceDate(inv)), amount: getInvoiceAmounts(inv).totalAmount }))
        .filter((row) => row.date.getTime() <= now.getTime());

    // ── Run rate (billed) ────────────────────────────────────────────────────
    const ageOf = (date) => daysBetween(now, date);
    const billedLast = sum(issued.filter((r) => ageOf(r.date) < WINDOW_DAYS).map((r) => r.amount));
    const billedPrior = sum(issued.filter((r) => ageOf(r.date) >= WINDOW_DAYS && ageOf(r.date) < 2 * WINDOW_DAYS).map((r) => r.amount));
    const collectedLast = sum((data.payments || [])
        .filter((p) => String(p.status || 'completed').toLowerCase() === 'completed')
        .filter((p) => p.date && ageOf(new Date(p.date)) >= 0 && ageOf(new Date(p.date)) < WINDOW_DAYS)
        .map((p) => Number(p.amount || 0)));

    const runRate = {
        windowDays: WINDOW_DAYS,
        billedLast90: round2(billedLast),
        billedPrior90: round2(billedPrior),
        annualizedBilled: round2(billedLast.mul(4)),
        monthlyBilled: round2(billedLast.div(3)),
        trendPct: billedPrior.isZero() ? null : round2(billedLast.minus(billedPrior).div(billedPrior).mul(100)),
        collectedLast90: round2(collectedLast),
        annualizedCollected: round2(collectedLast.mul(4)),
        basis: 'Issued invoices (drafts and voids excluded) dated in the last 90 days, times 4.'
    };

    // ── Per-customer profile ─────────────────────────────────────────────────
    const byCustomer = new Map();
    for (const row of issued) {
        const id = row.inv.customer_id;
        if (!id) continue;
        if (!byCustomer.has(id)) byCustomer.set(id, []);
        byCustomer.get(id).push(row);
    }

    const recurringActive = new Set((data.recurring || []).filter((r) => r.is_active !== false).map((r) => r.customer_id));
    const profiles = [];

    for (const customer of customers) {
        const rows = (byCustomer.get(customer.id) || []).sort((a, b) => a.date - b.date);
        const node = graph.node(`customer:${customer.id}`);
        const messages = node ? graph.outNeighbors(node.id, EDGE.SENT).map((n) => n.props) : [];
        const recentSignals = messages
            .filter((m) => m.ageDays <= SIGNAL_LOOKBACK_DAYS)
            .flatMap((m) => classifyMessage(m.text).map((kind) => ({
                kind,
                source: m.source,
                channel: m.channel,
                ageDays: m.ageDays,
                messageId: m.id,
                excerpt: String(m.text || '').slice(0, 160)
            })));

        if (rows.length === 0 && recentSignals.length === 0) continue;

        const amounts = rows.map((r) => r.amount);
        const intervals = rows.slice(1).map((r, i) => (r.date - rows[i].date) / DAY_MS);
        const avgInterval = intervals.length
            ? Math.round(intervals.reduce((a, b) => a + b, 0) / intervals.length)
            : CUSTOMER_HEALTH.DEFAULT_AVG_INTERVAL_DAYS;
        const last = rows.length ? rows[rows.length - 1].date : null;
        const daysSinceLastOrder = last ? daysBetween(now, last) : null;

        const overdue = rows.filter((r) => resolveInvoiceStatus(r.inv) === 'overdue');
        const overdueAmount = round2(sum(overdue.map((r) => getInvoiceAmounts(r.inv).balanceDue)));

        // Same base formula as analytics.service (customer intelligence).
        const drivers = [];
        let base = 0;
        if (last) {
            base = Math.min(100, Math.round((daysSinceLastOrder / (avgInterval * 3)) * 100));
            drivers.push({ kind: 'recency', points: base, detail: `${daysSinceLastOrder} days since last order vs a ${avgInterval}-day usual interval` });
            if (overdue.length > 0) {
                const before = base;
                base = Math.min(100, base + 25);
                drivers.push({ kind: 'overdue', points: base - before, detail: `${overdue.length} overdue invoice(s)` });
            }
        }

        let risk = base;
        const seenKinds = new Set();
        for (const s of recentSignals) {
            if (seenKinds.has(s.kind) || !SIGNAL_RISK[s.kind]) continue;
            seenKinds.add(s.kind);
            const before = risk;
            risk = Math.max(0, Math.min(100, risk + SIGNAL_RISK[s.kind]));
            drivers.push({ kind: s.kind, points: risk - before, detail: `${SIGNAL_DETAIL[s.kind]} (${s.channel}, ${s.ageDays} days ago)`, messageId: s.messageId });
        }

        const annualValue = round2(sum(rows.filter((r) => ageOf(r.date) < 365).map((r) => r.amount)));
        const lifetimeRevenue = round2(sum(amounts));

        profiles.push({
            customerId: customer.id,
            name: customer.name,
            orders: rows.length,
            lifetimeRevenue,
            annualValue,
            lastOrderDate: last ? isoDate(last) : null,
            daysSinceLastOrder,
            avgIntervalDays: avgInterval,
            overdueCount: overdue.length,
            overdueAmount,
            churnRiskBase: base,
            churnRisk: risk,
            revenueAtRisk: round2(toDecimal(annualValue).mul(risk).div(100)),
            drivers,
            signals: recentSignals,
            segment: risk >= CUSTOMER_HEALTH.CRITICAL_RISK_THRESHOLD ? 'lapsing'
                : risk >= CUSTOMER_HEALTH.MODERATE_RISK_THRESHOLD ? 'at_risk' : 'healthy',
            _amounts: amounts,
            _intervals: intervals,
            _last: last
        });
    }

    // ── Revenue at risk ──────────────────────────────────────────────────────
    const risky = profiles.filter((p) => p.segment !== 'healthy' && p.annualValue > 0)
        .sort((a, b) => b.revenueAtRisk - a.revenueAtRisk);
    const revenueAtRisk = {
        total: round2(sum(risky.map((p) => p.revenueAtRisk))),
        customerCount: risky.length,
        basis: 'Each customer\'s billing over the last 365 days times their churn risk (%).'
    };

    // ── Concentration ────────────────────────────────────────────────────────
    const byValue = profiles.filter((p) => p.annualValue > 0).sort((a, b) => b.annualValue - a.annualValue);
    const total365 = sum(byValue.map((p) => p.annualValue));
    const top3 = byValue.slice(0, 3);
    const concentration = {
        billedLast365: round2(total365),
        top3: top3.map((p) => ({ customerId: p.customerId, name: p.name, annualValue: p.annualValue })),
        top3SharePct: total365.isZero() ? null : round2(sum(top3.map((p) => p.annualValue)).div(total365).mul(100)),
        activeCustomers: byValue.length
    };

    // ── Expansion gaps (2-hop on the graph) ──────────────────────────────────
    const expansion = [];
    for (const p of profiles) {
        if (p.segment === 'lapsing') continue;
        const nodeId = `customer:${p.customerId}`;
        const owned = new Set(graph.outNeighbors(nodeId, EDGE.BOUGHT).map((n) => n.id));
        const interest = p.signals.find((s) => s.kind === 'expansion_interest');
        if (owned.size === 0 && !interest) continue;
        const lookalikes = graph.lookalikes(nodeId);
        const counts = new Map();
        for (const { customer } of lookalikes) {
            for (const product of graph.outNeighbors(customer.id, EDGE.BOUGHT)) {
                if (owned.has(product.id)) continue;
                if (!counts.has(product.id)) counts.set(product.id, { product: product.label, buyers: [] });
                counts.get(product.id).buyers.push(customer.label);
            }
        }
        const best = [...counts.values()].filter((c) => c.buyers.length >= MIN_LOOKALIKES)
            .sort((a, b) => b.buyers.length - a.buyers.length)[0];
        if (best || interest) {
            expansion.push({
                customerId: p.customerId,
                name: p.name,
                product: best?.product || null,
                lookalikeBuyers: best?.buyers || [],
                lookalikeCount: lookalikes.length,
                interestSignal: interest ? { channel: interest.channel, ageDays: interest.ageDays, excerpt: interest.excerpt } : null
            });
        }
    }

    // ── Recurring-revenue candidates ─────────────────────────────────────────
    const recurringCandidates = [];
    for (const p of profiles) {
        if (p.orders < 3 || recurringActive.has(p.customerId) || p.segment === 'lapsing') continue;
        const intervalCv = coefficientOfVariation(p._intervals);
        const amountCv = coefficientOfVariation(p._amounts);
        const frequency = frequencyForInterval(p.avgIntervalDays);
        if (frequency === null || intervalCv === null || intervalCv > 0.3 || amountCv === null || amountCv > 0.25) continue;
        const next = new Date(p._last.getTime() + p.avgIntervalDays * DAY_MS);
        const nextDueDate = next.getTime() > now.getTime() ? next : new Date(now.getTime() + 7 * DAY_MS);
        recurringCandidates.push({
            customerId: p.customerId,
            name: p.name,
            orders: p.orders,
            frequency,
            avgIntervalDays: p.avgIntervalDays,
            typicalAmount: round2(median(p._amounts)),
            nextDueDate: isoDate(nextDueDate)
        });
    }

    const clean = profiles.map(({ _amounts, _intervals, _last, ...rest }) => rest)
        .sort((a, b) => b.revenueAtRisk - a.revenueAtRisk || b.annualValue - a.annualValue);

    const result = {
        asOf: isoDate(now),
        currency,
        runRate,
        revenueAtRisk,
        concentration,
        atRisk: clean.filter((p) => p.segment === 'at_risk'),
        lapsing: clean.filter((p) => p.segment === 'lapsing'),
        expansion,
        recurringCandidates,
        customers: clean,
        graph: graph.stats(),
        sources
    };
    // The live graph rides along non-enumerable: available to the brain view,
    // invisible to JSON (tool results, traces) and to deep-equality tests.
    Object.defineProperty(result, 'knowledgeGraph', { value: graph, enumerable: false });
    return result;
}

export { NODE };
