import { supabase } from '../../../core/database/supabase.js';
import emailService from '../../../core/services/email.service.js';
import { toDecimal } from '../../../core/lib/financialMath.js';
import { getDaysOverdue, getInvoiceAmounts, isCollectibleInvoice, resolveInvoiceStatus } from '../../invoices/invoiceStatus.service.js';
import { draftOutreach, draftPaymentReminder, OUTREACH_KINDS } from '../growth/outreachTemplates.js';
import playbookService from '../playbook/playbook.service.js';

// Actions that change data or contact a customer. They must be previewed by
// the agent and explicitly approved by the user before `execute` runs them.
export const APPROVAL_REQUIRED_ACTIONS = Object.freeze([
    'create_customer', 'create_invoice_draft', 'send_reminder',
    'send_customer_checkin', 'setup_recurring_invoice'
]);

export const RECURRING_FREQUENCIES = Object.freeze(['weekly', 'monthly', 'quarterly', 'annual']);
const OUTREACH_DEDUPE_DAYS = 7;
const MAX_SUBJECT = 150;
const MAX_MESSAGE = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Escape LIKE/ILIKE wildcards so user-supplied names match literally. */
export const escapeLikePattern = (value = '') => String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);

export const escapeHtml = (value = '') => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * Find exactly one customer by (partial) name. Exact case-insensitive matches
 * win; otherwise a single partial match is accepted. Multiple candidates are
 * reported instead of silently picking one or failing as "not found".
 */
export async function findCustomerByName(organizationId, name, columns = 'id, name, email') {
    const { data, error } = await supabase
        .from('customers')
        .select(columns)
        .eq('organization_id', organizationId)
        .ilike('name', `%${escapeLikePattern(name)}%`)
        .limit(5);
    if (error) throw error;
    const matches = data || [];
    const exact = matches.filter(c => String(c.name || '').toLowerCase() === String(name).trim().toLowerCase());
    if (exact.length === 1) return { customer: exact[0] };
    if (matches.length === 1) return { customer: matches[0] };
    if (matches.length === 0) return { customer: null };
    return { customer: null, ambiguous: matches.map(c => c.name) };
}

class AIActionExecutorService {
    /** @param style tone/value proposition from the owner's playbook (drafts only). */
    prepareAction(type, data = {}, style = {}) {
        const preview = { ...data };
        if (type === 'create_invoice_draft' && Array.isArray(data.items)) {
            preview.amount = data.items.reduce((sum, item) => {
                if (!item || typeof item !== 'object') return sum;
                const quantity = toDecimal(item.quantity ?? 1);
                const price = toDecimal(item.price ?? 0);
                return sum.plus(quantity.mul(price));
            }, toDecimal(0)).toNumber();
        }
        if (type === 'send_customer_checkin') {
            preview.kind = OUTREACH_KINDS.includes(data.kind) ? data.kind : 'checkin';
            if (!preview.subject || !preview.message) {
                const draft = draftOutreach(preview.kind, data, style);
                preview.subject = preview.subject || draft.subject;
                preview.message = preview.message || draft.message;
            }
        }
        if (type === 'setup_recurring_invoice') {
            preview.frequency = RECURRING_FREQUENCIES.includes(data.frequency) ? data.frequency : 'monthly';
            preview.autoSend = false;
        }
        return { status: 'approval_required', type, data: preview };
    }

    /**
     * The customer an action targets, always re-read from this organisation's
     * records. Contact details come from the database, never from the action
     * payload, so a manipulated draft cannot redirect an email.
     */
    async _resolveActionCustomer(payload, context, columns = 'id, name, email') {
        if (payload.customerId && UUID_RE.test(String(payload.customerId))) {
            const { data, error } = await supabase
                .from('customers')
                .select(columns)
                .eq('organization_id', context.organizationId)
                .eq('id', payload.customerId)
                .maybeSingle();
            if (error) throw error;
            if (data) return { customer: data };
        }
        const name = String(payload.customerName || '').trim();
        if (!name) return { error: 'I need the customer to act on.' };
        const { customer, ambiguous } = await findCustomerByName(context.organizationId, name, columns);
        if (ambiguous) return { error: `Several customers match "${name}" (${ambiguous.join(', ')}). Please give the full name.` };
        if (!customer) return { error: `I couldn't find a customer named "${name}".` };
        return { customer };
    }

