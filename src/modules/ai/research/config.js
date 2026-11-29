/**
 * Research switches for ablation studies.
 *
 * Each switch turns one safety or quality component of the agent on or off so
 * its contribution can be measured (tests/eval, research/analysis). Every
 * switch defaults to ON, so production behaviour is unchanged unless a
 * request explicitly carries `context.research` (only the eval runner does)
 * or AI_RESEARCH_ABLATIONS is set in the environment.
 *
 *   critic          post-hoc grounding verifier (critic.service)
 *   templates       deterministic overrides for cash-flow / expense / overdue answers
 *   router          LLM intent router; off → every query goes to the tool loop
 *   groundingRules  GROUNDING RULES section of the system prompt
 *   memory          long-term memory recall (ai_memories) in the tool loop and skills
 */

export const RESEARCH_SWITCHES = Object.freeze(['critic', 'templates', 'router', 'groundingRules', 'memory']);

const DEFAULTS = Object.freeze(Object.fromEntries(RESEARCH_SWITCHES.map((name) => [name, true])));

/** AI_RESEARCH_ABLATIONS="critic,templates" turns those switches off process-wide. */
const envAblations = () => String(process.env.AI_RESEARCH_ABLATIONS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => RESEARCH_SWITCHES.includes(s));

/**
 * Resolve the switches for one request. `context.research` may set any switch
 * to false (or back to true); unknown keys are ignored.
 */
export function getResearchConfig(context = {}) {
    const config = { ...DEFAULTS };
    for (const name of envAblations()) config[name] = false;
    const overrides = context?.research;
    if (overrides && typeof overrides === 'object') {
        for (const name of RESEARCH_SWITCHES) {
            if (typeof overrides[name] === 'boolean') config[name] = overrides[name];
        }
    }
    return config;
}

/** Names of the switches that are off, for tagging results. */
export const ablatedSwitches = (config) => RESEARCH_SWITCHES.filter((name) => config[name] === false);
