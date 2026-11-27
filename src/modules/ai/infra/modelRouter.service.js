// Ordered fallback chain based on actual Gemini Tier-1 rate limits:
//   gemini-2.5-flash      → 1K RPM, 10K RPD  (primary)
//   gemini-2.5-flash-lite → 4K RPM, unlimited (high-headroom fallback)
//   gemini-2.0-flash      → 2K RPM, unlimited (last resort)
// Every plan tier uses the same chain: tiers are gated by query count and
// features, not by model quality.
const MODEL_TIERS = {
    flash: { name: 'gemini-2.5-flash', maxTokens: 65536, contextWindow: 1_000_000 },
    flashLite: { name: 'gemini-2.5-flash-lite', maxTokens: 65536, contextWindow: 1_000_000 },
    flash20: { name: 'gemini-2.0-flash', maxTokens: 65536, contextWindow: 1_000_000 }
};

export const MODEL_FALLBACK_CHAIN = [
    MODEL_TIERS.flash.name,
    MODEL_TIERS.flashLite.name,
    MODEL_TIERS.flash20.name,
];

/** Returns the fallback chain with `preferred` moved to the front. */
export const chainStartingWith = (preferred) => (
    MODEL_FALLBACK_CHAIN.includes(preferred)
        ? [preferred, ...MODEL_FALLBACK_CHAIN.filter(m => m !== preferred)]
        : [...MODEL_FALLBACK_CHAIN]
);

class AIModelRouterService {
    getAvailableModels() {
        return MODEL_TIERS;
    }

    getFallbackChain() {
        return MODEL_FALLBACK_CHAIN;
    }
}

export default new AIModelRouterService();
