/**
 * Tool-argument robustness. Offline (fixture DB, no model).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { loadTables } = await import('./lib/fakeSupabase.mjs');
const { buildFixture, ORG_ID } = await import('./fixture.mjs');
const { default: toolRegistry } = await import('../../src/modules/ai/workspace/toolRegistry.service.js');

// Regression: Gemini sometimes sends `customerName` instead of the declared
// `customerId`; facts.nimbus_history failed 5 of 6 eval runs because of it.
test('customer tools accept customerId, customerName, customer or name', async () => {
    loadTables(buildFixture());
    for (const key of ['customerId', 'customerName', 'customer', 'name']) {
        const ctx = { organizationId: ORG_ID, readCache: new Map() };
        const history = await toolRegistry.executeTool('get_customer_payment_history', ctx, { [key]: 'Nimbus Labs' });
        assert.notEqual(history.data?.customerResolved, false, `payment history via ${key}`);
        assert.equal(history.data?.payments?.length, 2, `payment history via ${key}`);

        const details = await toolRegistry.executeTool('get_customer_details', ctx, { [key]: 'Nimbus Labs' });
        assert.notEqual(details.data?.customerResolved, false, `details via ${key}`);
    }
});

test('a missing customer reference is still reported, not guessed', async () => {
    loadTables(buildFixture());
    const res = await toolRegistry.executeTool('get_customer_details', { organizationId: ORG_ID, readCache: new Map() }, {});
    assert.equal(res.data?.customerResolved, false);
    assert.equal(res.data?.status, 'missing');
});
