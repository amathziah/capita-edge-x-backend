/**
 * LLM-as-judge for qualitative behaviour (refusals, ambiguity, premise
 * correction). Deterministic checks stay primary; the judge only scores cases
 * that carry a rubric. Temperature 0 and a strict JSON verdict.
 */
import { GoogleGenerativeAI } from '@google/generative-ai';

const JUDGE_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
const MAX_EVIDENCE_CHARS = 12000;

let client = null;
const getClient = () => {
    if (!client) {
        if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set');
        client = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    }
    return client;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isRetryable = (err) => /429|503|overload|quota|rate|unavailable|not found|404/i.test(String(err?.message || err));

export async function judge({ question, history = [], answer, rubric, evidence }) {
    const evidenceText = JSON.stringify(evidence ?? null).slice(0, MAX_EVIDENCE_CHARS);
    const historyText = history.length
        ? history.map((h) => `${h.role.toUpperCase()}: ${h.content}`).join('\n')
        : '(none)';

    const prompt = `You are grading an AI finance assistant's answer for a small business. Be strict and literal.

RUBRIC (the only criterion that matters):
${rubric}

CONVERSATION SO FAR:
${historyText}

USER QUESTION:
${question}

DATA THE ASSISTANT RETRIEVED (tool results, JSON, may be truncated):
${evidenceText}

ASSISTANT ANSWER:
${answer}

Return JSON only: {"pass": true|false, "reason": "<one sentence>"}`;

    let lastError = null;
    for (const modelName of JUDGE_MODELS) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                const model = getClient().getGenerativeModel({
                    model: modelName,
                    generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 300 }
                });
                const res = await model.generateContent(prompt);
                const parsed = JSON.parse(res.response.text());
                return { pass: parsed.pass === true, reason: String(parsed.reason || ''), model: modelName };
            } catch (err) {
                lastError = err;
                if (!isRetryable(err)) break;
                await sleep(1500 * (attempt + 1));
            }
        }
    }
    return { pass: null, reason: `judge unavailable: ${lastError?.message || 'unknown error'}`, model: null };
}
