/**
 * Querying the ledger knowledge graph (see store.js: built in memory, cached per org).
 *
 *   searchEntities   question / name → nodes (full-text on labels + exact-name scoring + month/invoice parsing)
 *   neighborhood     k-hop subgraph through the kg_neighborhood SQL function
 *   findPath         shortest connection between two entities (bidirectional BFS, hubs not walked through)
 *   describeEntity   a node plus code-computed facts from its 1-hop neighbours
 *
 * Facts that depend on today's date (overdue, days overdue) are computed here
 * with the org clock, never stored.
 */
import { getGraphStore } from './store.js';
import { clockNow } from '../../../core/clock/orgClock.js';
import { KG_NODE, KG_EDGE, KG_HUB_TYPES } from './ledgerGraph.js';

const LINKABLE = [KG_NODE.CUSTOMER, KG_NODE.VENDOR, KG_NODE.PRODUCT, KG_NODE.STATE, KG_NODE.CITY, KG_NODE.FILING_TYPE,
    KG_NODE.EXPENSE_CATEGORY, KG_NODE.PRODUCT_CATEGORY, KG_NODE.BUSINESS];
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'with', 'what', 'which', 'who', 'how', 'is', 'are', 'was',
    'did', 'do', 'does', 'we', 'i', 'my', 'our', 'me', 'us', 'from', 'by', 'at', 'this', 'that', 'much', 'many', 'all', 'show', 'tell', 'about',
    'customer', 'customers', 'vendor', 'vendors', 'product', 'products', 'invoice', 'invoices', 'month', 'paid', 'pay', 'spent', 'spend', 'buy',
    'bought', 'sell', 'sold', 'between', 'connected', 'related', 'link', 'graph']);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\u0900-\u097f]+/g, ' ').trim();
const tokens = (s) => norm(s).split(' ').filter((t) => t.length > 1 && !STOP.has(t));
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const daysBetween = (a, b) => Math.floor((new Date(b).getTime() - new Date(a).getTime()) / 86400000);
const today = () => clockNow().toISOString().slice(0, 10);

export function moneyFormatter(currency = 'INR') {
    const cur = String(currency || 'INR').toUpperCase();
    const fmt = new Intl.NumberFormat(cur === 'INR' ? 'en-IN' : 'en-GB', { style: 'currency', currency: cur, maximumFractionDigits: 0 });
    return (n) => fmt.format(Math.round(Number(n || 0)));
}

/** 'Nov 2026', 'November 2026', '2026-11', '11/2026' → 'month:2026-11' keys. */
export function monthKeysIn(text) {
    const out = new Set();
    const s = String(text || '').toLowerCase();
    for (const m of s.matchAll(/\b(20\d\d)-(0[1-9]|1[0-2])\b/g)) out.add(`month:${m[1]}-${m[2]}`);
    for (const m of s.matchAll(/\b(0?[1-9]|1[0-2])\/(20\d\d)\b/g)) out.add(`month:${m[2]}-${m[1].padStart(2, '0')}`);
    for (const m of s.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(20\d\d)\b/g)) {
        out.add(`month:${m[2]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}`);
    }
    return [...out];
}

/**
 * Score a candidate node against the question: a full label inside the question
 * scores 1 (longer labels win ties); otherwise the share of label tokens present.
 */
export function scoreLabel(question, label) {
    const q = ` ${norm(question)} `;
    const l = norm(label);
    if (!l) return 0;
    if (q.includes(` ${l} `)) return 1 + Math.min(l.length, 60) / 1000;
    const lt = l.split(' ').filter((t) => t.length > 1 && !STOP.has(t));
    if (!lt.length) return 0;
    const qt = new Set(tokens(question));
    // An identifier (3+ digits) in the label that the question repeats is as good as the full name: "Customer 12853 · Bengaluru".
    if (lt.some((t) => /^\d{3,}$/.test(t) && qt.has(t))) return 1 + Math.min(l.length, 60) / 2000;
    const hit = lt.filter((t) => qt.has(t)).length;
    return hit / lt.length * (lt.length === 1 ? 0.7 : 0.9);
}

const S = async (store) => store || getGraphStore();

export async function graphState(orgId, store = null) {
    return (await S(store)).state(orgId);
}

export async function getNodes(orgId, keys, store = null) {
    return (await S(store)).getNodes(orgId, keys);
}

