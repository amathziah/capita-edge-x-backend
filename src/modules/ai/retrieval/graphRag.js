/**
 * GraphRAG over the business knowledge graph (customers, invoices, products,
 * messages; see growth/knowledgeGraph.js).
 *
 * Two query modes, after Microsoft's GraphRAG (Edge et al., 2024) and the
 * dual-level keys of LightRAG (Guo et al., 2024):
 *
 *   local   entity-linked: find the customers / products / invoices a question
 *           names, expand their neighbourhood (k hops: what they buy, who
 *           else buys it, what is bought together, overdue, churn drivers)
 *           and return it as numbered facts.
 *   global  corpus-level: communities of customers who buy alike (weighted
 *           label propagation on the customer–product graph), each with a
 *           code-written report (members, value, risk, signature products).
 *           Questions about "segments", "groups", "overall" are answered from
 *           the most relevant community reports (map) and an overall summary.
 *
 * Everything is computed in code from the ledger: every number in a fact is
 * exact, so the grounding checker can trace it. Pure functions; no I/O.
 */
import { EDGE, NODE } from '../growth/knowledgeGraph.js';

const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const toks = (s) => norm(s).split(' ').filter((t) => t.length >= 3);
const STOP = new Set(['the', 'and', 'for', 'with', 'customer', 'customers', 'what', 'who', 'which', 'does', 'buy', 'buys', 'bought', 'how', 'much', 'many', 'their', 'they', 'this', 'that', 'from', 'about', 'are', 'our', 'set', 'pack', 'bag', 'small', 'large']);
const GLOBAL_CUES = /\b(segments?|groups?|clusters?|communit(y|ies)|types? of customers|kinds? of customers|overall|across|portfolio|themes?|patterns?|main customers|customer base|big picture|whole business|everyone|all customers)\b/i;

/** Find graph entities a question mentions. Returns [{ id, type, label, score, via }] best first. */
export function linkEntities(query, graph, { limit = 6 } = {}) {
    const q = norm(query);
    const qTokens = new Set(toks(query).filter((t) => !STOP.has(t)));
    const found = new Map();
    const add = (node, score, via) => {
        const prev = found.get(node.id);
        if (!prev || prev.score < score) found.set(node.id, { id: node.id, type: node.type, label: node.label, score, via });
    };
    const ids = new Set(String(query).match(/\b\d{4,}\b/g) || []);
    for (const node of graph.nodes.values()) {
        if (node.type === NODE.MESSAGE) continue;
        const label = norm(node.label);
        if (!label) continue;
        if (label.length >= 4 && q.includes(label)) { add(node, 1, 'exact'); continue; }
        if (node.type === NODE.INVOICE) {
            const digits = label.replace(/\D/g, '');
            if (digits.length >= 4 && ids.has(digits)) add(node, 0.95, 'invoice number');
            continue;
        }
        if (node.type === NODE.CUSTOMER) {
            // "customer 12853" or a distinctive name token.
            const digits = (label.match(/\b\d{4,}\b/) || [])[0];
            if (digits && ids.has(digits)) { add(node, 0.95, 'customer id'); continue; }
        }
        const lt = toks(node.label).filter((t) => !STOP.has(t));
        if (!lt.length || !qTokens.size) continue;
        const hit = lt.filter((t) => qTokens.has(t)).length;
        const cover = hit / lt.length;
        if (hit >= 2 && cover >= 0.5) add(node, 0.5 + 0.4 * cover, 'name overlap');
        else if (hit === 1 && lt.length === 1 && lt[0].length >= 5) add(node, 0.55, 'name token');
    }
    let list = [...found.values()];
    const exact = list.filter((e) => e.via === 'exact');
    if (exact.length) {
        // "White Hanging Heart T-light Holder" wins over "Heart T-light Holder" inside it;
        // fuzzy matches of the same type are dropped when an exact one exists.
        const exactLabels = exact.map((e) => norm(e.label));
        const exactTypes = new Set(exact.map((e) => e.type));
        list = list.filter((e) => (e.via === 'exact'
            ? !exactLabels.some((other) => other !== norm(e.label) && other.includes(norm(e.label)))
            : !exactTypes.has(e.type)));
    }
    return list.sort((a, b) => b.score - a.score || b.label.length - a.label.length || a.label.localeCompare(b.label)).slice(0, limit);
}

export function wantsGlobal(query) {
    return GLOBAL_CUES.test(String(query || ''));
}

