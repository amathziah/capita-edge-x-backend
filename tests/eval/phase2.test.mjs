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
function fakeDb({ rpcResults = [] } = {}) {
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
            then(resolve, reject) { return Promise.resolve({ data: null, error: null }).then(resolve, reject); }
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