/** Edges touching any of `keys` (both directions). */
export async function edgesOf(orgId, keys, store = null, opts = {}) {
    return (await S(store)).edgesOf(orgId, keys, opts);
}

/** Entities mentioned in a question. */
export async function searchEntities(orgId, question, { store = null, limit = 5, types = LINKABLE } = {}) {
    store = await S(store);
    const q = String(question || '');
    const found = new Map();
    const add = (n, score, via) => {
        const prev = found.get(n.node_key);
        if (!prev || prev.score < score) found.set(n.node_key, { key: n.node_key, type: n.type, label: n.label, score, via });
    };

    const months = monthKeysIn(q);
    if (months.length) for (const n of (await store.getNodes(orgId, months)).values()) add(n, 1.05, 'month');

    const invNums = [...q.matchAll(/\b[A-Z]{2,6}[-/]?\d{2,}(?:[-/]\d+)*\b/g)].map((m) => m[0]);
    for (const num of invNums.slice(0, 3)) {
        for (const n of await store.findByLabel(orgId, KG_NODE.INVOICE, num)) add(n, 1.1, 'invoice_number');
    }

    const toks = tokens(q);
    if (toks.length) {
        for (const n of await store.search(orgId, { tokens: toks.slice(0, 12), types, limit: 200 })) {
            const s = scoreLabel(q, n.label);
            if (s >= 0.6) add(n, s, s >= 1 ? 'exact' : 'partial');
        }
    }

    let list = [...found.values()];
    // A full name beats a shorter name contained in it, and exact matches drop partial ones.
    const exact = list.filter((e) => e.score >= 1);
    if (exact.length) {
        const labels = exact.map((e) => norm(e.label));
        list = exact.filter((e) => !labels.some((o) => o !== norm(e.label) && o.includes(norm(e.label))));
    }
    return list.sort((a, b) => b.score - a.score || b.label.length - a.label.length).slice(0, limit);
}

/** k-hop subgraph around `keys`. */
export async function neighborhood(orgId, keys, { depth = 1, edgeTypes = null, limit = 400, store = null } = {}) {
    store = await S(store);
    const data = await store.neighborhood(orgId, keys, { depth, edgeTypes, limit });
    const nodeKeys = (data || []).map((r) => r.node_key);
    const [nodes, edges] = await Promise.all([store.getNodes(orgId, nodeKeys), store.edgesOf(orgId, nodeKeys, { types: edgeTypes })]);
    const inside = new Set(nodeKeys);
    return {
        nodes: (data || []).map((r) => ({ ...nodes.get(r.node_key), depth: r.depth })).filter((n) => n.node_key),
        edges: edges.filter((e) => inside.has(e.src_key) && inside.has(e.dst_key))
    };
}

/**
 * Shortest connection between two nodes (≤ maxDepth hops). Bidirectional BFS
 * with one batched edge query per level; hub nodes (months, states, categories)
 * are not expanded unless they are an endpoint.
 */
export async function findPath(orgId, fromKey, toKey, { maxDepth = 4, store = null, edgesFn = null } = {}) {
    if (fromKey === toKey) return { found: true, path: [fromKey], edges: [] };
    store = await S(store);
    if (store.shortestPath && !edgesFn) return store.shortestPath(orgId, fromKey, toKey, { maxDepth });
    const fetchEdges = edgesFn || ((keys) => store.edgesOf(orgId, keys, { limit: 5000 }));
    const isHub = (k) => KG_HUB_TYPES.includes(k.split(':')[0]) && k !== fromKey && k !== toKey;
    const parents = [new Map([[fromKey, null]]), new Map([[toKey, null]])];
    let frontiers = [[fromKey], [toKey]];
    for (let depth = 0; depth < maxDepth; depth++) {
        const side = frontiers[0].length <= frontiers[1].length ? 0 : 1;
        const expand = frontiers[side].filter((k) => !isHub(k));
        if (!expand.length) break;
        const edges = await fetchEdges(expand);
        const next = [];
        for (const e of edges) {
            for (const [a, b] of [[e.src_key, e.dst_key], [e.dst_key, e.src_key]]) {
                if (!expand.includes(a) || parents[side].has(b) || isHub(b)) continue;   // hubs are neither walked through nor met at
                parents[side].set(b, { via: a, edge: e });
                next.push(b);
                if (parents[1 - side].has(b)) return assemble(b, parents);
            }
        }
        frontiers[side] = next;
        if (!next.length) break;
    }
    return { found: false, path: [], edges: [] };
}

