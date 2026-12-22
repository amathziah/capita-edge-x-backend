#!/usr/bin/env node
/**
 * Seed a separate demo organization from research/datasets/out/demo_seed.json
 * (built by research/datasets/build_demo_seed.py from UCI Online Retail II and
 * the IBM Accounts Receivable sample, with expenses and the GST/TDS compliance
 * calendar derived from those sales). Recent dates, INR with 18% GST.
 *
 *   node scripts/seed-demo-org.mjs                 create demo login + org and insert the data
 *   node scripts/seed-demo-org.mjs --delete        remove everything the last run created
 *
 * Creates its own auth user (owner) and organization, provisioned like
 * POST /auth/provision, so no existing organization is touched. Every row is
 * scoped to the new organization_id; the run is recorded in
 * research/datasets/out/demo_org_manifest.json (git-ignored; holds the demo
 * password). --delete only removes an organization whose id AND name match
 * that manifest.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });
const { supabase } = await import(path.join(ROOT, 'src/core/database/supabase.js'));

const SEED_FILE = path.join(ROOT, 'research/datasets/out/demo_seed.json');
const MANIFEST = path.join(ROOT, 'research/datasets/out/demo_org_manifest.json');
const ORG_NAME = 'Giftware Wholesale (demo · UCI data)';
const PERSONA = 'solopreneur';

const chunk = (rows, n) => Array.from({ length: Math.ceil(rows.length / n) }, (_, i) => rows.slice(i * n, i * n + n));
const must = (label, { data, error }) => { if (error) throw new Error(`${label}: ${error.message}`); return data; };

async function insertAll(table, rows, size = 500, select = null) {
    const out = [];
    for (const part of chunk(rows, size)) {
        const q = supabase.from(table).insert(part);
        const data = must(`insert ${table}`, await (select ? q.select(select) : q));
        if (data) out.push(...data);
    }
    return out;
}

async function create() {
    if (fs.existsSync(MANIFEST)) {
        const m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
        if (m.orgId && !m.deletedAt) throw new Error(`A demo org already exists (${m.orgId}). Run with --delete first.`);
    }
    const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
    const email = `capita-demo-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const password = `Demo-${crypto.randomBytes(9).toString('base64url')}`;
    const manifest = { email, password, orgName: ORG_NAME, startedAt: new Date().toISOString(), provenance: seed.provenance };
    const save = () => fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));

    // 1. Login + organization, provisioned like POST /auth/provision.
    const { data: created, error: userError } = await supabase.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { business_type: PERSONA, demo: true }
    });
    if (userError) throw new Error(`create user: ${userError.message}`);
    manifest.userId = created.user.id; save();

    const org = must('create org', await supabase.from('organizations')
        .insert([{ name: ORG_NAME, slug: `giftware-demo-${crypto.randomBytes(3).toString('hex')}`, plan_tier: 'pro' }]).select().single());
    manifest.orgId = org.id; save();
    const orgId = org.id;

    must('link owner', await supabase.from('organization_users').insert([{ organization_id: orgId, user_id: manifest.userId, role: 'owner' }]));
    must('profile', await supabase.from('profiles').upsert({ id: manifest.userId, organization_id: orgId, business_type: PERSONA, role: 'member' }));
    must('config', await supabase.from('organization_configs').insert([{
        organization_id: orgId, business_name: ORG_NAME, currency: seed.provenance.currency, tax_label: 'GST', invoice_prefix: 'INV-',
        business_type: PERSONA, default_due_days: seed.provenance.netTermsDays, is_gst_registered: true, default_gst_rate: seed.provenance.gstRatePct,
        state: seed.provenance.homeState, city: 'Bengaluru', is_interstate: false,
        invoice_notes: 'Demo data: real UCI Online Retail II sales (dates moved to the last 12 months, GBP x 105 + 18% GST) with IBM AR payment timing; expenses and compliance derived from those sales.'
    }]));
    must('sequence', await supabase.from('invoice_sequences').insert([{
        organization_id: orgId, last_number: 0, prefix: 'INV-', current_year: Number(seed.provenance.window[1].slice(0, 4)), reset_annually: true
    }]));

    // 2. Products and customers.
    const products = await insertAll('products', seed.products.map((p) => ({
        organization_id: orgId, name: p.name, sku: p.sku, price: p.price, unit: 'Qty', item_type: 'physical', status: 'Active'
    })), 500, 'id, sku');
    const productBySku = new Map(products.map((p) => [p.sku, p.id]));

    const customers = await insertAll('customers', seed.customers.map((c) => ({
        organization_id: orgId, name: c.name, email: c.email, country: 'India', state: c.state, city: c.city, communication_style: 'formal', risk_score: 'green',
        notes: `UCI Online Retail II customer ${c.key} (${c.sourceCountry} in the source); payment timing from IBM AR customer ${c.ibmProfile}.`
    })), 500, 'id, name');
    const customerByKey = new Map(seed.customers.map((c) => [c.key, customers.find((x) => x.name === c.name)]));

    // 3. Invoices (with balances), items, payments.
    const invoiceRows = seed.invoices.map((inv) => {
        const c = customerByKey.get(inv.customerKey);
        const paid = inv.paid ? inv.total : 0;
        return {
            organization_id: orgId, invoiceNumber: inv.invoiceNumber, date: inv.date, dueDate: inv.dueDate,
            createdAt: inv.createdAt, updatedAt: inv.createdAt,
            customer_id: c.id, customerId: c.id,
            seller: { name: ORG_NAME },
            buyer: { name: c.name, email: seed.customers.find((x) => x.key === inv.customerKey).email },
            subtotal: inv.taxable, taxAmount: inv.gst, taxRate: seed.provenance.gstRatePct, taxType: 'GST', discount: 0, shipping: 0, total: inv.total,
            cgst_amount: inv.cgst, sgst_amount: inv.sgst, igst_amount: inv.igst, place_of_supply: inv.placeOfSupply,
            net_receivable: inv.total, amount_paid: paid, // amount_due is generated by the database
            status: inv.paid ? 'paid' : 'sent', gst_type: inv.gstType, is_gst_registered: true, persona: PERSONA,
            notes: `Source: UCI Online Retail II invoice ${inv.source.uciInvoice} (${inv.source.uciDate}); settled in ${inv.source.daysToSettle} days per IBM AR customer ${inv.source.ibmCustomer}${inv.disputed ? ' (disputed in source)' : ''}.`
        };
    });
    const insertedInvoices = await insertAll('invoices', invoiceRows, 200, 'id, invoiceNumber');
    const invoiceIdByNumber = new Map(insertedInvoices.map((i) => [i.invoiceNumber, i.id]));
    const invoiceIdByKey = new Map(seed.invoices.map((i) => [i.key, invoiceIdByNumber.get(i.invoiceNumber)]));

    await insertAll('invoice_items', seed.items.map((it) => ({
        organization_id: orgId, invoiceId: invoiceIdByKey.get(it.invoiceKey), productId: it.sku ? productBySku.get(it.sku) || null : null,
        sku: it.sku, description: it.description, quantity: it.quantity, unit: 'Qty', price: it.price, taxable_value: it.taxableValue,
        discount: 0, tax_rate: seed.provenance.gstRatePct, gst_amount: it.gstAmount,
        cgst_rate: it.cgst ? seed.provenance.gstRatePct / 2 : 0, sgst_rate: it.sgst ? seed.provenance.gstRatePct / 2 : 0, igst_rate: it.igst ? seed.provenance.gstRatePct : 0,
        cgst_amount: it.cgst, sgst_amount: it.sgst, igst_amount: it.igst, is_service: false, sort_order: it.sortOrder
    })), 1000);

    await insertAll('payments', seed.payments.map((p) => ({
        organization_id: orgId, invoiceId: invoiceIdByKey.get(p.invoiceKey), customer_id: customerByKey.get(p.customerKey).id,
        amount: p.amount, date: p.date, method: 'bank_transfer', payment_mode: 'other', status: 'completed', days_late: p.daysLate,
        notes: 'Payment timing from the IBM AR sample (UCI has no payment records)'
    })), 500);

    // 4. Expenses and the compliance calendar, derived from the sales.
    await insertAll('expenses', seed.expenses.map((e, i) => ({
        organization_id: orgId, user_id: manifest.userId, date: e.date, createdAt: `${e.date}T10:00:00+05:30`,
        description: e.description, category: e.category, vendor_name: e.vendor, amount: e.amount, gst_amount: e.gst,
        is_itc_eligible: e.itc, payment_mode: e.paymentMode, reference_number: `EXP-${e.date.replace(/-/g, '')}-${String(i + 1).padStart(3, '0')}`
    })), 500);
    await insertAll('compliance_tasks', seed.compliance.map((t) => ({
        organization_id: orgId, type: t.type, description: t.description, due_date: t.dueDate, status: t.status, priority: t.priority, notes: t.notes
    })), 500);

    manifest.counts = { customers: customers.length, products: products.length, invoices: insertedInvoices.length, items: seed.items.length, payments: seed.payments.length, expenses: seed.expenses.length, compliance: seed.compliance.length };
    manifest.finishedAt = new Date().toISOString();
    save();
    console.log(JSON.stringify({ ok: true, orgId, email, password: '(saved in manifest)', counts: manifest.counts }, null, 1));
}

const ORG_TABLES = [
    'payments', 'invoice_items', 'invoices', 'recurring_invoices', 'collection_logs', 'products', 'customers', 'expenses',
    'business_knowledge_chunks', 'business_knowledge', 'ai_feedback', 'ai_memories', 'ai_chat_messages', 'ai_conversations',
    'ai_traces', 'compliance_tasks', 'notifications', 'invoice_sequences', 'organization_configs', 'organization_integrations'
];

async function remove() {
    const m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    if (!m.orgId || m.deletedAt) throw new Error('No live demo org in the manifest.');
    const org = must('find org', await supabase.from('organizations').select('id, name').eq('id', m.orgId).maybeSingle());
    if (!org || org.name !== m.orgName) throw new Error(`Refusing: org ${m.orgId} is missing or its name does not match the manifest.`);
    for (const table of ORG_TABLES) {
        const { error } = await supabase.from(table).delete().eq('organization_id', m.orgId);
        if (error && !/does not exist|schema cache|column/i.test(error.message)) throw new Error(`delete ${table}: ${error.message}`);
    }
    must('unlink', await supabase.from('organization_users').delete().eq('organization_id', m.orgId));
    if (m.userId) must('profile', await supabase.from('profiles').delete().eq('id', m.userId));
    must('org', await supabase.from('organizations').delete().eq('id', m.orgId));
    if (m.userId) {
        const { error } = await supabase.auth.admin.deleteUser(m.userId);
        if (error) throw new Error(`delete user: ${error.message}`);
    }
    m.deletedAt = new Date().toISOString();
    fs.writeFileSync(MANIFEST, JSON.stringify(m, null, 1));
    console.log(JSON.stringify({ ok: true, deleted: m.orgId }));
}

try {
    await (process.argv.includes('--delete') ? remove() : create());
    process.exit(0);
} catch (err) {
    console.error(`✗ ${err.message}`);
    if (!process.argv.includes('--delete') && fs.existsSync(MANIFEST)) console.error('Partial run recorded in the manifest; clean up with --delete.');
    process.exit(1);
}
