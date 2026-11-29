/**
 * Research phase 2: memory + feedback services. Offline, no model or DB calls
 * (a recording fake DB and a deterministic fake embedder are injected).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { AIMemoryService } = await import('../../src/modules/ai/memory/memory.service.js');
const { AIFeedbackService, editDistance, subjectText, MEANINGFUL_EDIT } = await import('../../src/modules/ai/feedback/feedback.service.js');

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CUSTOMER = '33333333-3333-4333-8333-333333333333';
const quiet = { warn: () => {} };

/** Chainable fake: records calls, answers rpc from a queue, insert returns an id. */
function fakeDb({ rpcResults = [], count = 1 } = {}) {
    const calls = [];
    const queue = [...rpcResults];
    const builder = (table) => {
        const call = { table, op: null, payload: null, filters: [] };
        calls.push(call);
        const self = {
            insert(rows) { call.op = 'insert'; call.payload = rows; return self; },
            update(patch) { call.op = 'update'; call.payload = patch; return self; },
            delete() { call.op = 'delete'; return self; },
            select() { return self; },
            eq(col, val) { call.filters.push(['eq', col, val]); return self; },
            in(col, vals) { call.filters.push(['in', col, vals]); return self; },
            single() { return Promise.resolve({ data: { id: `${table}-new-id` }, error: null }); },
            order() { return self; },
            limit() { return self; },
            then(resolve, reject) { return Promise.resolve({ data: [], count, error: null }).then(resolve, reject); }
        };
        return self;
    };
    return {
        calls,
        from: builder,
        rpc: async (name, args) => {
            calls.push({ rpc: name, args });
            return { data: queue.length ? queue.shift() : [], error: null };
        }
    };
}

const fakeEmbed = async (text) => Array.from({ length: 768 }, (_, i) => ((text.length + i) % 7) / 7);

// ── edit distance ────────────────────────────────────────────────────────────

test('editDistance is word-level and normalised', () => {
    assert.equal(editDistance('same text here', 'same text here'), 0);
    assert.equal(editDistance('Hi Acme', 'Dear Acme'), 0.5);
    assert.equal(editDistance('', 'anything'), 1);
    assert.equal(editDistance('', ''), 0);
    assert.ok(editDistance('please pay invoice 1001 soon', 'kindly settle invoice 1001 this week') > MEANINGFUL_EDIT);
});

test('subjectText joins subject and message/body', () => {
    assert.equal(subjectText({ subject: 'Reminder', message: 'Please pay' }), 'Reminder\nPlease pay');
    assert.equal(subjectText({ body: 'x' }), 'x');
    assert.equal(subjectText('plain'), 'plain');
    assert.equal(subjectText(null), '');
});

// ── feedback ─────────────────────────────────────────────────────────────────

test('normalise validates and lets the text decide approved vs edited', () => {
    const svc = new AIFeedbackService({ db: fakeDb(), memory: {}, logger: quiet });
    assert.throws(() => svc.normalise({ organizationId: ORG, subjectType: 'nope', decision: 'approved' }), /subjectType/);
    assert.throws(() => svc.normalise({ organizationId: ORG, subjectType: 'answer', decision: 'maybe' }), /decision/);
    assert.throws(() => svc.normalise({ subjectType: 'answer', decision: 'approved' }), /organizationId/);

    const unchanged = svc.normalise({ organizationId: ORG, subjectType: 'collection_draft', decision: 'edited', original: { message: 'a b c' }, final: { message: 'a b c' } });
    assert.equal(unchanged.decision, 'approved');
    assert.equal(unchanged.edit_distance, 0);

    const changed = svc.normalise({ organizationId: ORG, userId: USER, subjectType: 'collection_draft', decision: 'approved', original: { message: 'a b c d' }, final: { message: 'a b x d' }, customerId: 'not-a-uuid', latencyMs: -5 });
    assert.equal(changed.decision, 'edited');
    assert.equal(changed.edit_distance, 0.25);
    assert.equal(changed.customer_id, null, 'invalid uuids are dropped');
    assert.equal(changed.latency_ms, null);
    assert.equal(changed.user_id, USER);
});