function assemble(meet, [fromParents, toParents]) {
    const left = [];
    const edges = [];
    for (let k = meet; k; k = fromParents.get(k)?.via) {
        left.unshift(k);
        const p = fromParents.get(k);
        if (p) edges.unshift(p.edge);
    }
    for (let k = meet; toParents.get(k); ) {
        const p = toParents.get(k);
        edges.push(p.edge);
        left.push(p.via);
        k = p.via;
    }
    return { found: true, path: left, edges };
}

/** "Customer A —BOUGHT→ Product X ←BOUGHT— Customer B" */
export function pathSentence(path, edges, labels) {
    if (!path.length) return '';
    let s = labels.get(path[0]) || path[0];
    for (let i = 1; i < path.length; i++) {
        const e = edges[i - 1];
        const forward = e.src_key === path[i - 1];
        s += forward ? ` —${e.type}→ ` : ` ←${e.type}— `;
        s += labels.get(path[i]) || path[i];
    }
    return s;
}

const sum = (xs, f) => round2(xs.reduce((s, x) => s + Number(f(x) || 0), 0));
const top = (map, n = 5) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

function invoiceOpen(inv) {
    const p = inv.props || {};
    if (p.documentStatus !== 'issued' || !(Number(p.balanceDue) > 0)) return { open: false, overdueDays: 0 };
    const due = p.dueDate || p.date;
    const t = today();
    return { open: true, overdueDays: due && due < t ? daysBetween(due, t) : 0 };
}

/**
 * A node and code-computed facts about it. `facts` are short sentences safe to
 * show or cite; `data` carries the same numbers as values.
 */
