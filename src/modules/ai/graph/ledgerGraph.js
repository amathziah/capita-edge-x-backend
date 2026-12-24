/**
 * Ledger → knowledge graph (pure; no database access).
 *
 * Ontology
 *   business        the organization (home state for GST: intra vs inter-state)
 *   customer        buyer; LOCATED_IN city; BILLED invoices; BOUGHT products; PAID payments
 *   invoice         ISSUED_IN month; CONTAINS products; SUPPLIED_TO state (place of supply)
 *   product         IN_CATEGORY product_category; SUPPLIED_BY vendor
 *   payment         SETTLES invoice; RECEIVED_IN month
 *   vendor          expenses are PAID_TO it
 *   expense         IN_CATEGORY expense_category; INCURRED_IN month
 *   filing          a GST/TDS/income-tax task; OF_TYPE filing_type; DUE_IN month
 *   recurring       a recurring invoice schedule; customer HAS_SCHEDULE
 *   city, state     city IN_STATE state
 *   month           time dimension, 'month:YYYY-MM'
 *   message         (optional) customer messages; customer SENT message
 *
 * Only stable facts go on nodes. Anything that depends on today's date
 * (overdue, days late so far, churn risk) is computed when the graph is read
 * with the org clock, so a cached graph never goes stale just because a day passed.
 *
 * Keys are readable and stable ('vendor:acme traders', 'month:2026-11'),
 * so tools and citations can refer to the same entity across rebuilds.
 */

export const KG_BUILDER_VERSION = 'ledger-v1';

export const KG_NODE = Object.freeze({
    BUSINESS: 'business', CUSTOMER: 'customer', INVOICE: 'invoice', PRODUCT: 'product',
    PRODUCT_CATEGORY: 'product_category', PAYMENT: 'payment', VENDOR: 'vendor', EXPENSE: 'expense',
    EXPENSE_CATEGORY: 'expense_category', FILING: 'filing', FILING_TYPE: 'filing_type',
    RECURRING: 'recurring', CITY: 'city', STATE: 'state', MONTH: 'month', MESSAGE: 'message'
});

export const KG_EDGE = Object.freeze({
    LOCATED_IN: 'LOCATED_IN', IN_STATE: 'IN_STATE', BILLED: 'BILLED', BOUGHT: 'BOUGHT', CONTAINS: 'CONTAINS',
    SUPPLIED_TO: 'SUPPLIED_TO', ISSUED_IN: 'ISSUED_IN', IN_CATEGORY: 'IN_CATEGORY', SUPPLIED_BY: 'SUPPLIED_BY',
    PAID: 'PAID', SETTLES: 'SETTLES', RECEIVED_IN: 'RECEIVED_IN', PAID_TO: 'PAID_TO', INCURRED_IN: 'INCURRED_IN',
    OF_TYPE: 'OF_TYPE', DUE_IN: 'DUE_IN', HAS_SCHEDULE: 'HAS_SCHEDULE', SENT: 'SENT'
});

/** Hub types: many edges, little meaning on their own. Path search does not walk through them. */
export const KG_HUB_TYPES = Object.freeze([KG_NODE.MONTH, KG_NODE.STATE, KG_NODE.CITY, KG_NODE.PRODUCT_CATEGORY,
    KG_NODE.EXPENSE_CATEGORY, KG_NODE.FILING_TYPE, KG_NODE.BUSINESS]);

const slug = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const title = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const day = (v) => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};
const monthOf = (v) => (day(v) ? day(v).slice(0, 7) : null);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const pick = (row, ...names) => {
    for (const n of names) if (row?.[n] !== undefined && row?.[n] !== null && row?.[n] !== '') return row[n];
    return null;
};
/** Drop null/undefined so the props hash ignores missing fields. */
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));

export class LedgerGraph {
    constructor() {
        this.nodes = new Map();   // key → { key, type, label, props }
        this.edges = new Map();   // 'src|TYPE|dst' → { src, type, dst, props }
    }

    node(key, type, label, props = {}) {
        const existing = this.nodes.get(key);
        if (existing) {
            Object.assign(existing.props, clean(props));
            return existing;
        }
        const n = { key, type, label: title(label) || key, props: clean(props) };
        this.nodes.set(key, n);
        return n;
    }

