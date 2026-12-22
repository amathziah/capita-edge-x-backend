/**
 * Customer outreach drafts for the growth agent. Deterministic templates: the
 * draft shown in the approval card is exactly what is sent (the user can edit
 * it first). No figures are invented: only dates and product names that came
 * from the ledger appear.
 */

export const OUTREACH_KINDS = Object.freeze(['checkin', 'winback', 'service_recovery', 'expansion']);

const formatDate = (iso) => {
    if (!iso) return null;
    const d = new Date(`${iso}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};

const GREETING = { warm: (n) => `Hi ${n},`, professional: (n) => `Dear ${n},`, friendly: (n) => `Hey ${n}!` };
const SIGN_OFF = { professional: 'Kind regards.', friendly: 'Cheers!' };

/** The kind-specific body and default closing (warm tone). */
function bodyFor(kind, { since, product, basis }) {
    switch (kind) {
        case 'service_recovery':
            return {
                subject: 'Following up on your recent experience',
                body: "We saw your recent message and we're sorry things fell short. We'd like to understand what happened and put it right. Could we set up a quick call this week?",
                closing: 'Thank you for working with us.',
                pitch: false
            };
        case 'winback':
            return {
                subject: "We'd love to work with you again",
                body: `${since ? `It's been a while since your last order on ${since}, and we've missed working with you.` : "It's been a while since we last worked together, and we've missed it."} If anything didn't meet your expectations, we'd like to hear about it. Is there anything coming up we can help with?`,
                closing: 'Looking forward to hearing from you.',
                pitch: true
            };
        case 'expansion':
            if (product && basis === 'lookalike') {
                return {
                    subject: `${product}: something you might find useful`,
                    body: `Several businesses like yours also use our ${product}, and we thought it might be useful for you too. Would you like a quick quote?`,
                    closing: 'Happy to help.',
                    pitch: true
                };
            }
            return {
                subject: product ? `Quote for ${product}` : 'Supporting your next phase',
                body: `Thanks for letting us know about your plans. ${product ? `We'd be glad to help with ${product}.` : "We'd be glad to support the extra capacity you need."} Would you like us to send a quote?`,
                closing: 'Happy to help.',
                pitch: true
            };
        case 'checkin':
        default:
            return {
                subject: 'Checking in',
                body: `${since ? `We last worked together on ${since}, and we wanted to check in.` : 'We wanted to check in.'} How are things going, and is there anything we can help with this month?`,
                closing: 'Thanks for being a customer.',
                pitch: true
            };
    }
}

/**
 * @param {string} kind  one of OUTREACH_KINDS
 * @param {object} ctx   { customerName, lastOrderDate, product, basis }
 *   basis 'lookalike': similar customers buy `product`; otherwise the customer asked.
 * @param {object} style from the owner's playbook: { tone, valueProposition }.
 *   The value proposition is added to sales-type emails, never to an apology.
 * @returns {{ subject: string, message: string }}
 */
export function draftOutreach(kind, { customerName = 'there', lastOrderDate = null, product = null, basis = null } = {}, style = {}) {
    const name = String(customerName || 'there').trim();
    const tone = GREETING[style.tone] ? style.tone : 'warm';
    const { subject, body, closing, pitch } = bodyFor(kind, { since: formatDate(lastOrderDate), product, basis });
    const valueProposition = String(style.valueProposition || '').trim();
    const parts = [GREETING[tone](name), body];
    if (pitch && valueProposition) parts.push(valueProposition.length > 300 ? `${valueProposition.slice(0, 297)}...` : valueProposition);
    // An apology keeps its sincere closing in every tone.
    parts.push(tone === 'warm' || kind === 'service_recovery' ? closing : SIGN_OFF[tone]);
    return { subject, message: parts.join('\n\n') };
}

const REMINDER_GREETING = { warm: (n) => `Hi ${n},`, professional: (n) => `Dear ${n},`, friendly: (n) => `Hi ${n},` };
const REMINDER_SIGN_OFF = { warm: 'Thank you.', professional: 'Kind regards.', friendly: 'Thanks so much!' };

/**
 * Payment reminder for one overdue invoice. Deterministic: the draft shown in
 * the approval card is exactly what is emailed. Amounts and dates come from
 * the invoice (balance still due, not the original total).
 *
 * @param {object} invoice { invoiceNumber, customerName, balanceDue, dueDate, daysOverdue }
 * @param {object} opts    { currency, paymentInstructions, upiId, tone }
 * @returns {{ subject: string, message: string }}
 */
export function draftPaymentReminder(invoice = {}, { currency = 'INR', paymentInstructions = '', upiId = '', tone = 'warm' } = {}) {
    const name = String(invoice.customerName || 'there').trim();
    const t = REMINDER_GREETING[tone] ? tone : 'warm';
    let amount;
    try {
        amount = new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-GB', { style: 'currency', currency, maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(Number(invoice.balanceDue || 0));
    } catch {
        amount = `${currency} ${Number(invoice.balanceDue || 0).toLocaleString('en-IN')}`;
    }
    const due = formatDate(String(invoice.dueDate || '').slice(0, 10));
    const days = Number(invoice.daysOverdue || 0);
    const status = days > 0
        ? `${due ? `was due on ${due} and ` : ''}is now ${days} day${days === 1 ? '' : 's'} overdue`
        : `is due${due ? ` on ${due}` : ' soon'}`;
    const parts = [
        REMINDER_GREETING[t](name),
        `This is a reminder that invoice ${invoice.invoiceNumber} for ${amount} ${status}.`
    ];
    const howToPay = [String(paymentInstructions || '').trim(), upiId ? `UPI: ${String(upiId).trim()}` : ''].filter(Boolean).join('\n');
    if (howToPay) parts.push(`How to pay:\n${howToPay}`);
    parts.push("Could you let us know when we can expect payment? If you've already paid, please ignore this note.");
    parts.push(REMINDER_SIGN_OFF[t]);
    return { subject: `Payment reminder: invoice ${invoice.invoiceNumber}`, message: parts.join('\n\n') };
}
