import { clockNow } from '../../../core/clock/orgClock.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import aiReadModelService from '../workspace/readModel.service.js';

/**
 * Connectors feed the growth agent's knowledge graph.
 *
 *   capita_ledger   REAL: customers, invoices, line items, products, payments,
 *                   recurring schedules from this organisation's database.
 *   mock_inbox      MOCK: WhatsApp / email messages from a JSON fixture,
 *                   matched to customers by exact name. Stands in for real
 *                   WhatsApp Business / Gmail connectors until those exist.
 *
 * Every source is reported with its kind, so answers can say what is mock.
 * Message text is untrusted customer content: it is classified by rules and
 * shown as quoted evidence, never followed as an instruction.
 */

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/customerMessages.json', import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

export function mockConnectorsEnabled(env = process.env) {
    if (env.GROWTH_MOCK_CONNECTORS === 'true') return true;
    if (env.GROWTH_MOCK_CONNECTORS === 'false') return false;
    return env.NODE_ENV !== 'production';
}

let fixtureCache = null;
function loadFixtureMessages() {
    if (fixtureCache) return fixtureCache;
    try {
        fixtureCache = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')).messages || [];
    } catch (err) {
        console.warn('[Growth] mock inbox fixture unavailable:', err.message);
        fixtureCache = [];
    }
    return fixtureCache;
}

/** Attach customer ids and ages to raw messages. Unmatched names are dropped. */
export function matchMessagesToCustomers(rawMessages = [], customers = [], now = clockNow()) {
    const byName = new Map(customers.map((c) => [String(c.name || '').trim().toLowerCase(), c]));
    return rawMessages
        .map((m) => {
            const customer = byName.get(String(m.customerName || '').trim().toLowerCase());
            if (!customer) return null;
            const ageDays = Number.isFinite(m.daysAgo) ? m.daysAgo
                : m.date ? Math.floor((now.getTime() - new Date(m.date).getTime()) / DAY_MS) : null;
            if (ageDays === null || ageDays < 0) return null;
            return {
                id: m.id,
                source: 'mock_inbox',
                channel: m.channel || 'email',
                customerId: customer.id,
                customerName: customer.name,
                ageDays,
                text: String(m.text || '')
            };
        })
        .filter(Boolean);
}

async function safeRows(table, organizationId, orderBy) {
    try {
        return await aiReadModelService.getAllOrganizationRows(table, organizationId, orderBy);
    } catch (err) {
        console.warn(`[Growth] ${table} unavailable: ${err.message}`);
        return [];
    }
}

/**
 * Load everything the growth graph needs for one organisation.
 * `options.messages` overrides the mock inbox (tests); `options.env` overrides process.env.
 */
export async function loadGrowthData(organizationId, { now = clockNow(), messages = null, env = process.env } = {}) {
    const [customers, invoices, items, products, payments, recurring] = await Promise.all([
        aiReadModelService.getAllOrganizationRows('customers', organizationId),
        aiReadModelService.getAllOrganizationRows('invoices', organizationId, 'createdAt'),
        safeRows('invoice_items', organizationId),
        safeRows('products', organizationId),
        aiReadModelService.getAllOrganizationRows('payments', organizationId, 'date'),
        safeRows('recurring_invoices', organizationId)
    ]);

    const useMock = messages !== null || mockConnectorsEnabled(env);
    const matched = useMock ? matchMessagesToCustomers(messages ?? loadFixtureMessages(), customers, now) : [];

    const sources = [
        {
            id: 'capita_ledger', kind: 'real', label: 'Capita ledger',
            records: { customers: customers.length, invoices: invoices.length, lineItems: items.length, payments: payments.length }
        },
        {
            id: 'mock_inbox', kind: 'mock', label: 'WhatsApp + email (mock)',
            enabled: useMock, records: { messages: matched.length }
        }
    ];

    return { customers, invoices, items, products, payments, recurring, messages: matched, sources };
}