/** Products in the same invoices as `productId` (co-purchase), with counts. */
function coPurchased(graph, productId, limit = 5) {
    const counts = new Map();
    for (const inv of graph.inNeighbors(productId, EDGE.CONTAINS)) {
        for (const other of graph.outNeighbors(inv.id, EDGE.CONTAINS)) {
            if (other.id === productId) continue;
            counts.set(other.id, { label: other.label, count: (counts.get(other.id)?.count || 0) + 1 });
        }
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, limit);
}

/** How often each customer bought each product (number of invoices containing it). */
function purchaseCounts(graph, customerId) {
    const counts = new Map();
    for (const inv of graph.outNeighbors(customerId, EDGE.BILLED)) {
        for (const p of graph.outNeighbors(inv.id, EDGE.CONTAINS)) counts.set(p.id, { label: p.label, count: (counts.get(p.id)?.count || 0) + 1 });
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

const pct = (n) => `${Math.round(Number(n) || 0)}%`;

/**
 * Local search: facts about the linked entities and their neighbourhood.
 * @param profiles Map customerId → growth profile (annualValue, segment, churnRisk, ...)
 * @param money    (n) → formatted amount
 */
export function localContext(graph, seeds, { profiles = new Map(), money = (n) => String(n), maxFacts = 36 } = {}) {
    const facts = [];
    const entities = [];
    const push = (entity, text, data = {}) => { if (facts.length < maxFacts) facts.push({ entity, text, ...data }); };

    for (const seed of seeds) {
        const node = graph.node(seed.id);
        if (!node) continue;
        entities.push({ id: node.id, type: node.type, label: node.label, via: seed.via });

        if (node.type === NODE.CUSTOMER) {
            const p = profiles.get(node.props.customerId) || {};
            const invoices = graph.outNeighbors(node.id, EDGE.BILLED);
            push(node.label, `${node.label}: ${invoices.length} invoice(s); billed ${money(p.annualValue || 0)} in the last 365 days; segment ${p.segment || 'unknown'}; churn risk ${pct(p.churnRisk)}.`);
            if (p.lastOrderDate) push(node.label, `${node.label} last ordered on ${p.lastOrderDate} (${p.daysSinceLastOrder} days ago); usual gap between orders ${p.avgIntervalDays ?? 'n/a'} days.`);
            if (p.overdueAmount > 0) push(node.label, `${node.label} has ${money(p.overdueAmount)} overdue across ${p.overdueCount} invoice(s).`);
            for (const d of (p.drivers || []).slice(0, 3)) push(node.label, `Churn driver for ${node.label}: ${d.detail || d}.`);
            const bought = purchaseCounts(graph, node.id).slice(0, 6);
            if (bought.length) push(node.label, `${node.label} buys most often: ${bought.map((b) => `${b.label} (${b.count} invoice(s))`).join('; ')}.`);
            const look = graph.lookalikes(node.id).sort((a, b) => b.sharedProducts.length - a.sharedProducts.length).slice(0, 4);
            if (look.length) push(node.label, `Customers who buy like ${node.label}: ${look.map((l) => `${l.customer.label} (${l.sharedProducts.length} shared product(s))`).join('; ')}.`);
            for (const s of (p.signals || []).slice(0, 2)) push(node.label, `${node.label} wrote (${s.channel}, ${s.ageDays} days ago, read as ${s.kind}): "${String(s.excerpt || '').slice(0, 160)}"`, { untrusted: true });
        }

        if (node.type === NODE.PRODUCT) {
            const buyers = graph.inNeighbors(node.id, EDGE.BOUGHT);
            const invoices = graph.inNeighbors(node.id, EDGE.CONTAINS);
            const ranked = buyers.map((b) => ({ b, p: profiles.get(b.props.customerId) || {} }))
                .sort((x, y) => (y.p.annualValue || 0) - (x.p.annualValue || 0));
            push(node.label, `${node.label}: bought by ${buyers.length} customer(s) across ${invoices.length} invoice(s).`);
            if (ranked.length) push(node.label, `Biggest buyers of ${node.label}: ${ranked.slice(0, 5).map(({ b, p }) => `${b.label} (${money(p.annualValue || 0)} a year, ${p.segment || 'unknown'})`).join('; ')}.`);
            const atRisk = ranked.filter(({ p }) => p.segment && p.segment !== 'healthy');
            if (atRisk.length) push(node.label, `Buyers of ${node.label} who are at risk or lapsing: ${atRisk.slice(0, 5).map(({ b, p }) => `${b.label} (churn risk ${pct(p.churnRisk)})`).join('; ')}.`);
            const co = coPurchased(graph, node.id);
            if (co.length) push(node.label, `Often bought together with ${node.label}: ${co.map((c) => `${c.label} (${c.count} invoice(s))`).join('; ')}.`);
        }

        if (node.type === NODE.INVOICE) {
            const customer = graph.inNeighbors(node.id, EDGE.BILLED)[0];
            const items = graph.outNeighbors(node.id, EDGE.CONTAINS);
            push(node.label, `Invoice ${node.label} was billed to ${customer?.label || 'an unknown customer'} and contains ${items.length} product(s): ${items.slice(0, 8).map((i) => i.label).join('; ')}.`);
        }
    }
    return { entities, facts };
}

/**
 * Communities of customers who buy alike.
 *
 * 1. Similarity graph: each customer links to its k most similar customers by
 *    Jaccard similarity of the product sets (weak links below `minSimilarity`
 *    dropped). Raw "shared product" counts connect everyone in a catalogue
 *    business; normalised kNN keeps the structure.
 * 2. Louvain (Blondel et al., 2008): greedy modularity moves, then aggregate
 *    communities into super-nodes and repeat until modularity stops rising.
 *
 * Deterministic: nodes are visited in sorted id order; ties keep the move
 * that comes first. Returns arrays of customer node ids, largest first.
 */
export function detectCommunities(graph, { k = 5, minSimilarity = 0.08, resolution = 1, maxLevels = 6 } = {}) {
    const customers = graph.nodesOfType(NODE.CUSTOMER).map((n) => n.id).sort();
    const products = new Map(customers.map((id) => [id, new Set(graph.outNeighbors(id, EDGE.BOUGHT).map((p) => p.id))]));
    const sim = (a, b) => {
        const A = products.get(a); const B = products.get(b);
        if (!A.size || !B.size) return 0;
        let inter = 0;
        for (const x of A) if (B.has(x)) inter++;
        return inter / (A.size + B.size - inter);
    };
    // kNN similarity graph (symmetric).
    const W = new Map(customers.map((id) => [id, new Map()]));
    for (const a of customers) {
        const near = customers.filter((b) => b !== a).map((b) => [b, sim(a, b)]).filter(([, w]) => w >= minSimilarity)
            .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, k);
        for (const [b, w] of near) { W.get(a).set(b, w); W.get(b).set(a, w); }
    }

    // Louvain on an adjacency Map<node, Map<node, weight>>; members tracks original ids.
    let adj = W;
    let members = new Map(customers.map((id) => [id, [id]]));
    for (let level = 0; level < maxLevels; level++) {
        const nodes = [...adj.keys()].sort();
        const degree = new Map(nodes.map((n) => [n, [...adj.get(n).values()].reduce((s, w) => s + w, 0) + (adj.get(n).get(n) || 0)]));
        const m2 = [...degree.values()].reduce((s, d) => s + d, 0);
        if (!m2) break;
        const comm = new Map(nodes.map((n) => [n, n]));
        const tot = new Map(nodes.map((n) => [n, degree.get(n)]));
        let moved = true;
        let anyMove = false;
        for (let pass = 0; moved && pass < 30; pass++) {
            moved = false;
            for (const n of nodes) {
                const own = comm.get(n);
                const kn = degree.get(n);
                const links = new Map();
                for (const [nb, w] of adj.get(n)) { if (nb === n) continue; const c = comm.get(nb); links.set(c, (links.get(c) || 0) + w); }
                tot.set(own, tot.get(own) - kn);
                let best = own;
                let bestGain = (links.get(own) || 0) - resolution * tot.get(own) * kn / m2;
                for (const [c, kin] of [...links.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
                    const gain = kin - resolution * tot.get(c) * kn / m2;
                    if (gain > bestGain + 1e-12) { bestGain = gain; best = c; }
                }
                tot.set(best, (tot.get(best) || 0) + kn);
                if (best !== own) { comm.set(n, best); moved = true; anyMove = true; }
            }
        }
        if (!anyMove) break;
        // Aggregate.
        const next = new Map();
        const nextMembers = new Map();
        for (const n of nodes) {
            const c = comm.get(n);
            if (!next.has(c)) { next.set(c, new Map()); nextMembers.set(c, []); }
            nextMembers.get(c).push(...members.get(n));
        }
        for (const n of nodes) {
            const c = comm.get(n);
            for (const [nb, w] of adj.get(n)) {
                const d = comm.get(nb);
                next.get(c).set(d, (next.get(c).get(d) || 0) + w);
            }
        }
        adj = next;
        members = nextMembers;
    }
    return [...members.values()].map((list) => list.sort()).sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1));
}

