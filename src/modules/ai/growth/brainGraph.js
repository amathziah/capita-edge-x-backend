/**
 * "Company brain": a view-ready projection of the growth knowledge graph.
 *
 * The raw graph has one node per invoice, which drowns a picture in noise.
 * This projection keeps what a person can read at a glance:
 *
 *   business ── customer ─BOUGHT(weight = invoices)→ product
 *                   │  └─OPPORTUNITY (dashed)→ product   (2-hop expansion gap)
 *                   └─SENT→ signal                      (classified message)
 *
 * Every number comes from the same analysis the growth agent uses, so the
 * picture and the plan never disagree. Pure: same analysis in, same graph out.
 */
import { EDGE, NODE } from './knowledgeGraph.js';
import { classifyMessage } from './growthAnalysis.js';

export const BRAIN_CUSTOMER_LIMIT = 40;
export const BRAIN_PRODUCT_LIMIT = 30;

const SEGMENT_ORDER = { lapsing: 0, at_risk: 1, healthy: 2 };

export function buildBrainGraph(analysis, { customerLimit = BRAIN_CUSTOMER_LIMIT, productLimit = BRAIN_PRODUCT_LIMIT } = {}) {
    const graph = analysis?.knowledgeGraph;
    const nodes = [];
    const edges = [];
    const empty = {
        asOf: analysis?.asOf || null,
        currency: analysis?.currency || 'INR',
        nodes, edges,
        stats: { customers: 0, products: 0, invoices: 0, signals: 0, opportunities: 0 },
        hidden: { customers: 0, products: 0 },
        runRate: analysis?.runRate || null,
        revenueAtRisk: analysis?.revenueAtRisk ?? 0,
        sources: analysis?.sources || []
    };
    if (!graph) return empty;

    // Customers worth seeing first: the ones that need attention, then the biggest.
    const profiles = [...(analysis.customers || [])].sort((a, b) =>
        (SEGMENT_ORDER[a.segment] ?? 3) - (SEGMENT_ORDER[b.segment] ?? 3) || (b.annualValue || 0) - (a.annualValue || 0));
    const shown = profiles.slice(0, customerLimit);

    nodes.push({ id: 'business', type: 'business', label: 'Your business' });

    // Products bought by the shown customers, with the invoice count per customer.
    const productBuyers = new Map(); // productId → Set(customerNodeId)
    const boughtWeights = [];        // { customerNode, productId, invoices }
    for (const p of shown) {
        const customerNode = `customer:${p.customerId}`;
        const counts = new Map();
        for (const invoice of graph.outNeighbors(customerNode, EDGE.BILLED)) {
            for (const product of graph.outNeighbors(invoice.id, EDGE.CONTAINS)) {
                counts.set(product.id, (counts.get(product.id) || 0) + 1);
            }
        }
        for (const [productId, invoices] of counts) {
            if (!productBuyers.has(productId)) productBuyers.set(productId, new Set());
            productBuyers.get(productId).add(customerNode);
            boughtWeights.push({ customerNode, productId, invoices });
        }
    }

    // Expansion gaps point at products by label; make sure their targets are kept.
    const productIdByLabel = new Map(graph.nodesOfType(NODE.PRODUCT).map((n) => [n.label, n.id]));
    const shownIds = new Set(shown.map((p) => p.customerId));
    const opportunities = (analysis.expansion || [])
        .filter((e) => e.product && shownIds.has(e.customerId) && productIdByLabel.has(e.product))
        .map((e) => ({ ...e, productId: productIdByLabel.get(e.product) }));
    const mustKeep = new Set(opportunities.map((o) => o.productId));

    const rankedProducts = [...productBuyers.entries()]
        .sort((a, b) => Number(mustKeep.has(b[0])) - Number(mustKeep.has(a[0])) || b[1].size - a[1].size);
    for (const productId of mustKeep) if (!productBuyers.has(productId)) rankedProducts.push([productId, new Set()]);
    const keptProducts = new Set(rankedProducts.slice(0, Math.max(productLimit, mustKeep.size)).map(([id]) => id));

    let invoiceCount = 0;
    for (const p of shown) {
        const customerNode = `customer:${p.customerId}`;
        const invoices = graph.outNeighbors(customerNode, EDGE.BILLED).length;
        invoiceCount += invoices;
        nodes.push({
            id: customerNode,
            type: 'customer',
            label: p.name,
            segment: p.segment,
            churnRisk: p.churnRisk,
            annualValue: p.annualValue,
            revenueAtRisk: p.revenueAtRisk,
            orders: p.orders,
            invoices,
            lastOrderDate: p.lastOrderDate,
            daysSinceLastOrder: p.daysSinceLastOrder,
            avgIntervalDays: p.avgIntervalDays,
            drivers: (p.drivers || []).map((d) => d.detail)
        });
        edges.push({ source: 'business', target: customerNode, type: 'CUSTOMER_OF', weight: 1 });

        for (const message of graph.outNeighbors(customerNode, EDGE.SENT)) {
            const m = message.props || {};
            const kinds = classifyMessage(m.text);
            nodes.push({
                id: message.id,
                type: 'signal',
                label: kinds[0] ? kinds[0].replace(/_/g, ' ') : 'message',
                kinds,
                channel: m.channel,
                source: m.source,
                ageDays: m.ageDays,
                excerpt: String(m.text || '').slice(0, 220)
            });
            edges.push({ source: customerNode, target: message.id, type: 'SENT', weight: 1 });
        }
    }

    for (const productId of keptProducts) {
        const product = graph.node(productId);
        if (!product) continue;
        nodes.push({ id: productId, type: 'product', label: product.label, buyers: productBuyers.get(productId)?.size || 0 });
    }
    for (const w of boughtWeights) {
        if (keptProducts.has(w.productId)) edges.push({ source: w.customerNode, target: w.productId, type: 'BOUGHT', weight: w.invoices });
    }
    for (const o of opportunities) {
        edges.push({
            source: `customer:${o.customerId}`,
            target: o.productId,
            type: 'OPPORTUNITY',
            weight: 1,
            reason: o.lookalikeBuyers.length
                ? `${o.lookalikeBuyers.length} similar customers buy this`
                : 'Customer asked about buying more'
        });
    }

    return {
        ...empty,
        nodes,
        edges,
        stats: {
            customers: shown.length,
            products: keptProducts.size,
            invoices: invoiceCount,
            signals: nodes.filter((n) => n.type === 'signal').length,
            opportunities: opportunities.length
        },
        hidden: {
            customers: Math.max(0, profiles.length - shown.length),
            products: Math.max(0, productBuyers.size - [...keptProducts].filter((id) => productBuyers.has(id)).length)
        }
    };
}
