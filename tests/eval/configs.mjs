/**
 * Named agent configurations for ablation studies (see src/modules/ai/research/config.js).
 *
 *   npm run eval:ai -- --config no_critic --repeat 3
 *
 * Each entry is the `context.research` object passed to the orchestrator.
 * Switches not listed stay on.
 */
export const CONFIGS = {
    full: {},
    no_critic: { critic: false },
    no_templates: { templates: false },
    no_router: { router: false },
    no_grounding_rules: { groundingRules: false },
    no_memory: { memory: false },
    // Everything that guards grounding removed: what the bare tool loop does alone.
    minimal: { critic: false, templates: false, groundingRules: false }
};

export const DEFAULT_CONFIG = 'full';
