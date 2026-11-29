/**
 * Offline tests for the research (ablation) switches. No model calls.
 * Run with: npm run test:eval
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { getResearchConfig, ablatedSwitches, RESEARCH_SWITCHES } = await import('../../src/modules/ai/research/config.js');
const { default: orchestrator } = await import('../../src/modules/ai/core/orchestrator.service.js');
const { default: intentRouter } = await import('../../src/modules/ai/intent/router.service.js');
const { default: critic } = await import('../../src/modules/ai/core/critic.service.js');
const { CONFIGS } = await import('./configs.mjs');

const baseContext = { organizationId: 'org', user: { id: 'u' }, currency: 'INR' };

test('every switch defaults to on (production behaviour unchanged)', () => {
    const config = getResearchConfig({});
    assert.deepEqual(RESEARCH_SWITCHES.map((s) => config[s]), RESEARCH_SWITCHES.map(() => true));
    assert.deepEqual(ablatedSwitches(config), []);
});

test('context.research overrides, unknown keys ignored', () => {
    const config = getResearchConfig({ research: { critic: false, bogus: false, router: 'no' } });
    assert.equal(config.critic, false);
    assert.equal(config.router, true, 'non-boolean values are ignored');
    assert.deepEqual(ablatedSwitches(config), ['critic']);
});

test('AI_RESEARCH_ABLATIONS env turns switches off; context can turn them back on', () => {
    process.env.AI_RESEARCH_ABLATIONS = 'templates, critic,nonsense';
    try {
        assert.deepEqual(ablatedSwitches(getResearchConfig({})), ['critic', 'templates']);
        assert.deepEqual(ablatedSwitches(getResearchConfig({ research: { critic: true } })), ['templates']);
    } finally {
        delete process.env.AI_RESEARCH_ABLATIONS;
    }
});

test('every named eval config only uses known switches', () => {
    for (const [name, research] of Object.entries(CONFIGS)) {
        for (const key of Object.keys(research)) assert.ok(RESEARCH_SWITCHES.includes(key), `${name}: ${key}`);
    }
});

test('groundingRules off removes the GROUNDING RULES section only', () => {
    const full = orchestrator.buildSystemPrompt(baseContext);
    const ablated = orchestrator.buildSystemPrompt({ ...baseContext, research: { groundingRules: false } });
    assert.match(full, /GROUNDING RULES/);
    assert.doesNotMatch(ablated, /GROUNDING RULES/);
    assert.match(ablated, /SCOPE/);
    assert.match(ablated, /Markdown allowed/);
});

test('templates off disables the deterministic override', () => {
    const toolCalls = [{ name: 'get_overdue_invoices', args: {} }];
    const toolResults = [{ ok: true, data: { currency: 'INR', summary: { overdueCount: 1, overdueAmount: 500 }, overdueInvoices: [{ invoiceNumber: 'INV-1', balanceDue: 500, daysOverdue: 9, buyer: { name: 'Acme' } }] } }];
    const on = orchestrator._renderGroundedFinanceAnswer('what is overdue?', toolCalls, toolResults, baseContext);
    const off = orchestrator._renderGroundedFinanceAnswer('what is overdue?', toolCalls, toolResults, { ...baseContext, research: { templates: false } });
    assert.match(on, /INV-1/);
    assert.equal(off, null);
});

test('router off sends everything to the tool loop without calling the router', async () => {
    const original = intentRouter.classify;
    let called = false;
    intentRouter.classify = async () => { called = true; return { intent: 'skill_invocation', suggestedSkill: 'month_end_close', confidence: 0.99 }; };
    try {
        const routed = await orchestrator._classifyAndRoute('close the month', { ...baseContext, research: { router: false } });
        assert.equal(routed.route, 'tool_loop');
        assert.equal(routed.intent.source, 'ablated');
        assert.equal(called, false);
    } finally {
        intentRouter.classify = original;
    }
});

test('critic off skips the critic call', async () => {
    const original = critic.verify;
    let called = false;
    critic.verify = async () => { called = true; return { ok: false }; };
    try {
        const verdict = await orchestrator._verify({ finalText: 'x' }, { ...baseContext, research: { critic: false } });
        assert.deepEqual(verdict, { ok: true, skipped: true, reason: 'ablated' });
        assert.equal(called, false);
        await orchestrator._verify({ finalText: 'x' }, baseContext);
        assert.equal(called, true, 'critic still runs by default');
    } finally {
        critic.verify = original;
    }
});