test('record inserts one row and a meaningful customer edit becomes a procedural memory', async () => {
    const db = fakeDb();
    const remembered = [];
    const memory = { remember: async (m) => { remembered.push(m); return { id: 'm1', status: 'created' }; } };
    const svc = new AIFeedbackService({ db, memory, summarize: async () => 'When writing to Acme, keep it short and warm; drop the payment-plan offer.', logger: quiet });

    const stored = await svc.record({
        organizationId: ORG, userId: USER, subjectType: 'collection_draft', decision: 'approved', customerId: CUSTOMER, customerName: 'Acme',
        original: { subject: 'Reminder: INV-1001', message: 'Hi Acme, invoice INV-1001 is 75 days overdue. Could we agree a payment plan?' },
        final: { subject: 'Reminder: INV-1001', message: 'Hi team, a gentle nudge on INV-1001. Thanks!' }
    });
    assert.equal(stored.decision, 'edited');
    assert.ok(stored.editDistance >= MEANINGFUL_EDIT);
    const insert = db.calls.find((c) => c.table === 'ai_feedback_events');
    assert.equal(insert.op, 'insert');
    assert.equal(insert.payload[0].customer_id, CUSTOMER);

    await new Promise((r) => setImmediate(r));    // learn() runs in the background
    assert.equal(remembered.length, 1);
    assert.equal(remembered[0].kind, 'procedural');
    assert.equal(remembered[0].scopeType, 'customer');
    assert.equal(remembered[0].scopeId, CUSTOMER);
    assert.match(remembered[0].content, /^When writing to Acme/);
    assert.equal(remembered[0].sourceRef, 'ai_feedback_events-new-id');
});

test('learn: small edits, approvals and non-customer subjects teach nothing; rejections do', async () => {
    const remembered = [];
    const svc = new AIFeedbackService({ db: fakeDb(), memory: { remember: async (m) => { remembered.push(m); return m; } }, logger: quiet });
    const base = { organization_id: ORG, user_id: USER, subject_type: 'collection_draft', customer_id: CUSTOMER, customer_name: 'Acme', original: {}, final: {}, metadata: {} };
    assert.equal(await svc.learn({ ...base, decision: 'edited', edit_distance: 0.05 }), null);
    assert.equal(await svc.learn({ ...base, decision: 'approved', edit_distance: 0 }), null);
    assert.equal(await svc.learn({ ...base, subject_type: 'answer', decision: 'rejected' }), null);
    assert.equal(await svc.learn({ ...base, customer_id: null, decision: 'rejected' }), null);
    await svc.learn({ ...base, decision: 'rejected', metadata: { reason: 'Too aggressive for a loyal client' } });
    assert.equal(remembered.length, 1);
    assert.match(remembered[0].content, /rejected .* Acme.*Too aggressive/);
});

test('summarizer failure falls back to a deterministic description', async () => {
    const svc = new AIFeedbackService({ db: fakeDb(), memory: {}, summarize: async () => { throw new Error('model down'); }, logger: quiet });
    const text = await svc._describeEdit('Acme', 'old text', 'Please settle at your earliest convenience.');
    assert.match(text, /^When writing to Acme, the user rewrote the AI draft/);
});

// ── memory ───────────────────────────────────────────────────────────────────

test('remember inserts a new memory with a pgvector literal', async () => {
    const db = fakeDb({ rpcResults: [[]] });
    const svc = new AIMemoryService({ db, embed: fakeEmbed, logger: quiet });
    const res = await svc.remember({ organizationId: ORG, kind: 'semantic', content: 'Acme pays by bank transfer', source: 'explicit' });
    assert.deepEqual(res, { id: 'ai_memories-new-id', status: 'created' });
    const insert = db.calls.find((c) => c.table === 'ai_memories' && c.op === 'insert');
    assert.match(insert.payload[0].embedding, /^\[[\d.,e-]+\]$/);
    assert.equal(insert.payload[0].embedding.split(',').length, 768);
});

