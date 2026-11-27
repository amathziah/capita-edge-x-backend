import { supabase } from '../../../core/database/supabase.js';
import emailService from '../../../core/services/email.service.js';
import { toDecimal } from '../../../core/lib/financialMath.js';
import { getDaysOverdue, isCollectibleInvoice, resolveInvoiceStatus } from '../../invoices/invoiceStatus.service.js';

// Actions that change data or contact a customer. They must be previewed by
// the agent and explicitly approved by the user before `execute` runs them.
export const APPROVAL_REQUIRED_ACTIONS = Object.freeze(['create_customer', 'create_invoice_draft', 'send_reminder']);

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
    prepareAction(type, data = {}) {
        const preview = { ...data };
        if (type === 'create_invoice_draft' && Array.isArray(data.items)) {
            preview.amount = data.items.reduce((sum, item) => {
                if (!item || typeof item !== 'object') return sum;
                const quantity = toDecimal(item.quantity ?? 1);
                const price = toDecimal(item.price ?? 0);
                return sum.plus(quantity.mul(price));
            }, toDecimal(0)).toNumber();
        }
        return { status: 'approval_required', type, data: preview };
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

    async sendReminder(action = {}, context = {}) {
        const payload = action.data || {};
        const { customerName, invoiceNumber } = payload;
        
        // Edge case 1: Validate input
        if (!customerName && !invoiceNumber) {
            return {
                status: 'error',
                message: 'I need either a customer name or an invoice number to send a reminder.'
            };
        }

        let customerId = null;

        // Edge case 2: Check if customer exists
        if (customerName) {
            const { customer, ambiguous } = await findCustomerByName(context.organizationId, customerName, 'id, name');
            if (ambiguous) {
                return {
                    status: 'error',
                    message: `Several customers match "${customerName}" (${ambiguous.join(', ')}). Please give the full customer name or the invoice number.`
                };
            }

            if (!customer) {
                return {
                    status: 'error',
                    message: `I couldn't find a customer named "${customerName}" in your database.`
                };
            }
            customerId = customer.id;
        }

        // Find the invoice. Status is resolved from amounts and due date (the
        // stored status column holds canonical values like 'sent', never
        // 'overdue'), so filter in code rather than in the query.
        let invoiceQuery = supabase
            .from('invoices')
            .select('*')
            .eq('organization_id', context.organizationId);
        if (invoiceNumber) {
            invoiceQuery = invoiceQuery.eq('invoiceNumber', invoiceNumber).limit(1);
        } else {
            invoiceQuery = invoiceQuery.eq('customer_id', customerId).limit(200);
        }
        const { data: candidates, error } = await invoiceQuery;

        if (error || !candidates || candidates.length === 0) {
            return {
                status: 'error',
                message: `I couldn't find any invoices for ${customerName || invoiceNumber}. Please verify the name or invoice number.`
            };
        }

        const collectible = candidates
            .filter(isCollectibleInvoice)
            .sort((a, b) => getDaysOverdue(b) - getDaysOverdue(a));
        if (collectible.length === 0) {
            const status = resolveInvoiceStatus(candidates[0]);
            return {
                status: 'error',
                message: invoiceNumber
                    ? `Invoice ${invoiceNumber} is currently ${status}. I can only send reminders for unpaid or overdue invoices.`
                    : `${customerName} has no unpaid invoices to remind them about.`
            };
        }
        const invoice = collectible[0];

        // Use our EmailService which automatically checks for Google OAuth integration
        try {
            const { data: orgConfig } = await supabase
                .from('organization_configs')
                .select('business_name')
                .eq('organization_id', context.organizationId)
                .maybeSingle();
            const fullInvoice = invoice;

            const recipientEmail = fullInvoice?.buyer?.email;
            
            if (!recipientEmail) {
                 return {
                    status: 'error',
                    message: `Cannot send reminder. No email address found for customer ${customerName || invoice.invoiceNumber}.`
                };
            }
            
            await emailService.sendPaymentReminder(fullInvoice, recipientEmail, {
                organizationId: context.organizationId,
                businessName: orgConfig?.business_name || 'Your Business'
            });
            
            return {
                status: 'sent',
                message: `Collection reminder successfully queued and sent to ${recipientEmail} for ${customerName || invoice.invoiceNumber}.`,
                timestamp: new Date().toISOString()
            };
        } catch (err) {
            console.error('AI Executor Email Error:', err);
            return {
                status: 'error',
                message: `Failed to send reminder for ${invoice.invoiceNumber}. Error: ${err.message}`
            };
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