    edge(src, type, dst, props = {}) {
        if (!src || !dst || !this.nodes.has(src) || !this.nodes.has(dst)) return null;
        const k = `${src}|${type}|${dst}`;
        const existing = this.edges.get(k);
        if (existing) return existing;
        const e = { src, type, dst, props: clean(props) };
        this.edges.set(k, e);
        return e;
    }

    stats() {
        const nodes = {};
        const edges = {};
        for (const n of this.nodes.values()) nodes[n.type] = (nodes[n.type] || 0) + 1;
        for (const e of this.edges.values()) edges[e.type] = (edges[e.type] || 0) + 1;
        return { nodeCount: this.nodes.size, edgeCount: this.edges.size, nodes, edges };
    }
}

function month(g, value) {
    const ym = monthOf(value);
    if (!ym) return null;
    return g.node(`month:${ym}`, KG_NODE.MONTH, monthLabel(ym), { month: ym }).key;
}

function place(g, { city, state, country }) {
    const st = title(state);
    const ct = title(city);
    const stateKey = st ? g.node(`state:${slug(st)}`, KG_NODE.STATE, st, { country: title(country) || null }).key : null;
    if (!ct) return { stateKey, cityKey: null };
    const cityKey = g.node(`city:${slug(ct)}${st ? `|${slug(st)}` : ''}`, KG_NODE.CITY, ct, { state: st || null }).key;
    if (stateKey) g.edge(cityKey, KG_EDGE.IN_STATE, stateKey);
    return { stateKey, cityKey };
}

/** Product key for an invoice line: linked product id, else its normalised description. */
export function productKey(item = {}) {
    const id = pick(item, 'productId', 'product_id');
    if (id) return `product:${id}`;
    const d = slug(item.description);
    return d ? `product:desc:${d}` : null;
}

/**
 * Filing type from a compliance task: 'GSTR-3B', 'TDS deposit', '24Q', ...
 * Uses the task type and the first recognised form name in the description.
 */
export function filingTypeOf(task = {}) {
    const text = `${task.type || ''} ${task.description || ''}`;
    const form = text.match(/\b(GSTR-?\d[A-Z]?|GSTR-?9C?|CMP-08|ITR-?\d|24Q|26Q|27Q|26QB|Form 16A?)\b/i);
    if (form) return form[1].toUpperCase().replace(/^GSTR(\d)/, 'GSTR-$1').replace(/^ITR(\d)/, 'ITR-$1');
    if (/advance tax/i.test(text)) return 'Advance tax';
    if (/tds/i.test(text) && /deposit|challan|pay/i.test(text)) return 'TDS deposit';
    return title(task.type) || 'Other filing';
}

/**
 * Build the graph.
 * @param {object} data { organization, config, customers, invoices, items, products, payments,
 *                        expenses, compliance, recurring, messages }
 */