    async sendCustomerCheckin(action = {}, context = {}) {
        const payload = action.data || {};
        const kind = OUTREACH_KINDS.includes(payload.kind) ? payload.kind : 'checkin';
        const { customer, error } = await this._resolveActionCustomer(payload, context);
        if (error) return { status: 'error', message: error };
        if (!customer.email) return { status: 'error', message: `${customer.name} has no email address on file.` };

        // Idempotency: the same kind of outreach to the same customer at most once a week.
        const since = new Date(Date.now() - OUTREACH_DEDUPE_DAYS * 86400000).toISOString();
        const strategy = `growth_${kind}`;
        const { data: recent } = await supabase
            .from('collection_logs')
            .select('id, created_at')
            .eq('organization_id', context.organizationId)
            .eq('customer_id', customer.id)
            .eq('strategy_used', strategy)
            .gte('created_at', since)
            .limit(1);
        if (recent && recent.length > 0) {
            return { status: 'skipped', message: `A ${kind.replace('_', ' ')} email already went to ${customer.name} in the last ${OUTREACH_DEDUPE_DAYS} days, so I didn't send another.` };
        }

        const playbook = (payload.subject && payload.message) ? null : await playbookService.getSafe(context.organizationId);
        const draft = draftOutreach(kind, { customerName: customer.name, lastOrderDate: payload.lastOrderDate, product: payload.product, basis: payload.basis },
            playbook ? { tone: playbook.tone, valueProposition: playbook.valueProposition } : {});
        const subject = String(payload.subject || draft.subject).trim().slice(0, MAX_SUBJECT);
        const message = String(payload.message || draft.message).trim().slice(0, MAX_MESSAGE);

        const { data: orgConfig } = await supabase
            .from('organization_configs')
            .select('business_name')
            .eq('organization_id', context.organizationId)
            .maybeSingle();
        const businessName = orgConfig?.business_name || 'Your Business';
        const html = `<html><body>${escapeHtml(message).replace(/\r?\n/g, '<br/>')}<br/><br/>— ${escapeHtml(businessName)}</body></html>`;

        try {
            await emailService.sendCustomEmail(customer.email, subject, html, { organizationId: context.organizationId, businessName });
        } catch (err) {
            return { status: 'error', message: `Failed to email ${customer.name}: ${err.message}` };
        }

        const { error: logError } = await supabase.from('collection_logs').insert([{
            organization_id: context.organizationId,
            customer_id: customer.id,
            action_type: 'email_sent',
            strategy_used: strategy,
            content_generated: subject,
            actor: 'user',
            note: 'Growth agent outreach, approved by the user',
            created_at: new Date().toISOString()
        }]);
        if (logError) console.warn('[AI Growth] outreach log failed:', logError.message);

        return {
            status: 'sent',
            message: `Sent "${subject}" to ${customer.name} (${customer.email}).`,
            customerName: customer.name,
            kind,
            timestamp: new Date().toISOString()
        };
    }

    async setupRecurringInvoice(action = {}, context = {}) {
        const payload = action.data || {};
        const frequency = String(payload.frequency || '').toLowerCase();
        if (!RECURRING_FREQUENCIES.includes(frequency)) {
            return { status: 'error', message: `Frequency must be one of ${RECURRING_FREQUENCIES.join(', ')}.` };
        }
        const amount = toDecimal(payload.amount ?? 0);
        if (!amount.isFinite() || amount.lte(0)) return { status: 'error', message: 'A positive amount is required.' };
        const nextDueDate = String(payload.nextDueDate || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDueDate) || Number.isNaN(new Date(`${nextDueDate}T00:00:00Z`).getTime())) {
            return { status: 'error', message: 'A valid next invoice date (YYYY-MM-DD) is required.' };
        }

