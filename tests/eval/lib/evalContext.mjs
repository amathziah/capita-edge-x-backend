import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-case recording context. The runner wraps each case in `caseStore.run()`,
 * so tool calls, DB writes and emails made anywhere in the agent (including
 * parallel tool calls and skills) are attributed to the right case.
 */
export const caseStore = new AsyncLocalStorage();

export const currentCase = () => caseStore.getStore() || null;

export const newCaseRecord = () => ({
    toolCalls: [],   // { tool, args, ok, result | error, ms }
    writes: [],      // { table, op, payload }
    emails: []       // { method, args }
});