export function buildLedgerGraph(data = {}) {
    const g = new LedgerGraph();
    const {
        organization = null, config = null, customers = [], invoices = [], items = [], products = [],
        payments = [], expenses = [], compliance = [], recurring = [], messages = []
    } = data;

    // Business.
    if (organization) {
        const biz = g.node('business', KG_NODE.BUSINESS, config?.business_name || organization.name, {
            organizationId: organization.id, gstin: config?.gstin, currency: config?.currency,
            gstRegistered: config?.is_gst_registered, businessType: config?.business_type
        });
        const { stateKey, cityKey } = place(g, { city: config?.city, state: config?.state, country: 'India' });
        if (cityKey) g.edge(biz.key, KG_EDGE.LOCATED_IN, cityKey);
        else if (stateKey) g.edge(biz.key, KG_EDGE.LOCATED_IN, stateKey);
    }

    // Customers.
    for (const c of customers) {
        const key = `customer:${c.id}`;
        g.node(key, KG_NODE.CUSTOMER, c.name, {
            customerId: c.id, gstin: c.gstin, country: c.country, since: day(pick(c, 'createdAt', 'created_at'))
        });
        const { stateKey, cityKey } = place(g, c);
        if (cityKey) g.edge(key, KG_EDGE.LOCATED_IN, cityKey);
        else if (stateKey) g.edge(key, KG_EDGE.LOCATED_IN, stateKey);
    }

    // Products and their categories / vendors.
    for (const p of products) {
        const key = `product:${p.id}`;
        g.node(key, KG_NODE.PRODUCT, p.name, {
            productId: p.id, sku: p.sku, price: p.price != null ? round2(p.price) : null, unit: p.unit,
            hsn: pick(p, 'hsn_code', 'sac_code'), taxRate: p.tax_rate, itemType: p.item_type
        });
        if (title(p.category)) {
            const cat = g.node(`product_category:${slug(p.category)}`, KG_NODE.PRODUCT_CATEGORY, p.category);
            g.edge(key, KG_EDGE.IN_CATEGORY, cat.key);
        }
        if (title(p.vendor)) {
            const v = g.node(`vendor:${slug(p.vendor)}`, KG_NODE.VENDOR, p.vendor);
            g.edge(key, KG_EDGE.SUPPLIED_BY, v.key);
        }
    }

    // Invoices, lines and customer→product aggregates.
    const itemsByInvoice = new Map();
    for (const it of items) {
        const id = pick(it, 'invoiceId', 'invoice_id');
        if (!id) continue;
        if (!itemsByInvoice.has(id)) itemsByInvoice.set(id, []);
        itemsByInvoice.get(id).push(it);
    }
    const bought = new Map();   // 'customerKey|productKey' → { invoices:Set, quantity, amount, first, last }
    for (const inv of invoices) {
        const custKey = pick(inv, 'customer_id', 'customerId') ? `customer:${pick(inv, 'customer_id', 'customerId')}` : null;
        const key = `invoice:${inv.id}`;
        const date = day(inv.date);
        const total = Number(pick(inv, 'net_receivable', 'total') || 0);
        const paid = Number(pick(inv, 'amount_paid') || 0);
        const status = String(inv.status || 'draft').toLowerCase();
        g.node(key, KG_NODE.INVOICE, pick(inv, 'invoiceNumber', 'invoice_number') || inv.id, {
            invoiceId: inv.id, number: pick(inv, 'invoiceNumber', 'invoice_number'), date, dueDate: day(pick(inv, 'dueDate', 'due_date')),
            total: round2(total), taxable: round2(inv.subtotal), gst: round2(inv.taxAmount ?? inv.tax_amount),
            amountPaid: round2(paid), balanceDue: round2(Math.max(total - paid, 0)),
            documentStatus: ['draft', 'void'].includes(status) ? status : 'issued',
            gstType: inv.gst_type, placeOfSupply: inv.place_of_supply
        });
        if (custKey && g.nodes.has(custKey)) g.edge(custKey, KG_EDGE.BILLED, key, { date });
        const m = month(g, date);
        if (m) g.edge(key, KG_EDGE.ISSUED_IN, m);
        if (title(inv.place_of_supply)) {
            const st = g.node(`state:${slug(inv.place_of_supply)}`, KG_NODE.STATE, inv.place_of_supply);
            g.edge(key, KG_EDGE.SUPPLIED_TO, st.key, { gstType: inv.gst_type });
        }

        for (const it of itemsByInvoice.get(inv.id) || []) {
            const pk = productKey(it);
            if (!pk) continue;
            if (!g.nodes.has(pk)) g.node(pk, KG_NODE.PRODUCT, it.description || pk, { hsn: pick(it, 'hsn_code', 'hsn_sac_code', 'sac_code') });
            const qty = Number(it.quantity || 0);
            const amount = Number(pick(it, 'taxable_value') ?? qty * Number(it.price || 0));
            const line = g.edge(key, KG_EDGE.CONTAINS, pk, { quantity: 0, amount: 0 });
            if (line) {
                line.props.quantity = round2(line.props.quantity + qty);
                line.props.amount = round2(line.props.amount + amount);
            }
            if (custKey && g.nodes.has(custKey)) {
                const bk = `${custKey}|${pk}`;
                const agg = bought.get(bk) || { invoices: new Set(), quantity: 0, amount: 0, first: date, last: date };
                agg.invoices.add(inv.id);
                agg.quantity += qty;
                agg.amount += amount;
                if (date && (!agg.first || date < agg.first)) agg.first = date;
                if (date && (!agg.last || date > agg.last)) agg.last = date;
                bought.set(bk, agg);
            }
        }
    }
    for (const [bk, agg] of bought) {
        const [custKey, pk] = [bk.slice(0, bk.indexOf('|')), bk.slice(bk.indexOf('|') + 1)];
        g.edge(custKey, KG_EDGE.BOUGHT, pk, {
            invoices: agg.invoices.size, quantity: round2(agg.quantity), amount: round2(agg.amount), firstDate: agg.first, lastDate: agg.last
        });
    }

    // Payments.
    const invoiceCustomer = new Map(invoices.map((i) => [i.id, pick(i, 'customer_id', 'customerId')]));
    for (const p of payments) {
        const key = `payment:${p.id}`;
        const invId = pick(p, 'invoiceId', 'invoice_id');
        const date = day(p.date);
        g.node(key, KG_NODE.PAYMENT, `Payment ${p.reference_number || String(p.id).slice(0, 8)}`, {
            paymentId: p.id, amount: round2(p.amount), date, method: pick(p, 'payment_mode', 'method'),
            status: p.status, daysLate: p.days_late, reference: p.reference_number
        });
        if (invId) g.edge(key, KG_EDGE.SETTLES, `invoice:${invId}`, { amount: round2(p.amount) });
        const custId = pick(p, 'customer_id') || invoiceCustomer.get(invId);
        if (custId) g.edge(`customer:${custId}`, KG_EDGE.PAID, key, { date });
        const m = month(g, date);
        if (m) g.edge(key, KG_EDGE.RECEIVED_IN, m);
    }

    // Expenses → vendors, categories, months.
    for (const e of expenses) {
        const key = `expense:${e.id}`;
        const date = day(e.date);
        g.node(key, KG_NODE.EXPENSE, e.description || `Expense ${String(e.id).slice(0, 8)}`, {
            expenseId: e.id, amount: round2(e.amount), gst: round2(e.gst_amount), itcEligible: e.is_itc_eligible,
            date, paymentMode: e.payment_mode, reference: e.reference_number
        });
        if (title(e.vendor_name)) {
            const v = g.node(`vendor:${slug(e.vendor_name)}`, KG_NODE.VENDOR, e.vendor_name);
            g.edge(key, KG_EDGE.PAID_TO, v.key, { amount: round2(e.amount), date });
        }
        if (title(e.category)) {
            const c = g.node(`expense_category:${slug(e.category)}`, KG_NODE.EXPENSE_CATEGORY, e.category);
            g.edge(key, KG_EDGE.IN_CATEGORY, c.key);
        }
        const m = month(g, date);
        if (m) g.edge(key, KG_EDGE.INCURRED_IN, m);
    }

    // Compliance filings.
    for (const t of compliance) {
        const key = `filing:${t.id}`;
        const ft = filingTypeOf(t);
        g.node(key, KG_NODE.FILING, title(t.description).slice(0, 140) || ft, {
            taskId: t.id, kind: t.type, form: ft, dueDate: day(t.due_date), status: t.status, priority: t.priority,
            completedAt: t.status === 'completed' ? day(t.updated_at) : null
        });
        const type = g.node(`filing_type:${slug(ft)}`, KG_NODE.FILING_TYPE, ft, { kind: t.type });
        g.edge(key, KG_EDGE.OF_TYPE, type.key);
        const m = month(g, t.due_date);
        if (m) g.edge(key, KG_EDGE.DUE_IN, m);
    }

    // Recurring schedules.
    for (const r of recurring) {
        const key = `recurring:${r.id}`;
        g.node(key, KG_NODE.RECURRING, `Recurring ${r.frequency || ''} invoice`.replace(/\s+/g, ' '), {
            scheduleId: r.id, frequency: r.frequency, nextDue: day(r.next_due_date), active: r.is_active, autoSend: r.auto_send
        });
        if (r.customer_id) g.edge(`customer:${r.customer_id}`, KG_EDGE.HAS_SCHEDULE, key);
    }

    // Messages (optional connector).
    for (const msg of messages) {
        if (!msg.customerId || !g.nodes.has(`customer:${msg.customerId}`)) continue;
        const key = `message:${msg.id}`;
        g.node(key, KG_NODE.MESSAGE, msg.channel || 'message', { channel: msg.channel, date: day(msg.date), source: msg.source, text: String(msg.text || '').slice(0, 500) });
        g.edge(`customer:${msg.customerId}`, KG_EDGE.SENT, key, { date: day(msg.date) });
    }

    return g;
}