test('remember reinforces a near-duplicate instead of inserting', async () => {
    const db = fakeDb({ rpcResults: [[{ id: 'old', similarity: 0.97, salience: 0.5 }]] });
    const svc = new AIMemoryService({ db, embed: fakeEmbed, logger: quiet });
    const res = await svc.remember({ organizationId: ORG, kind: 'semantic', content: 'Acme pays by bank transfer', source: 'explicit' });
    assert.deepEqual(res, { id: 'old', status: 'reinforced' });
    const update = db.calls.find((c) => c.table === 'ai_memories' && c.op === 'update');
    assert.ok(Math.abs(update.payload.salience - 0.6) < 1e-9);
    assert.deepEqual(update.filters, [['eq', 'id', 'old'], ['eq', 'organization_id', ORG]]);
    assert.ok(!db.calls.some((c) => c.op === 'insert'));
});

test('remember rejects invalid memories without touching the DB', async () => {
    const db = fakeDb();
    const svc = new AIMemoryService({ db, embed: fakeEmbed, logger: quiet });
    assert.equal(await svc.remember({ organizationId: ORG, kind: 'dream', content: 'x', source: 'explicit' }), null);
    assert.equal(await svc.remember({ organizationId: ORG, kind: 'semantic', content: '   ', source: 'explicit' }), null);
    assert.equal(db.calls.length, 0);
});

test('recall filters by similarity, scopes by org, and fails open', async () => {
    const db = fakeDb({ rpcResults: [[
        { id: 'a', kind: 'procedural', scope_type: 'customer', content: 'Keep it warm with Acme', similarity: 0.8 },
        { id: 'b', kind: 'semantic', scope_type: 'org', content: 'irrelevant', similarity: 0.3 }
    ]] });
    const svc = new AIMemoryService({ db, embed: fakeEmbed, logger: quiet });
    const got = await svc.recall({ organizationId: ORG, query: 'chase Acme' });
    assert.deepEqual(got.map((m) => m.id), ['a']);
    const rpc = db.calls.find((c) => c.rpc === 'match_ai_memories');
    assert.equal(rpc.args.p_organization_id, ORG);

    const broken = new AIMemoryService({ db, embed: async () => { throw new Error('embedding down'); }, logger: quiet });
    assert.deepEqual(await broken.recall({ organizationId: ORG, query: 'x' }), []);
    assert.deepEqual(await svc.recall({ organizationId: ORG, query: '' }), []);
});

test('formatForPrompt labels memories as possibly outdated, never as data', () => {
    const svc = new AIMemoryService({ db: fakeDb(), embed: fakeEmbed, logger: quiet });
    assert.equal(svc.formatForPrompt([]), '');
    const text = svc.formatForPrompt([{ kind: 'procedural', scope_type: 'customer', content: 'Keep it warm with Acme' }]);
    assert.match(text, /may be outdated/);
    assert.match(text, /figures still come from tools/);
    assert.match(text, /\[procedural · customer\] Keep it warm with Acme/);
});

// ── wiring (phase 2) ─────────────────────────────────────────────────────────

test('recall makes no embedding call when the org has no memories', async () => {
    let embedded = 0;
    const svc = new AIMemoryService({ db: fakeDb({ count: 0 }), embed: async (t) => { embedded += 1; return fakeEmbed(t); }, logger: quiet });
    assert.deepEqual(await svc.recall({ organizationId: ORG, query: 'anything' }), []);
    assert.equal(embedded, 0);
});

test('feedback without the original text keeps the client decision and no edit distance', () => {
    const svc = new AIFeedbackService({ db: fakeDb(), memory: {}, logger: quiet });
    const row = svc.normalise({ organizationId: ORG, subjectType: 'collection_draft', decision: 'approved', original: {}, final: { message: 'sent text' } });
    assert.equal(row.decision, 'approved');
    assert.equal(row.edit_distance, null);
});

