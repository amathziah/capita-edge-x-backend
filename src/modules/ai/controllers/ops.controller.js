import { supabase } from '../../../core/database/supabase.js';
import aiService from '../core/ai.service.js';
import aiTraceService from '../infra/trace.service.js';
import aiActionExecutorService, { APPROVAL_REQUIRED_ACTIONS, escapeHtml } from '../actions/executor.service.js';
import aiSemanticSearchService from '../search/semantic.service.js';
import emailService from '../../../core/services/email.service.js';
import { isCollectibleInvoice, resolveInvoiceStatus } from '../../invoices/invoiceStatus.service.js';
import { APIError } from '../../../core/middleware/errorHandler.js';
import aiFeedbackService from '../feedback/feedback.service.js';
import {
    checkAICreditLimit,
    getOrganizationSettings,
    limitReachedPayload,
    recordAIUsage,
    withAICredit
} from './shared.js';

const MAX_SUBJECT_LENGTH = 200;
const MAX_BODY_LENGTH = 5000;
const MAX_SWEEP_DRAFTS = 10;

/**
 * Log approval feedback without delaying or failing the user's request
 * (research phase 2). recordMany never throws.
 */
const logFeedback = (req, events) => {
    if (!events.length) return;
    const owned = events.map((e) => ({ ...e, organizationId: req.user.organizationId, userId: req.user.id }));
    aiFeedbackService.recordMany(owned).catch(() => {});
};

/** The agent's original draft as the client echoes it back: { subject, message } or null. */
const draftOriginal = (value) => {
    if (!value || typeof value !== 'object') return null;
    const subject = typeof value.subject === 'string' ? value.subject.slice(0, MAX_SUBJECT_LENGTH) : '';
    const message = typeof (value.message ?? value.body) === 'string' ? String(value.message ?? value.body).slice(0, MAX_BODY_LENGTH) : '';
    return subject || message ? { subject, message } : null;
};

const loadInvoiceForAI = async (req, invoiceId) => {
    if (!invoiceId) throw new APIError('invoiceId is required', 400);
    const { data: invoice, error } = await supabase
        .from('invoices')
        .select('*, customers(name, email)')
        .eq('id', invoiceId)
        .eq('organization_id', req.user.organizationId)
        .single();
    if (error || !invoice) throw new APIError('Invoice not found', 404);
    return invoice;
};

const validateEmailContent = (subject, body) => {
    if (typeof subject !== 'string' || !subject.trim()) throw new APIError('Email subject is required', 400);
    if (typeof body !== 'string' || !body.trim()) throw new APIError('Email body is required', 400);
    if (subject.length > MAX_SUBJECT_LENGTH) throw new APIError(`Email subject must be at most ${MAX_SUBJECT_LENGTH} characters`, 400);
    if (body.length > MAX_BODY_LENGTH) throw new APIError(`Email body must be at most ${MAX_BODY_LENGTH} characters`, 400);
};

/** Plain-text body → safe HTML (escaped, line breaks preserved). */
const plainTextToHtml = (body) => `<html><body>${escapeHtml(body).replace(/\r?\n/g, '<br/>')}</body></html>`;

/**
 * Send one user-approved reminder email for an invoice and record it.
 * Throws APIError for anything the user can fix (missing email, paid invoice).
 */
const sendApprovedReminder = async (req, invoice, { subject, body }, settingsBundle) => {
    if (!isCollectibleInvoice(invoice)) {
        throw new APIError(`Invoice ${invoice.invoiceNumber || invoice.id} is ${resolveInvoiceStatus(invoice)}; reminders are only sent for unpaid invoices.`, 400);
    }
    const recipientEmail = invoice.customers?.email || invoice.buyer?.email;
    if (!recipientEmail) throw new APIError('Customer email not found', 400);

    await emailService.sendCustomEmail(
        recipientEmail,
        subject.trim(),
        plainTextToHtml(body),
        settingsBundle?.raw || {}
    );

    const customerName = invoice.customers?.name || invoice.buyer?.name || 'customer';
    const { error } = await supabase.from('notifications').insert([{
        organization_id: req.user.organizationId,
        user_id: req.user.id,
        type: 'reminder_sent',
        message: `AI Collection reminder sent to ${customerName} for Invoice #${invoice.invoiceNumber}`,
        metadata: { invoiceId: invoice.id, subject: subject.trim() }
    }]);
    if (error) console.warn('[AI Collections] notification insert failed:', error.message);

    return { recipientEmail, customerName };
};