        const { customer, error } = await this._resolveActionCustomer(payload, context, 'id, name, email, address');
        if (error) return { status: 'error', message: error };

        // Idempotency: one active schedule per customer.
        const { data: existing } = await supabase
            .from('recurring_invoices')
            .select('id, frequency, next_due_date')
            .eq('organization_id', context.organizationId)
            .eq('customer_id', customer.id)
            .eq('is_active', true)
            .limit(1);
        if (existing && existing.length > 0) {
            return { status: 'skipped', message: `${customer.name} already has an active ${existing[0].frequency} schedule (next on ${existing[0].next_due_date}).` };
        }

        const description = String(payload.description || `${frequency[0].toUpperCase()}${frequency.slice(1)} services`).slice(0, 200);
        const { data, error: insertError } = await supabase
            .from('recurring_invoices')
            .insert([{
                organization_id: context.organizationId,
                customer_id: customer.id,
                invoice_template: {
                    buyer: { name: customer.name, email: customer.email || null, address: customer.address || null },
                    items: [{ description, quantity: 1, price: amount.toNumber() }],
                    total: amount.toNumber(),
                    source: 'growth_agent'
                },
                frequency,
                next_due_date: nextDueDate,
                is_active: true,
                auto_send: false
            }])
            .select()
            .single();
        if (insertError) throw insertError;

