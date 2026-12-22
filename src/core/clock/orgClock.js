/**
 * Organization clock: "what day is it" for an organization's data.
 *
 * Most organizations run on the real clock. A demo organization seeded from a
 * historical dataset (UCI Online Retail II ends 9 Dec 2011) sets an as-of date,
 * so overdue days, Today's plan, weekly reports and growth analysis read the
 * data as of that day instead of treating every invoice as 15 years late.
 *
 * Stored without a schema change: one `business_knowledge` row per org under
 * category 'data_as_of', with the date (YYYY-MM-DD) as a tag "as_of=2011-12-09"
 * and a readable sentence in `content` (so the chat agent's knowledge search
 * also learns the data is historical).
 *
 * The clock is request-scoped (AsyncLocalStorage), set by orgClockMiddleware
 * after authentication. Outside a request, or for an org without an as-of date,
 * clockNow() is the real time. Timestamps written to the database (logs, audit,
 * generated_at) stay on the real clock; only date arithmetic over the data uses it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const CLOCK_CATEGORY = 'data_as_of';
const TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // orgId -> { info: { asOf, currency }, expiresAt }
const storage = new AsyncLocalStorage();

/** "2011-12-09" -> that day at 18:00 IST (12:30 UTC): business hours close, deterministic. */
export function asOfToDate(asOf) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(asOf || ''))) return null;
    const d = new Date(`${asOf}T12:30:00.000Z`);
    return Number.isNaN(d.getTime()) ? null : d;
}

export function parseAsOfTags(tags) {
    const list = Array.isArray(tags) ? tags : [];
    const tag = list.find((t) => typeof t === 'string' && t.startsWith('as_of='));
    const value = tag ? tag.slice('as_of='.length) : null;
    return asOfToDate(value) ? value : null;
}

/** The org's { asOf (YYYY-MM-DD or null), currency (or null) }. Cached; never throws. */
export async function getOrgClockInfo(organizationId) {
    if (!organizationId) return { asOf: null, currency: null };
    const hit = cache.get(organizationId);
    if (hit && hit.expiresAt > Date.now()) return hit.info;
    const info = { asOf: null, currency: null };
    try {
        const { supabase } = await import('../database/supabase.js'); // lazy: pure callers need no DB
        const [clockRes, configRes] = await Promise.all([
            supabase.from('business_knowledge').select('tags')
                .eq('organization_id', organizationId).eq('category', CLOCK_CATEGORY).limit(1),
            supabase.from('organization_configs').select('currency')
                .eq('organization_id', organizationId).maybeSingle()
        ]);
        if (!clockRes.error && clockRes.data?.length) info.asOf = parseAsOfTags(clockRes.data[0].tags);
        if (!configRes.error && /^[A-Z]{3}$/.test(configRes.data?.currency || '')) info.currency = configRes.data.currency;
    } catch { /* fall back to the real clock */ }
    cache.set(organizationId, { info, expiresAt: Date.now() + TTL_MS });
    return info;
}

export async function getOrgAsOf(organizationId) {
    return (await getOrgClockInfo(organizationId)).asOf;
}

export function clearOrgClockCache(organizationId) {
    if (organizationId) cache.delete(organizationId); else cache.clear();
}

/** Run fn with an as-of date in scope (tests, scripts). */
export function runWithAsOf(asOf, fn) {
    const now = asOfToDate(asOf);
    return now ? storage.run({ asOf, now }, fn) : fn();
}

/** The current as-of date in scope (YYYY-MM-DD), or null on the real clock. */
export function currentAsOf() {
    return storage.getStore()?.asOf || null;
}

/** "Now" for date arithmetic over org data. A fresh Date each call. */
export function clockNow() {
    const store = storage.getStore();
    return store?.now ? new Date(store.now.getTime()) : new Date();
}

export function clockNowMs() {
    return clockNow().getTime();
}

/**
 * Express middleware: after authenticateUser, scope the org's clock to the
 * request and tell the client (X-Data-As-Of, X-Org-Currency) so the UI dates
 * and formats money the same way.
 */
export async function orgClockMiddleware(req, res, next) {
    const orgId = req.user?.organizationId;
    if (!orgId) return next();
    const { asOf, currency } = await getOrgClockInfo(orgId);
    if (currency) res.setHeader('X-Org-Currency', currency);
    if (!asOf) return next();
    res.setHeader('X-Data-As-Of', asOf);
    return storage.run({ asOf, now: asOfToDate(asOf) }, next);
}