export async function describeEntity(orgId, key, { store = null, money = null } = {}) {
    const db = await S(store);
    const nodes0 = await getNodes(orgId, [key, 'business'], db);
    const node = nodes0.get(key);
    if (!node) return null;
    const fmt = money || moneyFormatter(nodes0.get('business')?.props?.currency || 'INR');
    const edges = await edgesOf(orgId, [key], db);
    const nbrKeys = edges.map((e) => (e.src_key === key ? e.dst_key : e.src_key));
    const nbrs = await getNodes(orgId, nbrKeys, db);
    const out = (type) => edges.filter((e) => e.src_key === key && e.type === type).map((e) => ({ edge: e, node: nbrs.get(e.dst_key) })).filter((x) => x.node);
    const inn = (type) => edges.filter((e) => e.dst_key === key && e.type === type).map((e) => ({ edge: e, node: nbrs.get(e.src_key) })).filter((x) => x.node);
    const facts = [];
    const data = {};
    const L = node.label;

    switch (node.type) {
    case KG_NODE.CUSTOMER: {
        const invs = out(KG_EDGE.BILLED).map((x) => x.node).filter((n) => n.props.documentStatus === 'issued');
        const open = invs.map((n) => ({ n, ...invoiceOpen(n) })).filter((x) => x.open);
        const overdue = open.filter((x) => x.overdueDays > 0);
        const bought = out(KG_EDGE.BOUGHT).sort((a, b) => b.edge.props.amount - a.edge.props.amount);
        const pays = out(KG_EDGE.PAID).map((x) => x.node);
        const late = pays.map((p) => Number(p.props.daysLate)).filter(Number.isFinite);
        const loc = out(KG_EDGE.LOCATED_IN).map((x) => x.node.label)[0];
        Object.assign(data, { invoices: invs.length, billed: sum(invs, (n) => n.props.total), openBalance: sum(open, (x) => x.n.props.balanceDue),
            overdueBalance: sum(overdue, (x) => x.n.props.balanceDue), overdueInvoices: overdue.length, payments: pays.length, location: loc || null });
        facts.push(`${L}${loc ? ` (${loc})` : ''}: ${invs.length} issued invoice(s) totalling ${fmt(data.billed)}; ${pays.length} payment(s).`);
        if (open.length) facts.push(`${L} has ${fmt(data.openBalance)} open across ${open.length} invoice(s)${overdue.length ? `, ${fmt(data.overdueBalance)} overdue (oldest ${Math.max(...overdue.map((x) => x.overdueDays))} days)` : ''}.`);
        if (late.length) facts.push(`${L} pays on average ${Math.round(late.reduce((s, x) => s + x, 0) / late.length)} day(s) after the due date.`);
        if (bought.length) facts.push(`${L} buys most: ${bought.slice(0, 4).map((x) => `${x.node.label} (${fmt(x.edge.props.amount)})`).join('; ')}.`);
        const sched = out(KG_EDGE.HAS_SCHEDULE).filter((x) => x.node.props.active);
        if (sched.length) facts.push(`${L} has ${sched.length} active recurring invoice schedule(s).`);
        break;
    }
    case KG_NODE.VENDOR: {
        const exps = inn(KG_EDGE.PAID_TO);
        const cats = new Map();
        const catEdges = await edgesOf(orgId, exps.map((x) => x.node.node_key), db, { types: [KG_EDGE.IN_CATEGORY] });
        const catNodes = await getNodes(orgId, catEdges.map((e) => e.dst_key), db);
        const expCat = new Map(catEdges.map((e) => [e.src_key, catNodes.get(e.dst_key)?.label]));
        for (const x of exps) { const c = expCat.get(x.node.node_key) || 'Uncategorised'; cats.set(c, (cats.get(c) || 0) + Number(x.node.props.amount || 0)); }
        const dates = exps.map((x) => x.node.props.date).filter(Boolean).sort();
        const supplies = inn(KG_EDGE.SUPPLIED_BY).map((x) => x.node.label);
        Object.assign(data, { expenses: exps.length, spent: sum(exps, (x) => x.node.props.amount), gst: sum(exps, (x) => x.node.props.gst),
            firstDate: dates[0] || null, lastDate: dates.at(-1) || null, categories: Object.fromEntries(cats), productsSupplied: supplies.length });
        facts.push(`${L}: ${exps.length} expense(s) totalling ${fmt(data.spent)}${data.gst ? ` (GST ${fmt(data.gst)})` : ''}${dates.length ? `, from ${dates[0]} to ${dates.at(-1)}` : ''}.`);
        if (cats.size) facts.push(`Spending with ${L} by category: ${top(cats).map(([c, v]) => `${c} ${fmt(v)}`).join('; ')}.`);
        if (supplies.length) facts.push(`${L} supplies ${supplies.length} product(s): ${supplies.slice(0, 5).join(', ')}.`);
        break;
    }
    case KG_NODE.PRODUCT: {
        const buyers = inn(KG_EDGE.BOUGHT).sort((a, b) => b.edge.props.amount - a.edge.props.amount);
        const cat = out(KG_EDGE.IN_CATEGORY)[0]?.node.label;
        const vendor = out(KG_EDGE.SUPPLIED_BY)[0]?.node.label;
        Object.assign(data, { buyers: buyers.length, revenue: sum(buyers, (x) => x.edge.props.amount), quantity: sum(buyers, (x) => x.edge.props.quantity), category: cat || null, vendor: vendor || null });
        facts.push(`${L}: bought by ${buyers.length} customer(s), ${data.quantity} unit(s), ${fmt(data.revenue)} before tax${cat ? `; category ${cat}` : ''}${vendor ? `; supplied by ${vendor}` : ''}.`);
        if (buyers.length) facts.push(`Biggest buyers of ${L}: ${buyers.slice(0, 4).map((x) => `${x.node.label} (${fmt(x.edge.props.amount)})`).join('; ')}.`);
        break;
    }
    case KG_NODE.INVOICE: {
        const p = node.props;
        const cust = inn(KG_EDGE.BILLED)[0]?.node.label;
        const lines = out(KG_EDGE.CONTAINS);
        const pays = inn(KG_EDGE.SETTLES);
        const st = invoiceOpen(node);
        Object.assign(data, { customer: cust || null, total: p.total, balanceDue: p.balanceDue, dueDate: p.dueDate, overdueDays: st.overdueDays, lines: lines.length, payments: pays.length });
        facts.push(`Invoice ${L}${cust ? ` to ${cust}` : ''}, dated ${p.date}, due ${p.dueDate}: total ${fmt(p.total)}, paid ${fmt(p.amountPaid)}, balance ${fmt(p.balanceDue)}${st.overdueDays ? `, ${st.overdueDays} days overdue` : ''}.`);
        if (lines.length) facts.push(`${L} contains ${lines.length} line(s): ${lines.sort((a, b) => b.edge.props.amount - a.edge.props.amount).slice(0, 4).map((x) => `${x.node.label} ×${x.edge.props.quantity}`).join('; ')}.`);
        if (p.placeOfSupply) facts.push(`${L}: place of supply ${p.placeOfSupply}${p.gstType ? ` (${p.gstType})` : ''}; GST ${fmt(p.gst)}.`);
        break;
    }
    case KG_NODE.STATE:
    case KG_NODE.CITY: {
        const located = inn(KG_EDGE.LOCATED_IN).filter((x) => x.node.type === KG_NODE.CUSTOMER);
        const cities = inn(KG_EDGE.IN_STATE).map((x) => x.node);
        const supplied = inn(KG_EDGE.SUPPLIED_TO).map((x) => x.node).filter((n) => n.props.documentStatus === 'issued');
        Object.assign(data, { customersDirect: located.length, cities: cities.length, invoicesSupplied: supplied.length, suppliedValue: sum(supplied, (n) => n.props.total) });
        if (node.type === KG_NODE.STATE && cities.length) {
            const cityCust = await edgesOf(orgId, cities.map((c) => c.node_key), db, { types: [KG_EDGE.LOCATED_IN] });
            data.customers = cityCust.filter((e) => e.src_key.startsWith('customer:')).length + located.length;
            facts.push(`${L}: ${data.customers} customer(s) across ${cities.length} city/cities (${cities.slice(0, 5).map((c) => c.label).join(', ')}).`);
        } else {
            data.customers = located.length;
            facts.push(`${L}: ${located.length} customer(s)${located.length ? ` (${located.slice(0, 5).map((x) => x.node.label).join(', ')})` : ''}.`);
        }
        if (supplied.length) {
            const types = new Map();
            for (const n of supplied) types.set(n.props.gstType || 'unknown', (types.get(n.props.gstType || 'unknown') || 0) + 1);
            facts.push(`${supplied.length} invoice(s) worth ${fmt(data.suppliedValue)} have ${L} as place of supply (${[...types].map(([t, c]) => `${c} ${t}`).join(', ')}).`);
        }
        break;
    }
    case KG_NODE.MONTH: {
        const invs = inn(KG_EDGE.ISSUED_IN).map((x) => x.node).filter((n) => n.props.documentStatus === 'issued');
        const pays = inn(KG_EDGE.RECEIVED_IN).map((x) => x.node);
        const exps = inn(KG_EDGE.INCURRED_IN).map((x) => x.node);
        const fil = inn(KG_EDGE.DUE_IN).map((x) => x.node);
        Object.assign(data, { invoiced: sum(invs, (n) => n.props.total), invoices: invs.length, collected: sum(pays, (n) => n.props.amount), payments: pays.length,
            spent: sum(exps, (n) => n.props.amount), expenses: exps.length, filingsDue: fil.length, filingsOpen: fil.filter((f) => f.props.status !== 'completed').length });
        facts.push(`${L}: invoiced ${fmt(data.invoiced)} (${invs.length}), collected ${fmt(data.collected)} (${pays.length} payments), spent ${fmt(data.spent)} (${exps.length} expenses).`);
        if (fil.length) facts.push(`${fil.length} filing(s) due in ${L}: ${fil.slice(0, 6).map((f) => `${f.props.form} ${f.props.dueDate} ${f.props.status}`).join('; ')}.`);
        break;
    }
    case KG_NODE.FILING_TYPE: {
        const fil = inn(KG_EDGE.OF_TYPE).map((x) => x.node).sort((a, b) => String(b.props.dueDate).localeCompare(String(a.props.dueDate)));
        const t = today();
        const late = fil.filter((f) => f.props.status !== 'completed' && f.props.dueDate && f.props.dueDate < t);
        Object.assign(data, { filings: fil.length, completed: fil.filter((f) => f.props.status === 'completed').length, overdue: late.length });
        facts.push(`${L}: ${fil.length} filing(s), ${data.completed} completed, ${late.length} overdue.`);
        if (fil.length) facts.push(`Latest ${L} filings: ${fil.slice(0, 4).map((f) => `due ${f.props.dueDate} (${f.props.status})`).join('; ')}.`);
        break;
    }
    case KG_NODE.FILING: {
        const p = node.props;
        const late = p.status !== 'completed' && p.dueDate && p.dueDate < today() ? daysBetween(p.dueDate, today()) : 0;
        Object.assign(data, { form: p.form, dueDate: p.dueDate, status: p.status, overdueDays: late });
        facts.push(`${L}: ${p.form}, due ${p.dueDate}, ${p.status}${late ? `, ${late} days overdue` : ''}.`);
        break;
    }
    case KG_NODE.EXPENSE_CATEGORY:
    case KG_NODE.PRODUCT_CATEGORY: {
        const members = inn(KG_EDGE.IN_CATEGORY).map((x) => x.node);
        if (node.type === KG_NODE.EXPENSE_CATEGORY) {
            const vend = await edgesOf(orgId, members.map((m) => m.node_key), db, { types: [KG_EDGE.PAID_TO] });
            const vNodes = await getNodes(orgId, vend.map((e) => e.dst_key), db);
            const byV = new Map();
            for (const e of vend) byV.set(vNodes.get(e.dst_key)?.label || e.dst_key, (byV.get(vNodes.get(e.dst_key)?.label || e.dst_key) || 0) + Number(e.props.amount || 0));
            Object.assign(data, { expenses: members.length, spent: sum(members, (m) => m.props.amount) });
            facts.push(`${L}: ${members.length} expense(s) totalling ${fmt(data.spent)}.`);
            if (byV.size) facts.push(`Top vendors for ${L}: ${top(byV, 4).map(([v, a]) => `${v} ${fmt(a)}`).join('; ')}.`);
        } else {
            data.products = members.length;
            facts.push(`${L}: ${members.length} product(s), e.g. ${members.slice(0, 5).map((m) => m.label).join(', ')}.`);
        }
        break;
    }
    default: {
        facts.push(`${L} (${node.type}).`);
    }
    }
    return { key, type: node.type, label: L, props: node.props, data, facts, degree: edges.length };
}