        return {
            status: 'created',
            message: `${frequency[0].toUpperCase()}${frequency.slice(1)} schedule saved for ${customer.name}: ${amount.toNumber()} from ${nextDueDate}. Auto-send is off, so nothing is invoiced or emailed without you.`,
            schedule: data
        };
    }

    async execute(action = {}, context = {}) {
        if (APPROVAL_REQUIRED_ACTIONS.includes(action.type) && context.approvalConfirmed !== true) {
            throw new Error('User approval is required before this action can execute.');
        }
        switch (action.type) {
            case 'create_customer':
                return this.createCustomer(action, context);
            case 'create_invoice':
                return this.createInvoice(action, context);
            case 'create_invoice_draft':
                return this.createInvoiceDraft(action, context);
            case 'send_reminder':
                return this.sendReminder(action, context);
            case 'send_customer_checkin':
                return this.sendCustomerCheckin(action, context);
            case 'setup_recurring_invoice':
                return this.setupRecurringInvoice(action, context);
            case 'record_payment':
                return this.recordPayment(action, context);
            case 'record_expense':
                return this.recordExpense(action, context);
            case 'navigate':
                return { status: 'navigated', ...action.data };
            case 'open_invoice_modal':
                return { status: 'open_modal', modal: 'create_invoice' };
            case 'open_customer_modal':
                return { status: 'open_modal', modal: 'create_customer' };
            case 'open_payment_modal':
                return { status: 'open_modal', modal: 'record_payment' };
            case 'open_expense_modal':
                return { status: 'open_modal', modal: 'record_expense' };
            default:
                return { status: 'noop', message: 'Action not executable directly' };
        }
    }

    async createCustomer(action = {}, context = {}) {
        const payload = action.data || {};
        const name = String(payload.name || '').trim();
        const email = String(payload.email || '').trim() || null;
        const phone = String(payload.phone || '').trim() || null;
        const address = String(payload.address || '').trim() || null;

        if (!name) {
            throw new Error('Customer name is required');
        }

        if (email) {
            const { data: existing } = await supabase
                .from('customers')
                .select('id, name, email')
                .eq('organization_id', context.organizationId)
                .eq('email', email)
                .maybeSingle();

            if (existing) {
                return { status: 'exists', customer: existing };
            }
        }

        const { data, error } = await supabase
            .from('customers')
            .insert([{
                name,
                email,
                phone,
                address,
                organization_id: context.organizationId,
                user_id: context.user?.id || null
            }])
            .select()
            .single();

        if (error) throw error;

        return { status: 'created', customer: data };
    }

    async createInvoice(action = {}, context = {}) {
        const payload = action.data || {};
        
        return {
            status: 'ready',
            message: 'Opening invoice creation form',
            prefill: payload
        };
    }

    async createInvoiceDraft(action = {}, context = {}) {
        const payload = action.data || {};
        const items = Array.isArray(payload.items) ? payload.items : [];
        let customerId = payload.customerId;
        let customerEmail = payload.customerEmail || null;
        let customerName = payload.customerName || null;
        let customerAddress = payload.customerAddress || null;
        
        if (!customerEmail || !customerAddress || !items || items.length === 0) {
            return {
                status: 'error',
                message: 'I need the customer\'s email, address, and the specific items/services to bill before I can create an invoice. Please provide these details.'
            };
        }
        
        for (const item of items) {
            if (!item || typeof item !== 'object') {
                return { status: 'error', message: 'Invoice items must be valid line-item objects.' };
            }
            const quantity = toDecimal(item.quantity ?? 1);
            const price = toDecimal(item.price ?? 0);
            if (!quantity.isFinite() || !quantity.gt(0) || !price.isFinite() || price.isNegative()) {
                return { status: 'error', message: 'Invoice items must have positive quantities and non-negative prices.' };
            }
        }
        const amount = items.reduce((sum, item) => sum.plus(toDecimal(item.quantity ?? 1).mul(item.price ?? 0)), toDecimal(0));
        
        if (!amount.isFinite() || !amount.gt(0)) {
            return {
                status: 'error',
                message: 'I cannot create an invoice for an amount of 0 or less. Please check the prices provided.'
            };
        }

        if (customerId) {
            const { data: customer } = await supabase
                .from('customers')
                .select('id, name, email')
                .eq('id', customerId)
                .eq('organization_id', context.organizationId)
                .maybeSingle();
            if (!customer) {
                return { status: 'error', message: 'The selected customer was not found in this workspace.' };
            }
            customerName = customer.name;
            customerEmail = customerEmail || customer.email || null;
        }
        
        if (!customerId && (customerName || customerEmail)) {
            let existing = null;
            
            if (customerEmail) {
                 const { data } = await supabase.from('customers').select('id, name, email').eq('organization_id', context.organizationId).eq('email', customerEmail).maybeSingle();
                 existing = data;
            }
            if (!existing && customerName) {
                const match = await findCustomerByName(context.organizationId, customerName);
                if (match.ambiguous) {
                    return {
                        status: 'error',
                        message: `Several customers match "${customerName}" (${match.ambiguous.join(', ')}). Please pick one by its full name or email.`
                    };
                }
                existing = match.customer;
            }
            
            if (existing) {
                customerId = existing.id;
                customerName = existing.name;
                customerEmail = customerEmail || existing.email || null;
            } else {
                const resolvedName = customerName || customerEmail?.split('@')[0] || 'Unknown Customer';
                return {
                    status: 'action_required',
                    type: 'open_customer_modal',
                    data: {
                        name: resolvedName,
                        email: customerEmail || '',
                        address: customerAddress || ''
                    },
                    message: `Before I can create an invoice for ${resolvedName}, you need to add them to your CRM. I've opened the Add Client form for you. Once saved, just ask me to create the invoice again!`
                };
            }
        }

        const invoiceNumber = `INV-DRAFT-${Date.now().toString().slice(-6)}`;
        
        // Build complete buyer object with email for preview and sending
        const buyer = {
            name: customerName || 'Unknown Customer',
            ...(customerEmail ? { email: customerEmail } : {}),
            ...(customerAddress ? { address: customerAddress } : {})
        };

        const { data: invoice, error } = await supabase
            .from('invoices')
            .insert([{
                customer_id: customerId || null,
                buyer,
                amount_paid: 0,
                subtotal: amount.toNumber(),
                total: amount.toNumber(),
                status: 'draft',
                invoiceNumber,
                organization_id: context.organizationId,
                date: new Date().toISOString(),
                dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
            }])
            .select()
            .single();

        if (error) throw error;
        
        let enrichedItems = [];
        if (invoice && items.length > 0) {
            const itemsToInsert = items.map((it, idx) => ({
                invoiceId: invoice.id,
                description: it.description || 'Service',
                quantity: Number(it.quantity || 1),
                price: toDecimal(it.price || amount.toString()).toNumber(),
                organization_id: context.organizationId,
                sort_order: idx
            }));
            const { data: insertedItems } = await supabase.from('invoice_items').insert(itemsToInsert).select();
            enrichedItems = insertedItems || [];
        } else if (invoice) {
            const { data: fallbackItems } = await supabase.from('invoice_items').insert([{
                invoiceId: invoice.id,
                description: payload.description || 'Consulting / Services',
                quantity: 1,
                price: amount.toNumber(),
                organization_id: context.organizationId,
                sort_order: 0
            }]).select();
            enrichedItems = fallbackItems || [];
        }

        // Parallel Lookups for speed
        const [orgResult, configResult] = await Promise.all([
            supabase.from('organizations').select('*').eq('id', context.organizationId).single(),
            supabase.from('organization_configs').select('owner_name, business_name, address, gstin, phone, email, upi_id, bank_name, bank_account_number, bank_ifsc, payment_qr_filename').eq('organization_id', context.organizationId).maybeSingle()
        ]);

        const org = orgResult.data;
        const orgSettings = configResult.data;

        return { 
            status: 'created', 
            message: 'Draft invoice created successfully.',
            invoice: { 
                ...invoice, 
                items: enrichedItems,
                organization: { ...(org || {}), ...(orgSettings || {}) }
            } 
        };
    }

    /**
     * Find the invoice a reminder is about: by invoice number (exact), else the
     * most overdue collectible invoice of the named customer.
     * @returns {{ invoice } | { error: string }}
     */
    async _findReminderInvoice(payload = {}, context = {}) {
        const { customerName, invoiceNumber } = payload;
        if (!customerName && !invoiceNumber) {
            return { error: 'I need either a customer name or an invoice number to send a reminder.' };
        }

        let customerId = null;
        // An invoice number is exact, so when one is given the (display-only)
        // customer name is not looked up.
        if (customerName && !invoiceNumber) {
            const { customer, ambiguous } = await findCustomerByName(context.organizationId, customerName, 'id, name');
            if (ambiguous) {
                return { error: `Several customers match "${customerName}" (${ambiguous.join(', ')}). Please give the full customer name or the invoice number.` };
            }
            if (!customer) return { error: `I couldn't find a customer named "${customerName}" in your database.` };
            customerId = customer.id;
        }

        // Status is resolved from amounts and due date (the stored status column
        // holds canonical values like 'sent', never 'overdue'), so filter in code.
        let invoiceQuery = supabase
            .from('invoices')
            .select('*')
            .eq('organization_id', context.organizationId);
        invoiceQuery = invoiceNumber
            ? invoiceQuery.eq('invoiceNumber', invoiceNumber).limit(1)
            : invoiceQuery.eq('customer_id', customerId).limit(200);
        const { data: candidates, error } = await invoiceQuery;
        if (error || !candidates || candidates.length === 0) {
            return { error: `I couldn't find any invoices for ${customerName || invoiceNumber}. Please verify the name or invoice number.` };
        }

        const collectible = candidates
            .filter(isCollectibleInvoice)
            .sort((a, b) => getDaysOverdue(b) - getDaysOverdue(a));
        if (collectible.length === 0) {
            const status = resolveInvoiceStatus(candidates[0]);
            return {
                error: invoiceNumber
                    ? `Invoice ${invoiceNumber} is currently ${status}. I can only send reminders for unpaid or overdue invoices.`
                    : `${customerName} has no unpaid invoices to remind them about.`
            };
        }
        return { invoice: collectible[0] };
    }

    /** The exact reminder email for an invoice, in the owner's tone. */
    async _reminderDraft(invoice, organizationId) {
        const [{ data: orgConfig }, playbook] = await Promise.all([
            supabase.from('organization_configs')
                .select('business_name, currency, payment_instructions, upi_id')
                .eq('organization_id', organizationId)
                .maybeSingle(),
            playbookService.getSafe(organizationId)
        ]);
        const { balanceDue } = getInvoiceAmounts(invoice);
        const draft = draftPaymentReminder({
            invoiceNumber: invoice.invoiceNumber,
            customerName: invoice.buyer?.name || 'there',
            balanceDue,
            dueDate: invoice.dueDate || invoice.due_date,
            daysOverdue: getDaysOverdue(invoice)
        }, {
            currency: orgConfig?.currency || 'INR',
            paymentInstructions: orgConfig?.payment_instructions || '',
            upiId: orgConfig?.upi_id || '',
            tone: playbook.tone
        });
        return { ...draft, businessName: orgConfig?.business_name || 'Your Business', balanceDue };
    }

    /**
     * Preview for the approval card: who it goes to and the full email.
     * Reads only. Used by the chat tool loop.
     */
    async previewReminder(payload = {}, context = {}) {
        const found = await this._findReminderInvoice(payload, context);
        if (found.error) return { status: 'error', type: 'send_reminder', message: found.error, data: payload };
        const { invoice } = found;
        const draft = await this._reminderDraft(invoice, context.organizationId);
        return {
            status: 'approval_required',
            type: 'send_reminder',
            data: {
                ...payload,
                invoiceNumber: invoice.invoiceNumber,
                customerName: payload.customerName || invoice.buyer?.name,
                customerId: invoice.customer_id || null,
                recipientEmail: invoice.buyer?.email || null,
                amount: draft.balanceDue,
                subject: draft.subject,
                message: draft.message
            }
        };
    }

    async sendReminder(action = {}, context = {}) {
        const payload = action.data || {};
        const found = await this._findReminderInvoice(payload, context);
        if (found.error) return { status: 'error', message: found.error };
        const { invoice } = found;

        // The recipient always comes from the invoice on file, never the payload.
        const recipientEmail = invoice?.buyer?.email;
        if (!recipientEmail) {
            return { status: 'error', message: `Cannot send reminder. No email address found for customer ${payload.customerName || invoice.invoiceNumber}.` };
        }

        try {
            const draft = await this._reminderDraft(invoice, context.organizationId);
            // What the owner approved is what is sent (they may have edited it).
            const subject = String(payload.subject || draft.subject).trim().slice(0, MAX_SUBJECT);
            const message = String(payload.message || draft.message).trim().slice(0, MAX_MESSAGE);
            const html = `<html><body>${escapeHtml(message).replace(/\r?\n/g, '<br/>')}<br/><br/>— ${escapeHtml(draft.businessName)}</body></html>`;
            await emailService.sendCustomEmail(recipientEmail, subject, html, { organizationId: context.organizationId, businessName: draft.businessName });

            return {
                status: 'sent',
                message: `Sent "${subject}" to ${recipientEmail} for ${invoice.invoiceNumber}.`,
                customerName: payload.customerName || invoice.buyer?.name,
                invoiceNumber: invoice.invoiceNumber,
                timestamp: new Date().toISOString()
            };
        } catch (err) {
            console.error('AI Executor Email Error:', err);
            return { status: 'error', message: `Failed to send reminder for ${invoice.invoiceNumber}. Error: ${err.message}` };
        }
    }

    async recordPayment(action = {}, context = {}) {
        const payload = action.data || {};
        
        return {
            status: 'ready',
            message: 'Opening payment recording form',
            prefill: payload
        };
    }

    async recordExpense(action = {}, context = {}) {
        const payload = action.data || {};
        
        return {
            status: 'ready',
            message: 'Opening expense recording form',
            prefill: payload
        };
    }
}

export default new AIActionExecutorService();