export const negotiateSettlement = async (req, res) => {
    const invoiceId = req.body?.invoiceId || req.body?.id;

    const credit = await checkAICreditLimit(req);
    if (!credit.allowed) return res.json(limitReachedPayload());

    const offer = await withAICredit(req, credit, async () => {
        const invoice = await loadInvoiceForAI(req, invoiceId);
        const result = await aiService.generateSettlementOffer(invoice, undefined, `${req.user.organizationId}:${req.user.id}`);
        await recordAIUsage(req, result, { customerId: invoice.customer_id });
        return result;
    });
    res.json(offer);
};

export const processCommand = async (req, res) => {
    const { command } = req.body;
    if (!command) throw new APIError('Command text required', 400);

    const credit = await checkAICreditLimit(req);
    if (!credit.allowed) return res.json(limitReachedPayload());

    const action = await withAICredit(req, credit, () =>
        aiService.parseCommand(command, `${req.user.organizationId}:${req.user.id}`));
    await recordAIUsage(req, action);
    res.json(action);
};

export const generateCollectionDraft = async (req, res) => {
    const { invoiceId, forceAggressive } = req.body;

    const credit = await checkAICreditLimit(req);
    if (!credit.allowed) return res.json(limitReachedPayload());

    const draft = await withAICredit(req, credit, async () => {
        const invoice = await loadInvoiceForAI(req, invoiceId);
        const result = await aiService.generateCollectionDraft(invoice, 'INR', forceAggressive, `${req.user.organizationId}:${req.user.id}`);
        await recordAIUsage(req, result, { customerId: invoice.customer_id });
        return result;
    });
    res.json(draft);
};

export const sendCollectionReminder = async (req, res) => {
    const { invoiceId, subject, body } = req.body || {};
    if (req.body?.approved !== true) {
        throw new APIError('Explicit user approval is required before sending a collection reminder', 400);
    }
    validateEmailContent(subject, body);

    const [invoice, settingsBundle] = await Promise.all([
        loadInvoiceForAI(req, invoiceId),
        getOrganizationSettings(req.user.organizationId)
    ]);
    const sent = await sendApprovedReminder(req, invoice, { subject, body }, settingsBundle);

    logFeedback(req, [{
        subjectType: 'collection_draft',
        subjectId: `invoice:${invoice.id}`,
        decision: 'approved',
        original: draftOriginal(req.body?.original) || {},
        final: { subject, message: body },
        customerId: invoice.customer_id || null,
        customerName: sent.customerName,
        traceId: req.body?.traceId || null,
        latencyMs: req.body?.latencyMs,
        metadata: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, flow: 'single_draft' }
    }]);

    res.json({ success: true, sentAt: new Date().toISOString() });
};

/**
 * Executes the `send_reminders` step of the collections_sweep skill for the
 * drafts the user approved. Each draft is re-validated against the database
 * (invoice belongs to the org and is still unpaid) — the client only chooses
 * which drafts to send and may edit their text.
 */
