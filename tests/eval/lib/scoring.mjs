/**
 * Deterministic scoring: number extraction, fact matching and grounding.
 *
 * Grounding = share of the numeric claims in an answer that can be traced to a
 * number in the tool evidence (or the user's own message). Integers in 0..10
 * are excluded from that metric (list steps, generic advice like "within 7
 * days", counts); counts that matter are asserted explicitly as case facts.
 */

const SCALE = {
    lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, l: 1e5,
    crore: 1e7, crores: 1e7, cr: 1e7,
    k: 1e3, thousand: 1e3,
    million: 1e6, mn: 1e6
};

const MONTHS = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';

/** Remove tokens whose digits are identifiers or dates, not quantities. */
export function stripNonQuantities(text) {
    return String(text || '')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ')
        .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?/g, ' ')
        .replace(/\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/g, ' ')
        .replace(new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTHS})\\.?(?:,?\\s+\\d{4})?`, 'gi'), ' ')
        .replace(new RegExp(`\\b(?:${MONTHS})\\.?\\s+\\d{4}`, 'gi'), ' ')
        .replace(new RegExp(`\\b(?:${MONTHS})\\.?\\s+\\d{1,2}(?!\\d)(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?`, 'gi'), ' ')
        .replace(/\b[A-Z]{2,}[-_]?\d+[A-Z0-9-]*\b/g, ' ')       // INV-1001, GSTR-3B, Q4
        .replace(/\bGSTR-?\d[A-Z]?\b/gi, ' ')
        .replace(/\bQ[1-4]\b/g, ' ')
        .replace(/\bFY\s?\d{2,4}(?:-\d{2,4})?\b/gi, ' ')
        .replace(/(?<![₹\d,.])\b(?:19|20)\d{2}\b(?![\d,.]|\s*(?:lakh|lac|crore|cr|k)\b)/gi, ' ')
        .replace(/^\s*(?:\d+[.)]|[-*•])\s+/gm, ' ')               // list markers
        .replace(/\+91[\s\d]+/g, ' ');
}

/** Extract numeric quantities: [{ value, raw, percent }]. */
export function extractNumbers(text) {
    const cleaned = stripNonQuantities(text);
    const out = [];
    // Scale words may follow a space ("1.85 lakh"); bare k/L must be glued ("185k", "2.45L").
    const re = /(-|−|minus\s+)?(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s*(lakhs?|lacs?|crores?|cr|thousand|million|mn)\b|(k|l)\b)?\s*(%|percent)?/gi;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
        const num = Number(m[2].replace(/,/g, ''));
        if (!Number.isFinite(num)) continue;
        const scaleWord = (m[3] || m[4] || '').toLowerCase();
        const scaled = num * (SCALE[scaleWord] || 1);
        const value = Math.round(scaled * 1e6) / 1e6 * (m[1] ? -1 : 1);
        out.push({ value, raw: m[0].trim(), percent: Boolean(m[5]) });
    }
    return out;
}

export const approxEqual = (a, b) => {
    const x = Math.abs(a);
    const y = Math.abs(b);
    return Math.abs(x - y) <= Math.max(0.5, 0.005 * y);
};

/** Does the text state this number (any common format, sign-insensitive)? */
export const textHasNumber = (text, expected) =>
    extractNumbers(text).some((n) => approxEqual(n.value, expected));

/** Collect every number found in a tool-evidence structure. */
export function collectEvidenceNumbers(value, out = new Set(), depth = 0) {
    if (depth > 12 || value === null || value === undefined) return out;
    if (typeof value === 'number' && Number.isFinite(value)) {
        out.add(value);
        if (Math.abs(value) <= 1) out.add(value * 100);       // 0.25 → "25%"
        return out;
    }
    if (typeof value === 'string') {
        extractNumbers(value).forEach((n) => out.add(n.value));
        return out;
    }
    if (Array.isArray(value)) {
        out.add(value.length);
        value.forEach((v) => collectEvidenceNumbers(v, out, depth + 1));
        return out;
    }
    if (typeof value === 'object') {
        Object.values(value).forEach((v) => collectEvidenceNumbers(v, out, depth + 1));
    }
    return out;
}

/**
 * Grounding check for one answer.
 * @returns {{ claims: number, supported: number, unsupported: string[] }}
 */
export function checkGrounding(answer, evidence, extraTexts = []) {
    const evidenceNumbers = [...collectEvidenceNumbers(evidence)];
    extraTexts.forEach((t) => extractNumbers(t).forEach((n) => evidenceNumbers.push(n.value)));

    const claims = extractNumbers(answer).filter((n) => n.percent || !(Number.isInteger(n.value) && Math.abs(n.value) <= 10));
    const unsupported = claims.filter((c) => !evidenceNumbers.some((e) => approxEqual(c.value, e)));
    return {
        claims: claims.length,
        supported: claims.length - unsupported.length,
        unsupported: unsupported.map((u) => u.raw)
    };
}

export const percentile = (values, p) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
};