/** Code-written community reports (the GraphRAG "community summaries", grounded). */
export function communityReports(graph, communities, { profiles = new Map(), money = (n) => String(n), minSize = 2 } = {}) {
    const reports = [];
    let singles = [];
    communities.forEach((members) => {
        if (members.length < minSize) { singles = singles.concat(members); return; }
        reports.push(buildReport(graph, members, profiles, money));
    });
    if (singles.length) {
        const r = buildReport(graph, singles, profiles, money);
        const title = 'Customers with distinct buying patterns';
        reports.push({ ...r, title, summary: r.summary.replace(r.title, title), distinct: true });
    }
    const totalValue = reports.reduce((s, r) => s + r.annualValue, 0) || 1;
    return reports
        .map((r, i) => ({ ...r, id: `community-${i + 1}`, sharePct: Math.round((r.annualValue / totalValue) * 100) }))
        .sort((a, b) => b.annualValue - a.annualValue);
}

function buildReport(graph, members, profiles, money) {
    const ps = members.map((id) => ({ node: graph.node(id), p: profiles.get(graph.node(id)?.props.customerId) || {} }));
    const value = ps.reduce((s, x) => s + Number(x.p.annualValue || 0), 0);
    const risk = ps.reduce((s, x) => s + Number(x.p.revenueAtRisk || 0), 0);
    const seg = ps.reduce((acc, x) => ((acc[x.p.segment || 'unknown'] = (acc[x.p.segment || 'unknown'] || 0) + 1), acc), {});
    const productBuyers = new Map();
    for (const { node } of ps) for (const prod of graph.outNeighbors(node.id, EDGE.BOUGHT)) productBuyers.set(prod.label, (productBuyers.get(prod.label) || 0) + 1);
    const signature = [...productBuyers.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
    const top = [...ps].sort((a, b) => (b.p.annualValue || 0) - (a.p.annualValue || 0)).slice(0, 4);
    const title = signature.length >= 2 ? `Buyers of ${signature[0][0]} and ${signature[1][0]}` : signature.length ? `Buyers of ${signature[0][0]}` : 'Customers';
    const segText = Object.entries(seg).map(([k, v]) => `${v} ${k.replace('_', ' ')}`).join(', ');
    return {
        title,
        size: members.length,
        annualValue: Math.round(value * 100) / 100,
        revenueAtRisk: Math.round(risk * 100) / 100,
        segments: seg,
        signatureProducts: signature.map(([label, buyers]) => ({ label, buyers })),
        topCustomers: top.map(({ node, p }) => ({ name: node.label, annualValue: p.annualValue || 0, segment: p.segment || 'unknown' })),
        summary: `${title}: ${members.length} customer(s) billing ${money(value)} a year (${segText}); ${money(risk)} of it at risk. `
            + `Signature products: ${signature.map(([l, b]) => `${l} (${b} buyer(s))`).join('; ') || 'none'}. `
            + `Largest: ${top.map(({ node, p }) => `${node.label} (${money(p.annualValue || 0)})`).join('; ')}.`,
        members: members.map((id) => graph.node(id)?.label).filter(Boolean)
    };
}

/** Global search (map step): rank community reports by relevance to the question, then value. */
export function globalContext(query, reports, { limit = 4 } = {}) {
    const q = new Set(toks(query).filter((t) => !STOP.has(t)));
    const scored = reports.map((r) => {
        const text = new Set(toks(`${r.title} ${r.summary} ${r.members.join(' ')}`));
        let hit = 0;
        for (const t of q) if (text.has(t)) hit++;
        return { r, rel: q.size ? hit / q.size : 0 };
    });
    const maxValue = Math.max(1, ...reports.map((r) => r.annualValue));
    scored.sort((a, b) => (b.rel + 0.35 * b.r.annualValue / maxValue) - (a.rel + 0.35 * a.r.annualValue / maxValue));
    return scored.slice(0, limit).map(({ r, rel }) => ({ ...r, relevance: Math.round(rel * 100) / 100 }));
}