export const sendCollectionSweep = async (req, res) => {
    if (req.body?.approved !== true) {
        throw new APIError('Explicit user approval is required before sending reminders', 400);
    }
    const drafts = Array.isArray(req.body?.drafts) ? req.body.drafts : [];
    if (drafts.length === 0) throw new APIError('At least one approved draft is required', 400);
    if (drafts.length > MAX_SWEEP_DRAFTS) throw new APIError(`At most ${MAX_SWEEP_DRAFTS} reminders can be sent at once`, 400);

    const settingsBundle = await getOrganizationSettings(req.user.organizationId);
    const results = [];
    const feedback = [];
    // Sequential on purpose: keeps us inside email-provider rate limits and
    // makes per-draft failures independent.
    for (const draft of drafts) {
        const draftId = draft?.id || null;
        try {
            const subject = draft?.subject;
            const body = draft?.message ?? draft?.body;
            validateEmailContent(subject, body);
            const invoice = await loadInvoiceForAI(req, draft?.invoiceId);
            const sent = await sendApprovedReminder(req, invoice, { subject, body }, settingsBundle);
            results.push({ draftId, invoiceId: invoice.id, status: 'sent', recipient: sent.recipientEmail });
            // Only sent drafts are user decisions; a failed send says nothing about the draft.
            feedback.push({
                subjectType: 'collection_draft',
                subjectId: draftId,
                decision: 'approved',               // becomes 'edited' if the text differs from `original`
                original: draftOriginal(draft?.original) || {},
                final: { subject, message: body },
                customerId: invoice.customer_id || null,
                customerName: sent.customerName,
                traceId: req.body?.traceId || null,
                latencyMs: draft?.latencyMs,
                metadata: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, flow: 'collections_sweep', personalizedWith: draft?.personalizedWith || [] }
            });
        } catch (error) {
            results.push({ draftId, invoiceId: draft?.invoiceId || null, status: 'failed', error: error.message || 'Could not send reminder' });
        }
    }

    // Drafts the user chose not to send: { id, invoiceId?, customerId?, customerName?, subject, message, reason? }.
    const rejected = (Array.isArray(req.body?.rejected) ? req.body.rejected : []).slice(0, MAX_SWEEP_DRAFTS);
    for (const draft of rejected) {
        feedback.push({
            subjectType: 'collection_draft',
            subjectId: draft?.id || null,
            decision: 'rejected',
            original: draftOriginal(draft) || {},
            customerId: draft?.customerId || null,
            customerName: typeof draft?.customerName === 'string' ? draft.customerName.slice(0, 200) : null,
            traceId: req.body?.traceId || null,
            latencyMs: draft?.latencyMs,
            metadata: {
                invoiceId: draft?.invoiceId || null,
                flow: 'collections_sweep',
                ...(typeof draft?.reason === 'string' ? { reason: draft.reason.slice(0, 500) } : {}),
                personalizedWith: draft?.personalizedWith || []
            }
        });
    }
    logFeedback(req, feedback);

    const sentCount = results.filter(r => r.status === 'sent').length;
    if (req.body?.traceId) {
        aiTraceService.log({
            traceId: req.body.traceId,
            organizationId: req.user.organizationId,
            userId: req.user.id,
            stage: 'final',
            toolId: 'skill:collections_sweep:send_reminders',
            input: { draftCount: drafts.length },
            output: { sentCount, results }
        }).catch(() => {});
    }

    res.json({
        success: sentCount === drafts.length,
        sentCount,
        failedCount: drafts.length - sentCount,
        results,
        sentAt: new Date().toISOString()
    });
};

export const getBudget = async (req, res) => {
    const userId = req.user?.id || 'anon';
    const orgId = req.user?.organizationId;
    const budget = await aiService.getBudgetStatus(userId, orgId);
    res.json(budget);
};

export const getTraces = async (req, res) => {
    const limit = Math.min(Number(req.query.limit || 50), 100);
    const traces = await aiTraceService.listByOrganization(req.user.organizationId, limit);
    res.json(traces);
};

export const getTraceById = async (req, res) => {
    const records = await aiTraceService.getTrace(req.params.traceId, req.user.organizationId);
    res.json(records);
};

export const reindexKnowledge = async (req, res) => {
    const entryId = req.body?.entryId || null;
    const result = await aiSemanticSearchService.reindexOrganization(
        req.user.organizationId,
        { entryId }
    );
    res.json(result);
};

export const executeAction = async (req, res) => {
    const action = req.body?.action;
    if (!action?.type) throw new APIError('Action type is required', 400);
    if (APPROVAL_REQUIRED_ACTIONS.includes(action.type) && req.body?.approved !== true) {
        throw new APIError('Explicit user approval is required before executing this action', 400);
    }

    const traceId = action?.data?.traceHint || null;
    const result = await aiActionExecutorService.execute(action, {
        organizationId: req.user.organizationId,
        user: req.user,
        approvalConfirmed: req.body?.approved === true
    });
    if (result?.status === 'error' || result?.status === 'action_required') {
        throw new APIError(result.message || 'The approved action could not be completed.', 400);
    }

    if (APPROVAL_REQUIRED_ACTIONS.includes(action.type)) {
        logFeedback(req, [{
            subjectType: 'action',
            subjectId: action.type,
            decision: 'approved',
            original: action.data || {},
            traceId,
            latencyMs: req.body?.latencyMs,
            metadata: { resultStatus: result?.status || null }
        }]);
    }

    if (traceId) {
        await aiTraceService.log({
            traceId,
            organizationId: req.user.organizationId,
            userId: req.user.id,
            stage: 'final',
            toolId: `action:${action.type}`,
            query: null,
            input: { action },
            output: result
        });
    }

    res.json({
        success: true,
        action: action.type,
        result
    });
};