test('orchestrator memory recall respects the memory switch', async () => {
    const { default: orchestrator } = await import('../../src/modules/ai/core/orchestrator.service.js');
    const { default: memory } = await import('../../src/modules/ai/memory/memory.service.js');
    const original = memory.recall;
    const calls = [];
    memory.recall = async (args) => { calls.push(args); return [{ id: 'm1', kind: 'procedural', scope_type: 'customer', content: 'Keep it warm', similarity: 0.9 }]; };
    try {
        const ctx = { organizationId: ORG, user: { id: USER } };
        const on = await orchestrator._recallMemories('chase Acme', ctx);
        assert.equal(on.length, 1);
        assert.equal(calls[0].organizationId, ORG);
        assert.equal(calls[0].userId, USER);
        assert.deepEqual(orchestrator._memorySummary(on), [{ id: 'm1', kind: 'procedural', scope: 'customer', content: 'Keep it warm' }]);
        assert.deepEqual(await orchestrator._recallMemories('chase Acme', { ...ctx, research: { memory: false } }), []);
        assert.equal(calls.length, 1, 'no recall when memory is off');
    } finally {
        memory.recall = original;
    }
});

test('collections sweep puts learned customer preferences into the drafting prompt', async () => {
    const { default: sweep } = await import('../../src/modules/ai/skills/collectionsSweep.skill.js');
    const overdue = {
        overdueInvoices: [
            { id: 'inv-1', invoiceNumber: 'INV-1', customerId: CUSTOMER, buyer: { name: 'Acme' }, balanceDue: 500, daysOverdue: 40 },
            { id: 'inv-2', invoiceNumber: 'INV-2', customerId: '44444444-4444-4444-8444-444444444444', buyer: { name: 'Bluefin' }, balanceDue: 300, daysOverdue: 12 }
        ]
    };
    const run = async (recallMemories) => {
        const prompts = [];
        const runners = {
            callTool: async (tool) => ({ ok: true, data: tool === 'get_overdue_invoices' ? overdue : { patterns: [] } }),
            callLLM: async (prompt) => { prompts.push(prompt); return JSON.stringify([{ invoiceNumber: 'INV-1', subject: 's1', message: 'm1' }, { invoiceNumber: 'INV-2', subject: 's2', message: 'm2' }]); },
            recallMemories
        };
        const plan = await sweep.plan({});
        const result = await sweep.execute(plan, { currency: 'INR' }, runners);
        return { prompt: prompts[0], drafts: result.drafts };
    };

    const recalled = [];
    const withMemory = await run(async (query, opts) => {
        recalled.push(opts.scopeId);
        return opts.scopeId === CUSTOMER ? [{ id: 'mem-acme', content: 'When writing to Acme, keep it to two friendly sentences.' }] : [];
    });
    assert.equal(new Set(recalled).size, 2, 'one recall per customer');
    assert.match(withMemory.prompt, /"preferences"/);
    assert.match(withMemory.prompt, /keep it to two friendly sentences/);
    assert.match(withMemory.prompt, /Never take amounts, dates or invoice numbers from them/);
    assert.doesNotMatch(withMemory.prompt, new RegExp(CUSTOMER), 'internal ids stay out of the prompt');
    assert.deepEqual(withMemory.drafts.find((d) => d.invoiceNumber === 'INV-1').personalizedWith, ['mem-acme']);
    assert.equal(withMemory.drafts.find((d) => d.invoiceNumber === 'INV-2').personalizedWith, undefined);
    assert.equal(withMemory.drafts[0].customerId, CUSTOMER);

    const withoutMemory = await run(null);
    assert.doesNotMatch(withoutMemory.prompt, /preferences/);
});

test('POST /ai/feedback: invalid events are a 400, valid ones are stored for the caller\'s org', async () => {
    const { recordFeedback } = await import('../../src/modules/ai/controllers/research.controller.js');
    const { getTable } = await import('./lib/fakeSupabase.mjs');
    const res = () => ({ code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
    const req = (body) => ({ body, user: { id: USER, organizationId: ORG } });

    await assert.rejects(recordFeedback(req({ subjectType: 'answer', decision: 'loved' }), res()), (e) => e.statusCode === 400 || e.status === 400);

    const out = res();
    await recordFeedback(req({ subjectType: 'answer', decision: 'dismissed', organizationId: 'someone-else' }), out);
    assert.equal(out.code, 201);
    const row = getTable('ai_feedback_events').at(-1);
    assert.equal(row.organization_id, ORG, 'org comes from the session, not the body');
    assert.equal(row.decision, 'dismissed');
});