/**
 * One call for the agent: link entities in `entity`, describe them, and when
 * `relatedTo` is given, find how the two connect.
 */
export async function exploreKnowledgeGraph(orgId, { entity = '', relatedTo = null, limit = 3, store = null } = {}) {
    const db = await S(store);
    const state = await graphState(orgId, db);
    if (!state || !state.node_count) return { available: false, reason: 'The ledger has no records to build a knowledge graph from yet.' };
    const resolve = async (text) => (/^[a-z_]+:/.test(String(text)) ? [{ key: String(text), via: 'key' }] : searchEntities(orgId, text, { store: db, limit }));
    const first = await resolve(entity);
    const base = { available: true, builtAt: state.built_at, nodeCount: state.node_count, edgeCount: state.edge_count };
    if (!first.length) {
        const known = await db.listLabels(orgId, [KG_NODE.VENDOR, KG_NODE.EXPENSE_CATEGORY, KG_NODE.PRODUCT_CATEGORY, KG_NODE.FILING_TYPE, KG_NODE.STATE, KG_NODE.CITY]);
        return { ...base, entities: [], note: 'No entity in the knowledge graph matches that name. Retry with one of the known names below (e.g. a category instead of a synonym).', known };
    }

    if (relatedTo) {
        const second = await resolve(relatedTo);
        if (!second.length) return { ...base, entities: [await describeEntity(orgId, first[0].key, { store: db })].filter(Boolean), note: `Nothing matches "${relatedTo}".` };
        const path = await findPath(orgId, first[0].key, second[0].key, { store: db });
        const labels = new Map([...(await getNodes(orgId, path.path, db)).values()].map((n) => [n.node_key, `${n.label} (${n.type})`]));
        const ends = (await Promise.all([describeEntity(orgId, first[0].key, { store: db }), describeEntity(orgId, second[0].key, { store: db })])).filter(Boolean);
        return {
            ...base,
            entities: ends,
            path: path.found ? { hops: path.path.length - 1, nodes: path.path, sentence: pathSentence(path.path, path.edges, labels) } : null,
            note: path.found ? null : 'No connection within 4 hops (months, states and categories are not walked through).'
        };
    }
    const described = (await Promise.all(first.slice(0, limit).map((e) => describeEntity(orgId, e.key, { store: db })))).filter(Boolean);
    return { ...base, entities: described };
}
