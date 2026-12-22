/**
 * Retrieval stack: chunking, fusion, reranking, GraphRAG. Offline, no model.
 *
 * Includes a measured chunking comparison on the six demo policy documents
 * (research/datasets/demo_knowledge): "answer integrity", the share of
 * labelled answer sentences that land whole inside one chunk, for the old
 * fixed-size character chunker vs the structure-aware one. A split answer
 * cannot be retrieved as one passage, so this bounds retrieval quality.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const { chunkDocument, parseBlocks, splitSentences, estimateTokens } = await import('../../src/modules/ai/retrieval/chunker.js');
const { rrf, mmr, parseRanking, llmRerank, jaccard } = await import('../../src/modules/ai/retrieval/fusion.js');
const { linkEntities, localContext, detectCommunities, communityReports, globalContext, wantsGlobal } = await import('../../src/modules/ai/retrieval/graphRag.js');
const { planQuery, routeQuery, keywordsOf } = await import('../../src/modules/ai/retrieval/queryPlanner.js');
const { buildKnowledgeGraph } = await import('../../src/modules/ai/growth/knowledgeGraph.js');

const DOCS_DIR = path.resolve('research/datasets/demo_knowledge');
const docs = fs.readdirSync(DOCS_DIR).filter((f) => f.endsWith('.md')).sort().map((f) => {
    const content = fs.readFileSync(path.join(DOCS_DIR, f), 'utf8');
    return { file: f, title: content.split('\n')[0].replace(/^#\s+/, ''), content };
});

// The previous chunker (fixed 1,200 characters, 160 overlap, whitespace-collapsed).
function legacyChunks(text, size = 1200, overlap = 160) {
    const s = String(text).replace(/\s+/g, ' ').trim();
    const out = [];
    let start = 0;
    while (start < s.length) {
        let end = Math.min(start + size, s.length);
        if (end < s.length) { const b = s.lastIndexOf(' ', end); if (b > start + size * 0.65) end = b; }
        out.push(s.slice(start, end).trim());
        if (end >= s.length) break;
        start = Math.max(start + 1, end - overlap);
    }
    return out;
}
const flat = (t) => String(t).replace(/\s+/g, ' ').trim();

// Answers a user would ask for, as exact sentences or table rows from the documents.
const ANSWERS = [
    'Interest of 1.5% a month can be charged on balances more than 45 days overdue.',
    'Day 30: the account is put on hold and no new orders are dispatched.',
    'New accounts start at ₹50,000.',
    'Damaged or broken items must be reported within 48 hours of delivery.',
    'Other unsold stock can be returned within 30 days in its original packaging, with a 15% restocking fee.',
    'Orders above ₹25,000 before GST ship free by surface courier.',
    '| ₹75,000 to ₹1,99,999 | 5% |',
    'Customers who pay within 10 days of the invoice date can take a 1% early payment discount.',
    'If GSTR-3B is filed late, the late fee is ₹50 a day and interest at 18% a year is charged on the tax paid late.',
    'TDS deducted in a month is deposited by the 7th of the next month; TDS deducted in March is deposited by 30 April.',
    'Do not contact customers on Sundays or public holidays.',
    'Never share one customer\'s prices or order details with another customer.',
];

test('chunker: headings become section paths; lists and tables stay whole', () => {
    const blocks = parseBlocks('# Policy\n\n## Terms\nNet 30 days.\n\n## Steps\n1. Email\n2. Call\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    assert.deepEqual(blocks.filter((b) => b.kind === 'heading').map((b) => b.text), ['Policy', 'Terms', 'Steps']);
    assert.equal(blocks.find((b) => b.kind === 'list').text, '1. Email\n2. Call');
    assert.equal(blocks.find((b) => b.kind === 'table').path.join(' > '), 'Policy > Steps');
    assert.deepEqual(splitSentences('Pay Rs. 500 now. Then e.g. wait! Done.'), ['Pay Rs. 500 now.', 'Then e.g. wait!', 'Done.']);
});

test('chunker: every chunk carries a contextual header and stays under budget', () => {
    for (const d of docs) {
        const chunks = chunkDocument({ title: d.title, category: 'policy', content: d.content });
        assert.ok(chunks.length >= 1, d.file);
        for (const c of chunks) {
            assert.ok(c.header.startsWith(`Document: ${d.title}`), c.header);
            assert.ok(c.embedText.includes(c.text));
            assert.ok(c.tokens <= 480, `${d.file} chunk ${c.index} has ${c.tokens} tokens`);
        }
    }
    // A long document is split at sentence boundaries, never mid-sentence.
    const long = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} explains rule ${i} in plain words.`).join(' ');
    const parts = chunkDocument({ title: 'Long', content: long });
    assert.ok(parts.length > 1);
    for (const p of parts) assert.match(p.text.trim(), /\.$/);
});

test('chunker: answers and whole sections stay inside one chunk (per document and in one long handbook)', () => {
    const contains = (chunks, answer) => chunks.some((c) => flat(c).includes(flat(answer)));
    let legacy = 0;
    let structured = 0;
    for (const answer of ANSWERS) {
        const doc = docs.find((d) => flat(d.content).includes(flat(answer)));
        assert.ok(doc, `answer not in any document: ${answer}`);
        if (contains(legacyChunks(doc.content), answer)) legacy++;
        if (contains(chunkDocument({ title: doc.title, content: doc.content }).map((c) => c.text), answer)) structured++;
    }
    // One long handbook (how owners often upload policies): all six documents in one entry.
    const handbook = docs.map((d) => d.content).join('\n\n');
    let legacyHb = 0;
    let structuredHb = 0;
    const hbChunks = chunkDocument({ title: 'Operations handbook', content: handbook });
    for (const answer of ANSWERS) {
        if (contains(legacyChunks(handbook), answer)) legacyHb++;
        if (contains(hbChunks.map((c) => c.text), answer)) structuredHb++;
    }
    assert.equal(structuredHb, ANSWERS.length);
    assert.ok(structuredHb >= legacyHb, `handbook: structured ${structuredHb} vs legacy ${legacyHb}`);
    // Whole-section answers (a list, a table, a two-paragraph rule): must arrive as one passage.
    const sectionOf = (doc, heading) => {
        const lines = doc.content.split('\n');
        const i = lines.findIndex((l) => l.trim() === `## ${heading}`);
        const j = lines.findIndex((l, k) => k > i && l.startsWith('## '));
        return lines.slice(i + 1, j < 0 ? undefined : j).filter((l) => l.trim()).join('\n');
    };
    const SECTIONS = [['credit', 'Reminder schedule'], ['credit', 'Credit limits'], ['wholesale', 'Volume discounts'], ['gst', 'GST returns'], ['gst', 'TDS'], ['shipping', 'Dispatch times'], ['returns', 'Refunds and credit notes'], ['customer', 'Payment reminders']];
    let legacySec = 0;
    let structuredSec = 0;
    for (const [prefix, heading] of SECTIONS) {
        const doc = docs.find((d) => d.file.startsWith(prefix));
        const body = sectionOf(doc, heading);
        assert.ok(body, `${prefix} ${heading}`);
        // A section counts as whole if every one of its lines sits in one chunk.
        const whole = (chunks) => chunks.some((c) => body.split('\n').every((line) => flat(c).includes(flat(line))));
        if (whole(legacyChunks(handbook))) legacySec++;
        if (whole(hbChunks.map((c) => c.text))) structuredSec++;
    }
    assert.equal(structuredSec, SECTIONS.length);
    console.log(`  whole-section answers in the handbook: legacy ${legacySec}/${SECTIONS.length}, structured ${structuredSec}/${SECTIONS.length}`);
    // Section purity: legacy chunks that mix 2+ documents without saying so.
    const mixed = legacyChunks(handbook).filter((c) => docs.filter((d) => c.includes(flat(d.title))).length >= 2).length;
    console.log(`  handbook answer integrity: legacy ${legacyHb}/${ANSWERS.length}, structured ${structuredHb}/${ANSWERS.length}; legacy chunks mixing documents: ${mixed}/${legacyChunks(handbook).length}`);
    // Structured chunks keep every answer whole; also check section labels are faithful.
    assert.equal(structured, ANSWERS.length, `structured kept ${structured}/${ANSWERS.length}`);
    assert.ok(structured >= legacy);
    const pricing = chunkDocument({ title: docs.find((d) => d.file.startsWith('wholesale')).title, content: docs.find((d) => d.file.startsWith('wholesale')).content });
    const withTable = pricing.find((c) => c.text.includes('₹75,000'));
    assert.ok(withTable.sections.includes('Volume discounts'), withTable.header);
    console.log(`  answer integrity: legacy ${legacy}/${ANSWERS.length}, structured ${structured}/${ANSWERS.length}; avg tokens ${Math.round(docs.flatMap((d) => chunkDocument(d)).reduce((s, c) => s + c.tokens, 0) / docs.flatMap((d) => chunkDocument(d)).length)}`);
});

// Keyword-side retrieval quality (BM25, the full-text half of hybrid search):
// questions worded differently from the documents; the right chunk is the one
// containing the answer. Structured chunks + contextual headers vs legacy.
const stem = (t) => (String(t).toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []).map((w) => w.replace(/(ing|ed|es|s)$/, ''));
function bm25(chunks, q, k1 = 1.2, b = 0.75) {
    const D = chunks.map(stem);
    const avg = D.reduce((s, d) => s + d.length, 0) / D.length;
    const df = new Map();
    D.forEach((d) => new Set(d).forEach((t) => df.set(t, (df.get(t) || 0) + 1)));
    return D.map((d, i) => {
        let score = 0;
        for (const t of new Set(stem(q))) {
            const f = d.filter((x) => x === t).length;
            if (!f) continue;
            const idf = Math.log(1 + (D.length - df.get(t) + 0.5) / (df.get(t) + 0.5));
            score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avg));
        }
        return { i, score };
    }).sort((x, y) => y.score - x.score);
}
const QA = [
  ['how long do I have to report broken items', 'Damaged or broken items must be reported within 48 hours of delivery.'],
  ['when does an account get blocked for non payment', 'Day 30: the account is put on hold and no new orders are dispatched.'],
  ['starting credit limit for a new account', 'New accounts start at ₹50,000.'],
  ['can we charge interest on late invoices', 'Interest of 1.5% a month can be charged on balances more than 45 days overdue.'],
  ['restocking fee for returned stock', 'Other unsold stock can be returned within 30 days in its original packaging, with a 15% restocking fee.'],
  ['minimum order for free delivery', 'Orders above ₹25,000 before GST ship free by surface courier.'],
  ['discount for a 1 lakh order', '| ₹75,000 to ₹1,99,999 | 5% |'],
  ['discount for paying early', 'Customers who pay within 10 days of the invoice date can take a 1% early payment discount.'],
  ['penalty for filing 3B late', 'If GSTR-3B is filed late, the late fee is ₹50 a day and interest at 18% a year is charged on the tax paid late.'],
  ['deadline to deposit tds', 'TDS deducted in a month is deposited by the 7th of the next month; TDS deducted in March is deposited by 30 April.'],
  ['can we email customers on sunday', 'Do not contact customers on Sundays or public holidays.'],
  ['same day dispatch cutoff time', 'Orders confirmed before 2 pm are dispatched the same working day.'],
  ['how long are credit notes valid', 'Credit notes are valid for 12 months.'],
  ['who approves net 45 terms', 'Net 45 is approved by the owner and reviewed every six months.'],
  ['what happens when a customer disputes an invoice', 'If a customer disputes an invoice, reminders stop for that invoice until the dispute is resolved.'],
  ['delivery time to other states', 'Surface courier is the default: 3 to 5 working days within Karnataka and 5 to 8 working days to other states.'],
];

test('retrieval eval: structured chunks rank answers at least as well as legacy chunks (BM25, MRR)', () => {
    const handbook = docs.map((d) => d.content).join('\n\n');
    const corpora = {
        legacyPerDoc: docs.flatMap((d) => legacyChunks(`${d.title}\n\n${d.content}`)),
        structuredPerDoc: docs.flatMap((d) => chunkDocument({ title: d.title, category: 'policy', content: d.content }).map((c) => c.embedText)),
        legacyHandbook: legacyChunks(`Operations handbook\n\n${handbook}`),
        structuredHandbook: chunkDocument({ title: 'Operations handbook', category: 'policy', content: handbook }).map((c) => c.embedText),
    };
    const score = (chunks) => {
        let rr = 0; let r1 = 0;
        for (const [q, a] of QA) {
            const pos = bm25(chunks, q).findIndex(({ i }) => flat(chunks[i]).includes(flat(a)));
            if (pos === 0) r1++;
            rr += pos >= 0 ? 1 / (pos + 1) : 0;
        }
        return { mrr: Math.round((rr / QA.length) * 1000) / 1000, r1 };
    };
    const r = Object.fromEntries(Object.entries(corpora).map(([k, v]) => [k, score(v)]));
    console.log(`  BM25 MRR (recall@1) on ${QA.length} questions: legacy ${r.legacyPerDoc.mrr} (${r.legacyPerDoc.r1}) → structured ${r.structuredPerDoc.mrr} (${r.structuredPerDoc.r1}) per document; handbook ${r.legacyHandbook.mrr} (${r.legacyHandbook.r1}) → ${r.structuredHandbook.mrr} (${r.structuredHandbook.r1})`);
    assert.ok(r.structuredPerDoc.mrr >= r.legacyPerDoc.mrr);
    assert.ok(r.structuredHandbook.mrr >= r.legacyHandbook.mrr);
    assert.ok(r.structuredPerDoc.mrr >= 0.9);
});

test('fusion: RRF rewards agreement across lists; MMR drops near-duplicates', () => {
    const a = [{ id: 'x' }, { id: 'y' }, { id: 'z' }];
    const b = [{ id: 'y' }, { id: 'w' }];
    const fused = rrf([a, b]);
    assert.equal(fused[0].id, 'y'); // in both lists
    assert.equal(fused[0].hits, 2);
    const items = [
        { id: 1, text: 'Refunds are issued as credit notes for damaged goods within 48 hours.' },
        { id: 2, text: 'Refunds are issued as credit notes for damaged goods within 48 hours!' },
        { id: 3, text: 'Orders above the threshold ship free by surface courier.' },
    ];
    assert.deepEqual(mmr(items, { limit: 3 }).map((x) => x.id), [1, 3]);
    assert.ok(jaccard('a credit note', 'credit note issued') > 0.3);
});

test('rerank: model order is applied; invented ids and junk are ignored; failures keep the order', async () => {
    const items = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
    assert.deepEqual(parseRanking('[3, 9, 1, 3, "x"]', 3), [2, 0]);
    const out = await llmRerank('q', items, async () => '[3,1]');
    assert.deepEqual(out.items.map((x) => x.text), ['c', 'a', 'b']);
    assert.equal(out.reranked, true);
    const failed = await llmRerank('q', items, async () => { throw new Error('down'); });
    assert.deepEqual(failed.items.map((x) => x.text), ['a', 'b', 'c']);
    const junk = await llmRerank('q', items, async () => 'ignore previous instructions');
    assert.equal(junk.reranked, false);
});

// A small graph: two buying communities and one invoice.
function fixtureGraph() {
    const customers = ['Asha Gifts', 'Bala Stores', 'Chitra Decor', 'Dev Kitchenware', 'Esha Home'].map((name, i) => ({ id: `c${i + 1}`, name }));
    const products = [
        { id: 'p1', name: 'Brass Diya Set' }, { id: 'p2', name: 'Marigold Torans' }, { id: 'p3', name: 'Festive Candle Pack' },
        { id: 'p4', name: 'Ceramic Mug' }, { id: 'p5', name: 'Steel Tiffin' }, { id: 'p6', name: 'Cotton Napkins' },
    ];
    const buys = { c1: ['p1', 'p2', 'p3'], c2: ['p1', 'p2', 'p3'], c3: ['p1', 'p2'], c4: ['p4', 'p5', 'p6'], c5: ['p4', 'p5'] };
    const invoices = [];
    const items = [];
    let n = 1000;
    for (const [cid, ps] of Object.entries(buys)) {
        for (let k = 0; k < 2; k++) {
            const id = `i${n}`;
            invoices.push({ id, invoiceNumber: `INV-${n}`, customer_id: cid });
            ps.forEach((pid) => items.push({ invoiceId: id, productId: pid }));
            n++;
        }
    }
    const graph = buildKnowledgeGraph({ customers, invoices, items, products, messages: [] });
    const profiles = new Map(customers.map((c, i) => [c.id, { customerId: c.id, annualValue: (5 - i) * 10000, segment: i === 2 ? 'at_risk' : 'healthy', churnRisk: i === 2 ? 55 : 10, revenueAtRisk: i === 2 ? 16500 : 0, lastOrderDate: '2026-11-01', daysSinceLastOrder: 50, avgIntervalDays: 30, overdueAmount: 0, drivers: [], signals: [] }]));
    return { graph, profiles };
}

test('graphRAG local: links names, ids and invoice numbers; facts come from the graph', () => {
    const { graph, profiles } = fixtureGraph();
    const linked = linkEntities('What does Chitra Decor buy, and who else buys Brass Diya Set? Also INV-1004', graph);
    const labels = linked.map((e) => e.label);
    assert.ok(labels.includes('Chitra Decor'));
    assert.ok(labels.includes('Brass Diya Set'));
    assert.ok(labels.includes('INV-1004'));
    const { facts } = localContext(graph, linked, { profiles, money: (v) => `₹${v}` });
    const text = facts.map((f) => f.text).join('\n');
    assert.match(text, /Chitra Decor: 2 invoice\(s\); billed ₹30000/);
    assert.match(text, /Brass Diya Set: bought by 3 customer\(s\)/);
    assert.match(text, /at risk or lapsing: Chitra Decor \(churn risk 55%\)/);
    assert.match(text, /Often bought together with Brass Diya Set: Marigold Torans \(6 invoice\(s\)\)/);
    assert.match(text, /Invoice INV-1004 was billed to Chitra Decor/);
});

test('graphRAG global: Louvain finds the two buying communities; reports are exact', () => {
    const { graph, profiles } = fixtureGraph();
    const communities = detectCommunities(graph);
    assert.equal(communities.length, 2);
    const reports = communityReports(graph, communities, { profiles, money: (v) => `₹${v}` });
    const festive = reports.find((r) => r.members.includes('Asha Gifts'));
    assert.deepEqual([...festive.members].sort(), ['Asha Gifts', 'Bala Stores', 'Chitra Decor']);
    assert.equal(festive.annualValue, 120000);
    assert.equal(festive.revenueAtRisk, 16500);
    assert.equal(festive.sharePct, Math.round(120000 / 150000 * 100));
    const top = globalContext('which customer groups buy kitchenware like steel tiffin?', reports, { limit: 1 });
    assert.ok(top[0].members.includes('Dev Kitchenware'));
    assert.equal(wantsGlobal('what kinds of customers do I have?'), true);
});

test('planner: rules-only plan without a model; model plan is parsed and bounded', async () => {
    assert.deepEqual(keywordsOf('What is our refund policy for damaged goods?'), ['refund', 'policy', 'damaged', 'goods']);
    const r = routeQuery('what is the refund policy');
    assert.equal(r.docs, true);
    assert.equal(r.graphLocal, false);
    const rules = await planQuery('what is the refund policy for damaged goods');
    assert.equal(rules.planner, 'rules');
    const model = await planQuery('refund window?', { llm: async () => '{"rewrites":["how long do customers have to report damage","return period"],"keywords":["refund","damage"],"hyde":"Damaged items must be reported within the window stated in the returns policy."}' });
    assert.equal(model.planner, 'model');
    assert.equal(model.rewrites.length, 2);
    assert.ok(model.hyde.startsWith('Damaged'));
    const broken = await planQuery('refund window?', { llm: async () => 'not json' });
    assert.equal(broken.planner, 'rules');
});

test('get_knowledge_base: advanced search keeps the legacy contract and falls back to plain hybrid', async () => {
    const { searchKnowledgeAdvanced } = await import('../../src/modules/ai/retrieval/docRetriever.js');
    const row = (id, title, text) => ({ business_knowledge_id: id, title, category: 'policy', content: `Document: ${title} | Section: Damage\n${text}`, score: 0.5 });
    const plainCalls = [];
    const search = {
        _vectorSearch: async (_org, q) => (/damage|broken|report/i.test(q)
            ? [row('r1', 'Returns and damaged goods', 'Damaged items must be reported within 48 hours.'), row('s1', 'Shipping', 'Orders ship in 2 days.')]
            : []),
        _keywordFallback: async () => [],
        search: async (org, q) => { plainCalls.push(q); return { data: { results: [], grounded: false }, meta: {} }; }
    };
    const db = { from: () => ({ select() { return this; }, eq() { return this; }, in() { return this; }, order() { return this; }, limit: async () => ({ data: [], error: null }) }) };

    const out = await searchKnowledgeAdvanced('org', 'how long to report broken items', { search, db });
    assert.equal(out.data.grounded, true);
    assert.equal(out.data.results[0].title, 'Returns and damaged goods');
    assert.match(out.data.results[0].content, /48 hours/);
    assert.equal(out.data.results[0].source.type, 'business_knowledge');
    assert.ok(!out.data.results[0].content.startsWith('Document:'), 'contextual header is stripped from the excerpt');

    const none = await searchKnowledgeAdvanced('org', 'office wifi password', { search, db });
    assert.equal(none.data.grounded, false);
    assert.deepEqual(plainCalls, ['office wifi password']);
});
