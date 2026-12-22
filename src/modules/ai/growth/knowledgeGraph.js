/**
 * Business knowledge graph for the growth agent.
 *
 * Built in memory per request from the connectors' rows (no new tables).
 * Nodes are typed (customer, invoice, product, message); edges are typed:
 *
 *   customer ─BILLED→ invoice ─CONTAINS→ product
 *   customer ─BOUGHT→ product            (derived: invoice + line items)
 *   customer ─SENT→ message              (from mock WhatsApp / email connectors)
 *
 * The graph earns its keep on multi-hop questions that are awkward as one SQL
 * query over sources with different shapes, e.g. "customers who buy what Acme
 * buys, and what else they buy" (customer → product ← customer → product).
 * All functions are pure: same rows in, same graph out.
 */

export const NODE = Object.freeze({ CUSTOMER: 'customer', INVOICE: 'invoice', PRODUCT: 'product', MESSAGE: 'message' });
export const EDGE = Object.freeze({ BILLED: 'BILLED', CONTAINS: 'CONTAINS', BOUGHT: 'BOUGHT', SENT: 'SENT' });

const normaliseKey = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

export class KnowledgeGraph {
    constructor() {
        this.nodes = new Map();          // id → { id, type, label, props }
        this.out = new Map();            // id → [{ to, type, props }]
        this.in = new Map();             // id → [{ from, type, props }]
        this.edgeKeys = new Set();       // dedupe "from|type|to"
    }

    addNode(id, type, label, props = {}) {
        if (!this.nodes.has(id)) this.nodes.set(id, { id, type, label, props });
        return this.nodes.get(id);
    }

    addEdge(from, type, to, props = {}) {
        const key = `${from}|${type}|${to}`;
        if (this.edgeKeys.has(key)) return;
        this.edgeKeys.add(key);
        if (!this.out.has(from)) this.out.set(from, []);
        if (!this.in.has(to)) this.in.set(to, []);
        this.out.get(from).push({ to, type, props });
        this.in.get(to).push({ from, type, props });
    }

    node(id) { return this.nodes.get(id) || null; }

    nodesOfType(type) {
        return [...this.nodes.values()].filter((n) => n.type === type);
    }

    /** Targets of outgoing edges of `type`. */
    outNeighbors(id, type) {
        return (this.out.get(id) || []).filter((e) => !type || e.type === type).map((e) => this.nodes.get(e.to)).filter(Boolean);
    }

    /** Sources of incoming edges of `type`. */
    inNeighbors(id, type) {
        return (this.in.get(id) || []).filter((e) => !type || e.type === type).map((e) => this.nodes.get(e.from)).filter(Boolean);
    }

    /**
     * Customers who share at least one product with `customerId`
     * (customer -BOUGHT→ product ←BOUGHT- other customer), with the shared products.
     */
    lookalikes(customerId) {
        const shared = new Map();
        for (const product of this.outNeighbors(customerId, EDGE.BOUGHT)) {
            for (const other of this.inNeighbors(product.id, EDGE.BOUGHT)) {
                if (other.id === customerId) continue;
                if (!shared.has(other.id)) shared.set(other.id, { customer: other, sharedProducts: [] });
                shared.get(other.id).sharedProducts.push(product.label);
            }
        }
        return [...shared.values()];
    }

    stats() {
        const nodes = {};
        const edges = {};
        for (const n of this.nodes.values()) nodes[n.type] = (nodes[n.type] || 0) + 1;
        for (const list of this.out.values()) for (const e of list) edges[e.type] = (edges[e.type] || 0) + 1;
        return { nodes, edges };
    }
}

/** Product identity for a line item: its product id if linked, else its normalised description. */
export function productKeyForItem(item = {}) {
    const productId = item.productId || item.product_id;
    if (productId) return `product:${productId}`;
    const description = normaliseKey(item.description);
    return description ? `product:desc:${description}` : null;
}

/**
 * Build the graph from connector rows.
 * @param {object} data { customers, invoices, items, products, messages }
 *   `messages` already carry `customerId` (matched by the connector).
 */
export function buildKnowledgeGraph({ customers = [], invoices = [], items = [], products = [], messages = [] } = {}) {
    const graph = new KnowledgeGraph();
    const productNames = new Map(products.map((p) => [`product:${p.id}`, p.name]));

    for (const c of customers) graph.addNode(`customer:${c.id}`, NODE.CUSTOMER, c.name, { customerId: c.id });

    const itemsByInvoice = new Map();
    for (const item of items) {
        const invoiceId = item.invoiceId || item.invoice_id;
        if (!invoiceId) continue;
        if (!itemsByInvoice.has(invoiceId)) itemsByInvoice.set(invoiceId, []);
        itemsByInvoice.get(invoiceId).push(item);
    }

    for (const inv of invoices) {
        const customerNode = inv.customer_id ? `customer:${inv.customer_id}` : null;
        if (!customerNode || !graph.node(customerNode)) continue;
        const invoiceNode = `invoice:${inv.id}`;
        graph.addNode(invoiceNode, NODE.INVOICE, inv.invoiceNumber || inv.invoice_number || inv.id, { invoiceId: inv.id });
        graph.addEdge(customerNode, EDGE.BILLED, invoiceNode);

        for (const item of itemsByInvoice.get(inv.id) || []) {
            const key = productKeyForItem(item);
            if (!key) continue;
            const label = productNames.get(key) || String(item.description || '').trim() || key;
            graph.addNode(key, NODE.PRODUCT, label, {});
            graph.addEdge(invoiceNode, EDGE.CONTAINS, key);
            graph.addEdge(customerNode, EDGE.BOUGHT, key);
        }
    }

    for (const m of messages) {
        if (!m.customerId || !graph.node(`customer:${m.customerId}`)) continue;
        const messageNode = `message:${m.id}`;
        graph.addNode(messageNode, NODE.MESSAGE, m.channel, { ...m });
        graph.addEdge(`customer:${m.customerId}`, EDGE.SENT, messageNode);
    }

    return graph;
}
