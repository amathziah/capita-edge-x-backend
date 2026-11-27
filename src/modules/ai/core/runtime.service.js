import { GoogleGenerativeAI } from '@google/generative-ai';
import circuitBreakerService from '../../../core/services/circuitBreaker.service.js';
import { MODEL_FALLBACK_CHAIN } from '../infra/modelRouter.service.js';

// Error code for the in-process token bucket. It is deliberately NOT retryable:
// every model shares the same bucket, so falling through the chain would just
// fail again on each model.
export const LOCAL_RATE_LIMIT_CODE = 'ELOCALRATE';

class AIRuntimeService {
    constructor({ apiKey } = {}) {
        this.apiKey = apiKey;
        this.pendingRequests = new Map();
        this.reportedConfigErrors = new Set();
        // Per-process bucket. One chat turn can spend several tokens (router,
        // tool turns, critic), so capacity is sized for ~15 chats/minute.
        this.rateBucket = {
            tokens: 120,
            maxTokens: 120,
            refillRate: 60,
            lastRefill: Date.now(),
        };

        if (!apiKey || apiKey === 'your_gemini_api_key_here') {
            console.warn('⚠️  Gemini API key not configured. AI features will use fallback logic.');
            this.genAI = null;
        } else {
            this.genAI = new GoogleGenerativeAI(apiKey);
            console.log('📡 AI Service Activated — model fallback routing enabled');
        }
    }

    hasModelClient() {
        return Boolean(this.genAI);
    }

    canMakeRequest() {
        const now = Date.now();
        const elapsed = (now - this.rateBucket.lastRefill) / 60000;
        const refill = Math.floor(elapsed * this.rateBucket.refillRate);
        if (refill > 0) {
            this.rateBucket.tokens = Math.min(this.rateBucket.maxTokens, this.rateBucket.tokens + refill);
            this.rateBucket.lastRefill = now;
        }
        return this.rateBucket.tokens > 0;
    }

    consumeToken() {
        this.rateBucket.tokens = Math.max(0, this.rateBucket.tokens - 1);
    }

    /**
     * Model for short one-shot calls (router, critic, skill narration, JSON
     * tasks). Thinking is off by default on Gemini 2.5: its thinking tokens
     * count against maxOutputTokens, and on these short formatting tasks it
     * used ~95% of the budget and truncated the visible output (measured by
     * tests/eval). Pass thinkingBudget > 0 to opt back in.
     */
    getModel(modelName, isJson = false, { maxOutputTokens, thinkingBudget = 0 } = {}) {
        if (!this.genAI) return null;

        const generationConfig = isJson ? {
            maxOutputTokens: maxOutputTokens || 800,
            responseMimeType: 'application/json'
        } : {
            maxOutputTokens: maxOutputTokens || 1500,
            temperature: 0.7,
        };
        // Only 2.5-series models accept thinkingConfig; older models reject it.
        if (/^gemini-2\.5/.test(modelName)) {
            generationConfig.thinkingConfig = { thinkingBudget };
        }

        return this.genAI.getGenerativeModel({ model: modelName, generationConfig });
    }

    getModelWithTools(modelName, { tools, systemInstruction, maxOutputTokens = 1500, temperature = 0.4 } = {}) {
        if (!this.genAI) return null;

        return this.genAI.getGenerativeModel({
            model: modelName,
            systemInstruction,
            tools: tools ? [{ functionDeclarations: tools }] : undefined,
            generationConfig: {
                maxOutputTokens,
                temperature,
            }
        });
    }

    isCircuitOpen() {
        return MODEL_FALLBACK_CHAIN.every(model => circuitBreakerService.isOpen(`gemini:${model}`));
    }

    _takeToken() {
        if (!this.canMakeRequest()) {
            const error = new Error('AI is handling too many requests right now. Please retry in a few seconds.');
            error.status = 429;
            error.code = LOCAL_RATE_LIMIT_CODE;
            throw error;
        }
        this.consumeToken();
    }

    async generateContent(modelName, model, request) {
        this._takeToken();
        return circuitBreakerService.fire(`gemini:${modelName}`, {
            fn: () => model.generateContent(request)
        });
    }

    /**
     * Streaming variant. The breaker guards opening the stream; chunk-level
     * failures surface to the caller while iterating `result.stream`.
     */
    async generateContentStream(modelName, model, request) {
        this._takeToken();
        return circuitBreakerService.fire(`gemini:${modelName}`, {
            fn: () => model.generateContentStream(request)
        });
    }

    async executeWithLock(key, fn) {
        if (this.pendingRequests.has(key)) {
            console.log(`📡 Sharing in-flight request for: ${key}`);
            return this.pendingRequests.get(key);
        }

        const promise = (async () => {
            try {
                return await fn();
            } finally {
                this.pendingRequests.delete(key);
            }
        })();

        this.pendingRequests.set(key, promise);
        return promise;
    }

    isRetryable(error, modelName = null) {
        if (!error) return false;
        if (error.code === LOCAL_RATE_LIMIT_CODE) return false;

        const msg = error.message?.toLowerCase() || '';
        const status = error.status || error.statusCode || 0;

        const isTransient = (
            error.code === 'EOPENBREAKER' ||
            status === 429 || status === 503 ||
            msg.includes('429') || msg.includes('quota') ||
            msg.includes('overloaded') || msg.includes('rate limit') ||
            msg.includes('service unavailable') || msg.includes('high demand') ||
            msg.includes('temporarily unavailable')
        );
        if (isTransient) return true;

        // A model that is missing or retired should not take the product down,
        // so fall through to the next model, but report it loudly (once per
        // model) because it is a configuration error, not load.
        const isModelConfigError = status === 404 || (msg.includes('models/') && (msg.includes('not found') || msg.includes('not supported')));
        if (isModelConfigError) {
            const key = modelName || msg.slice(0, 80);
            if (!this.reportedConfigErrors.has(key)) {
                this.reportedConfigErrors.add(key);
                console.error(`[AI Runtime] Model configuration error${modelName ? ` for ${modelName}` : ''}: ${error.message}. Falling back to next model — fix MODEL_FALLBACK_CHAIN.`);
            }
            return true;
        }

        return false;
    }
}

export default AIRuntimeService;
