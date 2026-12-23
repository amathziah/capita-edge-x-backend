# AI Module — Architecture Context

> Scope: `src/modules/ai/` (31 files). Updated 2026-11-29: research additions in §15.
> Purpose: working context for anyone (human or agent) changing the Capita AI agent.

---

## 1. One-paragraph summary

Capita's AI is a **Gemini-backed finance agent** for small businesses and freelancers. Every chat request is **authenticated → rate-limited → cache-checked → quota-reserved (Redis + Postgres, refunded on failure)** and then handed to the **Orchestrator**. The Orchestrator first calls a cheap **Intent Router** (an LLM classifier) and then takes one of three paths: (a) a **Skill**, which is a deterministic multi-step playbook with optional LLM steps and approval gates, (b) a short **scope-guard** reply for confidently unsupported questions, or (c) a **native Gemini function-calling loop** (up to 8 turns) over ~20 **read-model tools**, which streams tokens over SSE. Mutating tools only return an *approval preview*. Real side effects happen later through `/ai/actions/execute` with `approved: true`. A **Critic** LLM pass then checks the final text against the tool evidence. It flags problems but never blocks. A separate set of **structured JSON tasks** (magic-fill, audit, collection drafts, settlement, command parse) skip the orchestrator and use number-grounding validators.

---

## 2. Directory map

```
ai/
├── ai.route.js                 Express routes + 2 rate limiters (aiLimiter strict, metaLimiter relaxed)
├── controllers/
│   ├── ai.controller.js        Barrel re-export only
│   ├── shared.js               Quota gate, cost calc, org settings, AI context builder, insights LRU
│   ├── chat.controller.js      /ai/chat, /ai/chat/stream (SSE), workspaces, magic-fill, audit, insights, predict
│   ├── ops.controller.js       settlement, command, collections draft/send, budget, traces, reindex, executeAction
│   └── history.controller.js   conversations + messages CRUD (ai_conversations, ai_chat_messages)
├── core/
│   ├── ai.service.js           Facade singleton: owns Runtime, Budget, StructuredTask, LRU cache; local insights/forecast
│   ├── runtime.service.js      Gemini SDK client, token-bucket limiter, circuit breaker, in-flight dedupe, retry classifier
│   ├── orchestrator.service.js THE AGENT: route → skill | tool loop → deterministic override → critic
│   ├── critic.service.js       Grounding verifier (flash-lite, JSON), fail-open
│   └── structuredTask.service.js JSON-mode one-shot tasks + numeric grounding validators
├── intent/router.service.js    LLM intent classifier (flash-lite first) + regex heuristic fallback
├── skills/
│   ├── skillRegistry.service.js  Registry {id → {plan, execute}}
│   ├── collectionsSweep.skill.js overdue → patterns → LLM drafts → APPROVAL GATE (stops)
│   ├── monthEndClose.skill.js    payments+expenses+invoices+compliance → deterministic narrative
│   └── cashShortfallResponse.skill.js predict → overdue+spend → LLM recommendation
├── workspace/
│   ├── toolRegistry.service.js  TOOL_DEFINITIONS, Gemini functionDeclarations, executeTool switch, computed tools
│   ├── readModel.service.js     Supabase read models (invoice/payment/expense/compliance/customer workspaces)
│   └── guidedDesk.service.js    Domain "desk" UI config + workspace loader/guidance
├── actions/executor.service.js  prepareAction (preview) + execute (real mutations: customer, invoice draft, reminder email)
├── agent/session.service.js     In-memory per-conversation routing hint (current domain); not history
├── search/semantic.service.js   RAG: Gemini embeddings (768d) + Postgres hybrid RRF; keyword fallback
├── research/config.js           Ablation switches (critic, templates, router, groundingRules, memory); all default on
├── memory/memory.service.js     Long-term memory (ai_memories): remember / recall / forget / list; fails open
├── feedback/feedback.service.js Approval feedback (ai_feedback_events); edit distance; edits → procedural memories
├── controllers/research.controller.js  POST /ai/feedback, GET /ai/memories, DELETE /ai/memories/:id
└── infra/
    ├── modelRouter.service.js   MODEL_FALLBACK_CHAIN + chainStartingWith()
    ├── budget.service.js        Monthly org quota: Redis counter + Postgres RPC reservation + refund
    ├── cache.service.js         Chat response cache (memory LRU + ai_cache table)
    └── trace.service.js         ai_tool_traces logging/reading
```

Mounted in `src/server.js` as `app.use('/api', aiRoutes)` behind a global `authenticateUser` middleware, so every route needs `req.user` (`id`, `organizationId`).

---

## 3. Models & the fallback chain

`infra/modelRouter.service.js`:

```js
MODEL_FALLBACK_CHAIN = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']
```

Used by:
- `ai.service.js`: `tierModels` maps **every** tier to the same chain. Gating is by features and query count, not by model quality.
- `runtime.isCircuitOpen()`: true only when **all** models in the chain have an open breaker (`gemini:<model>`).
- `orchestrator._modelTurn` / `_llmCall`: walk the chain on retryable errors.
- `intent/router`: `chainStartingWith('gemini-2.5-flash-lite')`.
- `critic`: hardcoded `gemini-2.5-flash-lite`, with no fallback.
- `structuredTask`: walks `this.models` (= the chain).
- Embeddings: `gemini-embedding-001` (raw `fetch`, not the SDK).

**Retry semantics** (`runtime.isRetryable(err, modelName)`): 429/503, quota/overload/rate-limit text, and `EOPENBREAKER` are retryable. A model 404 (`status 404`, or a `models/… not found` message) is also retryable, so a retired model doesn't take the product down, but it is logged as a configuration error once per model. The local bucket error (`code: 'ELOCALRATE'`) is **not** retryable, because every model shares the bucket.

**Rate limiting** (in-process, per Node instance): token bucket with 120 max and a refill of 60/min. Each `generateContent` / `generateContentStream` call takes one token. One chat uses router (1) + loop turns (≤8, usually 2) + critic (1).

## 4. Request lifecycle — `/api/ai/chat`

```
authenticateUser (server.js)
 → aiLimiter (express-rate-limit, keyed by user id)
 → chat.controller.processChat
    1. prepareChat:
         assertConversationOwnership(conversationId)          // ai_conversations, org+user scoped
         resolveConversationHistory(req, conversationId, body.history)
           conversationId → last 20 ai_chat_messages from DB (trusted)
           none           → client history, normalised ({role, content|text|parts}), capped
         getAIContext(...)                                    // org settings, currency, planTier, fiscal year (Apr–Mar)
    2. orchestrator.getCachedResponse(query, context)        // hit → persist + return, NO quota used
    3. checkAICreditLimit → aiService.reserveQuery           // reserves a slot; returns {reservation}
         budget.service.reserveQuery: Redis INCR (seeded from get_ai_quota_usage) + RPC reserve_ai_quota
    4. withAICredit(req, credit, () => orchestrator.processQuery(query, context))
         throws → releaseAICredit → budget.releaseQuery (Redis DECR + RPC release_ai_quota)
    5. recordAIUsage → ai_requests (tokens summed over every model call, INR cost)
    6. persistChatExchange → ai_conversations (if new) + 2 ai_chat_messages (with data)
    7. res.json(response)   // includes conversationId, traceId
```

The frontend stores the returned `conversationId` in sessionStorage and sends it on each turn, so later turns get history from the database. New Chat clears it.

### Orchestrator._execute (shared by processQuery and processQueryStream)

```
traceId, usageMeter, requestContext = {...context, readCache: new Map()}   // per-request read memo
session = sessionManager.getOrCreateSession(org, user, conversationId)      // routing hint only
trace 'plan' (fire-and-forget)
{route, skillId, intent, usage} = _classifyAndRoute(...)   → usageMeter.add(router usage)
trace 'route'
route: 'skill' → _runSkill | 'unsupported' → _runUnsupported | 'tool_loop' → _runAgenticLoop
result.usage = usageMeter.value    // router + every tool turn + skill LLM steps + critic
session.addMessage(user/assistant)
cache.set only if intent==='conversational' && !grounded && !action
```

### Routing (`_classifyAndRoute`)

1. `intentRouter.classify()` returns `{intent, domain, suggestedSkill, confidence, reasoning, source}`.
   - intents: `conversational | data_question | skill_invocation | unsupported`
   - domains: `invoices | payments | expenses | compliance | customers | null`
   - If there's no client or the circuit is open, it uses the regex `_heuristicFallback` (confidence 0.4).
2. **Guard:** if the suggested skill is `collections_sweep` but the query has no action verb (`chase|send|draft|remind|follow up|queue|...`), the request is downgraded to `tool_loop`. A read-only overdue question should not trigger drafting.
3. If `intent === 'skill_invocation' && suggestedSkill && confidence >= 0.7`, the route is `skill`.
4. If `intent === 'unsupported'`, the source is the model (not the regex heuristic) and `confidence >= 0.7`, the route is `unsupported`. That returns a fixed scope-guard reply (`provider: 'capita:scope_guard'`) without the tool loop.
5. Otherwise the route is `tool_loop` (this includes conversational questions; the model simply doesn't call tools).

### Tool loop (`_runAgenticLoop`)

- `_assertWithinPlan` (non-incrementing plan check) and `_assertEngineAvailable` (model client, circuit, bucket).
- System prompt: `buildSystemPrompt(context)` sets persona "Capita", currency, segment, tax system (GST/TDS if INR), the 5 workspaces, the skill list, tool-use rules, proactive behaviour, response style, and **grounding rules**. For cash questions it points to `get_cash_flow_trend`, explains that `predict_cash_shortfall` only reports whether a forecast is possible, and suggests the `cash_shortfall_response` skill.
- Tools: **all** `getGeminiFunctionDeclarations()` on every turn. Config: `maxOutputTokens 1200`, `temperature 0.4`.
- History: `_historyToGeminiContents` accepts `{role, content|text|parts}`, merges consecutive same-role turns, starts on a user turn, drops a trailing unanswered user turn, and keeps ≤10 turns of ≤4000 chars.
- Each turn goes through `_modelTurn` (walks the chain; when streaming, it only falls back if no text has been emitted yet). Function calls run **in parallel** via `_runTool`. After 8 turns with no final text, one more call is made **without tools**.
- **Streaming:** text from the final turn is emitted as `token` events, **unless** `_renderGroundedFinanceAnswer` would replace it given the tool results so far. In that case tokens are suppressed, so the user never sees text that gets swapped.
- Post-processing:
  1. `_findFirstUiTool` + `_enrichWorkspace` (through `guidedDesk.getWorkspace` with the org's `businessType` and the request's memoized reader, so the table isn't scanned again).
  2. **Deterministic override** `_renderGroundedFinanceAnswer` for cash-flow / expense / overdue queries.
  3. Action payload for `APPROVAL_REQUIRED_ACTIONS` previews → `{type, result, requiresApproval:true}`.
  4. Critic `verify()`; its usage is added to the meter.
- Returns `{text, usage, action, provider:'gemini:<model>', data:{type, workspace, confidence, grounded, domain, toolsUsed, provenance, critic, intent}, budget, traceId}`.

### Skill path (`_runSkill`)

```
_assertWithinPlan(org)          // no circuit check: skills fall back to deterministic text without a model
plan   = skillRegistry.planSkill(id, {...context, query})
runners = { callTool: _runTool (traced, emits status), callLLM: _llmCall (chain walk, usage metered) }
result = skillRegistry.executeSkill(id, plan, ctx, runners)
text   = _narrateSkill(...)
critic.verify(...) on completed tool/mutation steps (usage metered)
return provider 'capita:skill', data.type 'skill_run', data.skill {id,label,steps,drafts,narrative,recommendation,requiresApproval,...}
```

### `/ai/chat/stream` (SSE)

- Same preamble as `/ai/chat` (ownership → trusted history → context → cache → quota).
- `processQueryStream` bridges `_execute`'s `emit` callback into an async generator:
  - `{type:'status', stage:'routing'|'routed'|'skill'|'tool'|'verifying', ...}`: progress (the current frontend ignores these).
  - `{type:'token', text}`: real tokens from the final model turn.
  - `{type:'complete', text, action, usage, provider, conversationId, traceId, budget, data, cached}`: authoritative final payload. The frontend replaces streamed text with `complete.text`.
- On `complete`: usage is recorded and the exchange (including `data`) is saved **even if the client disconnected**.
- An error before `complete` refunds the reservation. Before headers are sent it returns JSON; after that it sends an `{type:'error'}` event.

## 5. Tools (`workspace/toolRegistry.service.js`)

Every tool returns `{ data, meta }`. `_runTool` wraps it as `{ok, data, meta}` or `{ok:false, error}` and traces it with stage `tool` or `error`.

**Per-request memo:** `toolRegistry._read(context, method, ...args)` caches read-model promises in `context.readCache` (created by `_execute`). Parallel tools and composite tools (`get_business_metrics_summary`, `get_cash_flow_trend`, skills, workspace enrichment) share one scan per read model per request. `readModel.getOrganizationContext` also has a 5s cross-request cache.

**Customer arguments:** `resolveCustomer(org, ref)` accepts a UUID or a name (exact match wins, otherwise a single partial match). If the name is ambiguous it returns `{customerResolved:false, status:'ambiguous', candidates}` so the model can ask which customer was meant.

| Tool | Backing | UI component | Notes |
|---|---|---|---|
| get_dashboard_snapshot | readModel.getDashboardSnapshot (analytics) | – | all-time; **safeToSpend/cashOnHand nulled out** on purpose |
| get_recent_activity | last 5 invoices/payments/expenses | – | |
| get_invoice_workspace | readModel.getInvoiceWorkspace | ai_domain_invoices | loads all invoices (paged 1000), memoized per request |
| get_payment_workspace | readModel.getPaymentWorkspace | ai_domain_payments | month / quarter / rolling-3 aggregates |
| get_expense_workspace | readModel.getExpenseWorkspace | ai_domain_expenses | month / quarter / 3-mo / all-time categories |
| get_compliance_workspace | all compliance_tasks (paged) | ai_domain_compliance | pending+past-due is re-labelled overdue; `upcomingTasks` = all open tasks in the next 30 days |
| get_knowledge_base(query) | semantic.search | – | hybrid RAG |
| get_customer_insights | analytics.getCustomerInsights | ai_domain_customers | |
| get_customer_details(customerId) | resolveCustomer → analytics.getCustomerIntelligence | ai_domain_customers | ID or name |
| get_overdue_invoices | readModel.getOverdueReceivables | ai_domain_invoices | ageing buckets 0–30/31–60/60+; list in `overdueInvoices` |
| get_cash_flow_trend | payments+expenses workspaces | – | period parsed from `context.query`; older periods are "unavailable" |
| get_profitability_analysis | snapshot | – | **always `profitAvailable:false`** (no ledger) |
| get_customer_payment_history(customerId) | resolveCustomer → payments ⋈ invoices + the customer's invoices | ai_domain_customers | latest 20, with `daysLate` per payment; also `openInvoices` (status, balanceDue, daysOverdue) and `outstandingBalance` |
| get_expense_category_breakdown | expense workspace | ai_domain_expenses | `categories` = **this month** |
| get_upcoming_deadlines | compliance `upcomingTasks` | ai_domain_compliance | uncapped |
| get_business_metrics_summary | snapshot+payments+invoices | – | `invoiceCollectionRatePercent` = paid ÷ issued (non-draft) invoices |
| predict_cash_shortfall | stub | – | **always `forecastAvailable:false`** (no verified cash balance in the schema) |
| get_payment_patterns | payments ⋈ invoices (last 365 days, completed) | ai_domain_customers | reliability = avg days paid **after invoice due date** (≤5 reliable, ≤30 slow, else irregular; <2 data points = insufficient_data) |
| create_customer / create_invoice_draft / send_reminder | executor.prepareAction | – | preview only (`APPROVAL_REQUIRED_ACTIONS`) |

Schema facts the tools rely on:
- `payments` has **`invoiceId`**, not `customer_id`. The customer and due date come from the joined invoice (`invoices!inner(...)`).
- Stored invoice `status` uses canonical values (`draft/sent/paid/void/…`, legacy `overdue`→`sent`). Overdue, paid and collectible status is **computed** by `invoices/invoiceStatus.service.js` (`resolveInvoiceStatus`, `isCollectibleInvoice`, `getDaysOverdue`). Never filter on `status = 'overdue'` in SQL.
- There is **no bank/opening balance** (so no cash-on-hand, runway or forecast) and **no ledger** (so no profit or margin; say "net recorded cash movement").
- Money math uses `toDecimal` (`core/lib/financialMath.js`).

## 6. Skills

Contract (`skillRegistry`): `{ id, label, trigger, domain, destructive, plan(ctx), execute(plan, ctx, {callTool, callLLM}) }`. Step kinds are `tool | llm | approval | mutation`. Statuses are `pending | completed | failed | skipped | awaiting_approval`. The `trigger` text is injected into the intent-router prompt.

| Skill | Flow | Notes |
|---|---|---|
| `collections_sweep` (destructive) | get_overdue_invoices → (empty? `completed_empty`) → get_payment_patterns → one batched JSON LLM call drafts ≤10 messages → **stop at `approval_gate`** (`awaiting_approval`) | Drafts carry `invoiceId`. The LLM may only write subject/message (matched back by invoice number); amounts and IDs come from the DB. The `send_reminders` step runs via **`POST /api/ai/skills/collections_sweep/send`** (`executeVia` on the step), wired to the skill card's Send button. |
| `month_end_close` | parse period from query (month / quarter-to-date / rolling-3; last quarter or another Q = unsupported) → 4 tools in parallel → deterministic narrative | The `synthesise` step is labelled `llm` but is deterministic. |
| `cash_shortfall_response` | predict → if a real forecast says healthy, stop → otherwise cash-flow trend (3 months) + overdue + spend in parallel → LLM 4-step action plan (deterministic fallback) | With no verified balance (the current state) it still produces a plan from real receivables and spend. It labels cash movement as "not a bank balance" and never states a runway. |

## 7. Mutations & approval model (human-in-the-loop)

`APPROVAL_REQUIRED_ACTIONS = ['create_customer', 'create_invoice_draft', 'send_reminder']` (exported from `actions/executor.service.js`, and used by the orchestrator, `executeAction`, and `executor.execute`).

1. In the agent loop, mutating tools call `executor.prepareAction()`, which returns `{status:'approval_required', type, data}`. **No DB writes happen.**
2. The orchestrator surfaces this as `response.action = {type, result, requiresApproval:true}`.
3. The frontend confirms and then sends `POST /ai/actions/execute {action, approved:true}`. Approval is checked in the controller and in the executor. Results with `status` `error` or `action_required` become a 400.
4. Executor behaviour:
   - `create_customer`: dedupes by email, then inserts.
   - `create_invoice_draft`: requires email, address, and items with valid amounts. It resolves the customer by id, then email, then name via `findCustomerByName` (wildcards escaped; reports ambiguous matches). If no customer exists it returns `action_required` + `open_customer_modal`. It inserts a draft invoice + items.
   - `send_reminder`: resolves the customer (ambiguity reported) or the invoice number, loads candidate invoices, keeps only `isCollectibleInvoice` ones (most overdue first), and emails `buyer.email` via `sendPaymentReminder` with the org's `business_name`.
5. `POST /ai/collections/send {invoiceId, subject, body, approved:true}`: subject and body are validated (≤200 / ≤5000 chars); the body is **HTML-escaped**; the invoice must be collectible; recipient = customer email or buyer email. A `notifications` row is added.
6. `POST /ai/skills/collections_sweep/send {drafts:[{id, invoiceId, subject, message}], approved:true, traceId?}`: up to 10 drafts, sent one at a time, each re-validated like (5). Returns per-draft `sent/failed` results plus a `final` trace.

## 8. Structured JSON tasks (`core/structuredTask.service.js`)

These don't use the orchestrator. They are one-shot JSON-mode calls (`getModel(name, true)`, which sets `maxOutputTokens 800` and `responseMimeType: application/json`). `getModel` turns Gemini 2.5 thinking off by default (`thinkingBudget: 0`), because thinking tokens count against `maxOutputTokens` and truncated these short outputs. Each walks the fallback chain and goes through **validator → sanitise → cache**.

| Method | Route | Validator | Cache |
|---|---|---|---|
| parseInvoiceText | /ai/magic-fill | every number in the output must appear in the source text | `invoice` 10 min, plus an in-flight lock |
| auditInvoice | /ai/audit-invoice | riskScore 0–100, string suggestions, numbers ⊆ invoice | `invoice` 10 min |
| generateCollectionDraft | /ai/collections/generate-draft | subject/body present, numbers ⊆ invoice | `draft` 15 min |
| generateSettlementOffer | /ai/settlement, /negotiate-settlement | same as above | `draft` 15 min |
| parseCommand | /ai/command | type ∈ {create_customer, unknown} | none |

All of these refund the quota slot if they throw (`withAICredit`). Cache keys are `prefix:scope:sha256(normalized input)`, scoped `org:user`. The cache is an in-process LRU of 200 entries in `ai.service.js`.

The number-grounding check (`_extractClaimNumbers` / `_collectEvidenceFacts`) is strict. A computed number that isn't literally in the source fails validation, and a validation failure is **not** retryable, so the call throws.

Local, no-LLM endpoints: `generateInsights` (rule-based, a single "Receivables" insight) and `predictRevenue` (trailing 3-month mean). Neither consumes AI quota. `parseCommand` passes the user text to the model as a JSON string literal.

---

## 9. Critic (`core/critic.service.js`)

- Runs only when there is final text, a model client, the circuit is closed, and **at least one tool call** happened.
- Evidence = successful tool results compacted (depth ≤3, arrays ≤10).
- Prompt checks for unsupported numbers, names, dates, and claims. Generic advice is allowed.
- Output `{ok, hallucinations[≤5], confidence, usage}`. **Fail-open** on any error.
- Effect: `data.confidence` becomes `grounded_warning`, and `data.critic.hallucinations` is shown to the UI. **The text is never revised or blocked.**

---

## 10. RAG / knowledge (`search/semantic.service.js`)

- Source table `business_knowledge` → chunks in `business_knowledge_chunks` (1200 chars with 160 overlap, header = title+category+tags, `document_hash` to skip unchanged entries, stale chunks deleted).
- Embeddings: `gemini-embedding-001`, 768 dims, `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`, batched 100 at a time, behind the circuit breaker `gemini:gemini-embedding-001`. These calls **do not consume** the runtime token bucket.
- Search: RPC `hybrid_search_business_knowledge` (vector + FTS with reciprocal rank fusion), max 8 results. If that returns no results, or throws, it falls back to keyword matching on `business_knowledge`.
- Reindex: `POST /ai/knowledge/reindex {entryId?}`, run manually. Nothing in this module reindexes automatically when knowledge changes.
- `readModel.getBusinessKnowledge` is an older keyword search and is **unused**.

---

## 11. State, caching, tracing

| Concern | Where | Notes |
|---|---|---|
| Monthly quota | Redis `ai:quota:month:*` + RPCs `reserve_ai_quota` / `release_ai_quota` / `get_ai_quota_usage` (`ai_quota_counters`) | Limit from `tierConfig.getTierConfig(tier).ai.queriesPerMonth`. Tier from `organizations.plan_tier`. Reserved before model work and refunded on failure. Cache hits and local endpoints are free. |
| Cost ledger | `ai_requests` via `recordAIUsage` | Tokens are the sum of every model call in the request. |
| Chat cache | `infra/cache.service.js`: memory LRU (500) + `ai_cache` | Checked by the controller **before** quota. Only ungrounded conversational answers without actions are stored. |
| Read memo | `context.readCache` (per request) + 5s org-context cache | See §5. |
| Structured cache | `ai.service.js` LRU (200) | Per process. |
| Insights cache | `controllers/shared.js` `InsightsLRUCache` (200, ≤30 min) | |
| Sessions | `agent/session.service.js` | In-memory routing hint keyed by org:user:conversation (30 min idle, max 5000). Requests without a conversation get an ephemeral, unstored session. The `ai_sessions` table is unused. |
| Conversation history | `ai_conversations`, `ai_chat_messages` | Source of truth when `conversationId` is sent; see §4. |
| Traces | `ai_tool_traces` | Stages: `plan`, `route` (fire-and-forget), `tool`, `error`, `final`. |

Everything except Redis and Supabase is **process-local** (rate bucket, caches, sessions, in-flight dedupe).

## 12. HTTP surface (`ai.route.js`, all under `/api`)

| Method | Path | Limiter | Handler | Quota |
|---|---|---|---|---|
| POST | /ai/chat | ai | processChat | ✔ (not on cache hit) |
| POST | /ai/chat/stream | ai | processChatStream (SSE, no asyncHandler) | ✔ |
| GET | /ai/workspaces/:domain | meta | getDomainWorkspace | – |
| POST | /ai/magic-fill | ai | magicFill | ✔ |
| GET | /ai/insights | ai | getInsights (rule-based) | – |
| GET/POST | /ai/predict-revenue | ai | predictRevenue (local) | – |
| GET | /ai/usage | meta | getAIUsageStatus | – |
| POST | /ai/command | ai | processCommand | ✔ |
| POST | /ai/audit-invoice | ai | auditInvoice | ✔ |
| GET | /ai/conversations, /ai/conversations/:id | ai | history | – |
| GET/DELETE | /ai/history | ai | history (delete removes messages and conversations) | – |
| GET | /ai/traces, /ai/traces/:traceId | meta | traces | – |
| POST | /ai/knowledge/reindex | ai | reindexKnowledge | – |
| POST | /ai/actions/execute | ai | executeAction (approval required) | – |
| GET | /ai/config | meta | persona meta/actions (`core/config/personas.js`) | – |
| GET | /ai/budget | meta | getBudget | – |
| POST | /ai/collections/generate-draft | ai | generateCollectionDraft | ✔ |
| POST | /ai/collections/send | ai | sendCollectionReminder (approval required) | – |
| POST | /ai/skills/collections_sweep/send | ai | sendCollectionSweep (approval required) | – |
| POST | /negotiate-settlement, /ai/settlement | ai | negotiateSettlement | ✔ |
| POST | /ai/feedback | meta | recordFeedback (approve/edit/reject/dismiss of agent output) | – |
| GET | /ai/memories | meta | listMemories ("what Capita remembers") | – |
| DELETE | /ai/memories/:id | meta | deleteMemory | – |

`/ai/workspaces/:domain` + `guidedDesk`: the desk config is picked **per request** from the org's `businessType` (or `?persona=`). Freelancers (`solopreneur`) get simplified labels for invoices/payments/expenses. All five domains always resolve, falling back to the full desk.

---

## 13. External dependencies (outside this module)

- `core/database/supabase.js` (service client; scoping is by manual `.eq('organization_id', …)`)
- `core/services/redis.service.js` (`get`, `setNx`, `incrementWithTTLStrict`, `decrementStrict`)
- `core/services/circuitBreaker.service.js` (`fire(key, {fn})`, `isOpen(key)`)
- `core/services/email.service.js` (`sendCustomEmail`, `sendPaymentReminder`)
- `core/config/{constants, tierConfig, personas}.js`
- `core/lib/financialMath.js` (`toDecimal`, decimal.js-style)
- `core/utils/{formatting, configUtils}.js`
- `modules/analytics/analytics.service.js`
- `modules/invoices/invoiceStatus.service.js`
- `@google/generative-ai` SDK; env `GEMINI_API_KEY`

DB objects used: tables `ai_requests, ai_conversations, ai_chat_messages, ai_sessions, ai_cache, ai_tool_traces, organizations, organization_configs, invoices, invoice_items, customers, payments, expenses, compliance_tasks, notifications, business_knowledge, business_knowledge_chunks`; RPCs `get_ai_quota_usage, reserve_ai_quota, release_ai_quota, hybrid_search_business_knowledge` (`release_ai_quota` is added by `database/migrations/20261128_release_ai_quota.sql`).

---

## 14. Fix log (2026-11-28) and remaining gaps

**Fixed**
1. Token usage undercounted → a usage meter sums router, every tool turn, skill LLM steps, and critic.
2. Quota burned by cache hits, local endpoints, and failures → cache is checked before reserving; insights and predict-revenue are free; `release_ai_quota` refunds on failure (migration `20261128_release_ai_quota.sql`).
3. Rate bucket drained / synthetic 429 cascaded → bucket is 120 / 60 per min, and `ELOCALRATE` is not retryable.
4. 404 retried silently → still falls back, but logs a configuration error once per model.
5. Fake streaming → real `token` events from the final turn, `status` progress events, suppression when a template overrides, cache used, `data` and `traceId` persisted and forwarded.
6. Cash shortfall skill dead → builds an action plan from real receivables and spend; it also read the wrong overdue field (`overdue` vs `overdueInvoices`), which is fixed.
7. Collections sweep never sent → drafts carry `invoiceId`; new `/ai/skills/collections_sweep/send`; the frontend Send button now calls it and shows per-draft failures (it used to fake success).
8. `unsupported` intent → confident model classification returns a scope-guard reply.
9. History: the frontend `{role, parts}` shape was silently dropped (the model saw **no** history) → normalised. DB history is used when a `conversationId` is sent, and the frontend now reuses the conversationId (it used to create a new conversation per message).
10. Customer tools accepted names but only matched IDs → `resolveCustomer`.
11. Tool quirks: `get_payment_patterns` / `get_customer_payment_history` queried a nonexistent `payments.customer_id` → join via `invoiceId`, lateness vs due date; deadlines uncapped; compliance unbounded; collection rate is a real percentage.
12. Global `DESK_CONFIG` → per-request config; compliance/customers workspaces work.
13. Unescaped email HTML / missing body check → escaped and validated.
14. Ambiguous `ilike` + `maybeSingle` → `findCustomerByName` (escaped, ambiguity reported). `send_reminder` by customer filtered on stored `status='overdue'`, which never matches → uses computed collectibility.
15. `parseCommand` prompt interpolation → JSON string literal.
16. Repeated full-table scans → per-request read memo + org-context cache.
17. Awaited `plan` trace → fire-and-forget.
18. Dead code removed (complexity router, sanitiseHistory, session persistence helpers, cache invalidate/preload/cleanup, guided-choice builder, unused read-model methods, ai.service wrappers including `openCircuit`, which called a nonexistent method, pdfService import). The frontend New Chat crash (calls to undefined `setCanvas*`) is also fixed.

**Fixed by the eval (2026-11-28, `tests/eval/`)**
19. Off-topic requests (a poem) were answered → router `unsupported` covers off-topic; system prompt SCOPE section.
20. Over-refusal of finance definitions ("What is GST?") → grounding rule scoped to this business's data; definitions explicitly allowed.
21. False premises not corrected → `get_customer_payment_history` returns open invoices; premise-check rule in the prompt.
22. Skill LLM output truncated and shown mid-sentence (2.5-flash thinking used ~95% of the budget) → `_llmCall` rejects `finishReason: MAX_TOKENS` (retry larger, then deterministic fallback); `getModel` disables thinking for short calls; cash skill budget 700 → 1500.
23. Draft invoices counted as receivables → explicit rule.
24. History requests answered with averages only → list individual records first.

**Remaining / not addressed**
- Read models still load **all** rows per org once per request. A large org needs SQL aggregates or materialized views.
- Rate bucket, caches and sessions are per process. Horizontal scaling needs Redis-backed equivalents.
- The critic only flags; it doesn't revise.
- `predict_cash_shortfall` stays a stub until the schema records a verified cash balance.
- With no `conversationId`, the model still trusts client-sent history (it only affects the caller's own answer).
- The frontend ignores `status` events (could show progress).
- Eval harness in `tests/eval/` (see its README): 37 golden cases run the real agent against an in-memory fixture. Baseline 71/74 over 2 runs. Open flaky cases: follow-ups answered without a tool lookup, unknown-customer wording, and an occasional router misroute to month_end_close.
- `gemini-2.0-flash` (last in `MODEL_FALLBACK_CHAIN`) now returns 404 (retired by Google), so the chain effectively has two models.
- The critic over-flags (about 10 false alarms per 57 runs in the eval) and has hallucinated a claim once. It only flags, so the cost is tokens.

## 15. Research additions (2026-11-29, see `research/README.md`)

- **Ablation switches** (`research/config.js`): `getResearchConfig(context)` reads `context.research` (set only by the eval runner) and `AI_RESEARCH_ABLATIONS`. Off-switches skip the critic (`_verify`), templates (`_renderGroundedFinanceAnswer` returns null), the router (everything → tool_loop), the GROUNDING RULES prompt section, or memory recall. Ablated requests are tagged `data.ablations` and never cached.
- **Memory**: `_runAgenticLoop` calls `_recallMemories(query)` and appends `formatForPrompt(memories)` ("may be outdated; figures still come from tools") to the system prompt; `data.memories` lists what was used; such answers are never cached. Skills receive a `recallMemories` runner (null when memory is off). `collections_sweep` recalls per-customer procedural memories and passes them as `preferences` (tone/wording only); drafts carry `customerId` and `personalizedWith`. `recall` returns immediately for orgs without memories (cached 60 s `hasAny`), so they pay no embedding call.
- **Feedback**: `sendCollectionReminder`, `sendCollectionSweep` (sent drafts + `rejected` list) and approved `executeAction` log events in the background via `logFeedback`; the client reports rejections/dismissals through `POST /ai/feedback`. `learn()` turns edits ≥ 0.15 (word-level) and rejections of customer reminders into procedural memories (one-sentence model summary, deterministic fallback).
- **Tables**: `ai_feedback_events`, `ai_memories` (+ HNSW index) and RPC `match_ai_memories` (SECURITY DEFINER, backend-only) from `database/migrations/20261129_ai_memory_feedback.sql`.
- **Fixes**: `get_overdue_invoices` rows now include `customerId`; customer tools accept `customerId`, `customerName`, `customer` or `name` (Gemini sometimes sends an undeclared `customerName`).
- **Eval**: `--config <name>` (`tests/eval/configs.mjs`), `eval:ablations`, results store `config`, `git` and per-answer `toolArgs`; Python analysis in `research/analysis/`.

## 16. How to extend

- **New tool:** add an entry to `TOOL_DEFINITIONS` (description = the model's guidance, `uiComponent` if it maps to a desk), add an arg schema in `getGeminiFunctionDeclarations` if needed, add a `case` in `executeTool`, and return `{data, meta}`. Read data through `this._read(context, …)` so it is memoized. If it mutates, return `prepareAction(...)`, implement the real write in `executor.execute`, and add the type to `APPROVAL_REQUIRED_ACTIONS` (one place).
- **New skill:** create `skills/<name>.skill.js` exporting `{id,label,trigger,domain,destructive,plan,execute}`, register it in `skillRegistry`, and add a narration branch in `orchestrator._narrateSkill` if needed. The `trigger` text drives routing, and confidence must be ≥0.7.
- **New model:** update `MODEL_TIERS`/`MODEL_FALLBACK_CHAIN` and `AI_PRICING` in `tierConfig.js` (cost calc falls back to flash pricing).
- **Grounding change:** update the system prompt rules, `_renderGroundedFinanceAnswer` templates, and the critic prompt together.

## 17. Growth agent (knowledge graph → plan → approval-gated actions)

Added 2026-12-22 on `research/trustworthy-agentic-ai`.

```
growth/connectors.service.js   capita_ledger (REAL: customers, invoices, invoice_items, products, payments, recurring_invoices)
                               mock_inbox (MOCK: growth/fixtures/customerMessages.json, matched to customers by exact name)
growth/knowledgeGraph.js       typed in-memory graph: customer -BILLED→ invoice -CONTAINS→ product, customer -BOUGHT→ product,
                               customer -SENT→ message; lookalikes() = 2-hop customer → product ← customer
growth/growthAnalysis.js       pure: run rate (issued invoices, last 90 days × 4, trend vs prior 90), churn risk (same formula as
                               analytics.service + message-signal drivers), revenue at risk, concentration, expansion, recurring candidates
growth/outreachTemplates.js    deterministic email drafts (checkin / winback / service_recovery / expansion)
skills/growthPlan.skill.js     get_growth_analysis → plan built in code → LLM writes a summary that must contain no digits → approval gate
```

- **Tool:** `get_growth_analysis` (read). **Actions** (approval required): `send_customer_checkin`, `setup_recurring_invoice`.
- **Safety:** email goes to the address on file, never the payload; one outreach per customer, kind and week (`collection_logs`, `strategy_used = growth_<kind>`); one active recurring schedule per customer; `auto_send = false`; message text is classified by rules and quoted, never followed.
- **Mock switch:** `GROWTH_MOCK_CONNECTORS=true|false` (default on outside production). Every answer lists its sources and marks mock ones.
- **Tests:** `tests/eval/growth.test.mjs` (12 offline, hand-computed numbers); eval category `growth` (4 live cases).
- **Frontend:** `GrowthPlanActions.tsx` lists the plan's proposed actions, each with its own `AIActionApprovalCard`.

### 17.1 Company brain view
`GET /ai/brain` (read-only, no LLM, no credits) returns `buildBrainGraph(analysis)` from `growth/brainGraph.js`: the growth knowledge graph projected for display (business → customers → products, customer → message signals, dashed OPPORTUNITY edges for 2-hop upsell gaps). Up to 40 customers (attention first, then value) and 30 products. `analyzeGrowth` carries the live graph as a non-enumerable `knowledgeGraph`, so it never reaches JSON or tool results. Frontend: Control Room → "Brain" toggle (`features/dashboard/components/CompanyBrain.tsx`, in-house force layout, no graph library).

### 17.2 Daily briefing (Control Room "Today's plan")
`GET /ai/briefing[?refresh=1]` → `growth/dailyBriefing.service.js`. Goals in priority order: collect (top 3 overdue invoices by balance → `send_reminder` by invoice number), then the growth plan's protect / expand / recurring / concentration (same `buildGrowthPlan`). Customers sent growth outreach in the last 7 days (`collection_logs.strategy_used growth_%`) drop out of today's actions. The model writes only a 2-sentence headline (zero-digit rule, cached per org + day + goal signature, ≈1 call/day); template otherwise. Read-only: actions run through `/ai/actions/execute` with `approved: true`. Frontend: `features/dashboard/components/TodaysBriefing.tsx`, mounted above the Control Room views. `send_reminder` now skips the customer-name lookup when an invoice number is given.

## 18. AI playbook (owner-written business context)
`GET/PUT /ai/playbook` → `playbook/playbook.service.js`. Fields: whatWeDo, valueProposition, idealCustomers, customerTreatment, neverDo, tone (warm | professional | friendly) and proactive `checks` (overdue minDays/minAmount, churnRisk, quietCustomers days, upsell, recurring, concentration maxSharePct). Stored in the existing `business_knowledge` table (category `ai_playbook`, one row per section; checks config in `tags` as `checks.<name>.<field>=<value>`), so no schema change and hybrid search can retrieve it. Validated and clamped server-side; 60 s in-memory cache, cleared on save; save triggers a best-effort semantic reindex.
Used by: the chat system prompt (`formatPlaybookForPrompt`, preference only: never overrides grounding or approvals); outreach drafts (`draftOutreach(kind, ctx, {tone, valueProposition})`, value proposition only on sales-type emails, never on an apology); the growth plan skill; Today's plan (checks switch goals on/off, set thresholds, and add a "quiet customers" goal; the headline prompt gets the business description). Frontend: Settings → "AI playbook" tab (`features/settings/components/AIPlaybookTab.tsx`, deep link `/dashboard/settings?tab=ai`).

## 19. Weekly report and the AI team
`GET /ai/reports/weekly?offset=1` → `reports/weeklyReport.service.js`. Monday–Sunday weeks (IST), offset 0 = this week so far (compared with the same days last week). Code computes invoiced, collected, expenses, net cash, collection rate, outstanding/overdue with ageing, newly overdue, top payers, largest invoices, spending by category, an eight-week trend and numbered highlights; the model writes only a digit-free, "we"-free summary and up to three recommendations (JSON, cached per org/week/metrics), with a template fallback. Chat tool `get_weekly_report` returns the numbers (no narrative), bucket bounds and calendar days as values, and pre-formatted amounts in `display` so every figure is groundable; the router prompt sends weekly questions to the tool loop, not month_end_close.
The daily briefing now returns `agents` (Collections, Retention, Growth, Risk) with status action | watch | clear | off derived from goals and playbook checks; the frontend adds a Reporting agent card that opens the report.
Frontend: Control Room tabs Today · Overview · Weekly report · Company brain (`?tab=`); the standalone Reports page was removed and `/dashboard/reports` redirects to `?tab=reports`. Money is formatted Indian-style everywhere (`shared/utils/money.ts`).

## 20. Organization clock (historical demo data)

`src/core/clock/orgClock.js`. An org may read its data "as of" a past day (the UCI demo org: 2011-12-09). Stored as a `business_knowledge` row, category `data_as_of`, tag `as_of=YYYY-MM-DD` (no schema change). `orgClockMiddleware` (after auth in `server.js`) puts it in AsyncLocalStorage for the request and sends `X-Data-As-Of` / `X-Org-Currency`.

- `clockNow()` replaces `new Date()` wherever date maths runs over org data: invoice status/overdue days, read models, tool registry, growth analysis, Today's plan, weekly report, collections/month-end skills, and the orchestrator's "Today:" line (plus a sentence telling the model the data is historical).
- Timestamps written to the database (logs, traces, `generated_at`) stay on the real clock.
- Briefing, weekly report and brain responses carry `asOf`. The frontend (`shared/utils/orgClock.ts`) reads the headers: `appNow()` for date maths, `inr()/inrCompact()` follow the org currency (GBP gets £ and K/M).
- Orgs without the row: real clock, no behaviour change. Tests: `tests/eval/orgClock.test.mjs`.

## 21. Retrieval (structured chunks, hybrid + fusion, GraphRAG)
Code in `retrieval/`. Two tools use it: `retrieve_context` (documents + graph + memory, cited) and `get_knowledge_base` (documents only, legacy `{data:{results,grounded}}` contract via `searchKnowledgeAdvanced`, plain hybrid search as fallback).
- **Chunking** (`chunker.js`, `structured-v2`): parses headings, lists and tables; packs whole sections up to ~320 tokens (max 480), splits on sentence/row boundaries, repeats table headers, overlaps one sentence within a section. Each chunk is embedded with a contextual header (`Document | Category | Section | Part i of n`) plus, when a model is available, one LLM-written situating sentence (contextual retrieval). The chunker version is part of the document hash, so a change triggers reindexing.
- **Query planning** (`queryPlanner.js`): one JSON model call → 2 rewrites, keywords, a HyDE passage; rules-only fallback. Questions about linked entities that do not read as policy questions skip the model planner.
- **Documents** (`docRetriever.js`): SQL hybrid (pgvector HNSW + FTS, RRF in `hybrid_search_business_knowledge`) per variant → RRF across variants (original ×2) → neighbour expansion in the same section → MMR → listwise LLM rerank (`relevantOnly`; policy questions keep at least 2 passages).
- **GraphRAG** (`graphRag.js`): local = entity linking (exact names beat contained/fuzzy matches) + facts from the in-memory knowledge graph; global = Louvain communities on a kNN Jaccard customer-similarity graph, with code-written community reports (value, revenue at risk, segments, signature products). Global runs only on "kinds / segments / groups / overall" cues or `focus: segments`. Reports are cached per graph shape.
- **Assembly** (`retrieve.service.js`): ~2,600-token budget; ids `D#` documents, `G#` graph facts, `C#` communities, `M#` memory; order follows the route. `meta.retrieval` records planner, variants, HyDE, rerank, routes, linked entities, counts, tokens, ms.
- **Eval** (`tests/eval/retrieval.test.mjs`): answer integrity, BM25 MRR / recall@1 for structured vs legacy chunks over 16 QA pairs, fusion/rerank behaviour, GraphRAG fixture, the knowledge-base contract. Demo docs: `research/datasets/demo_knowledge/`, loaded by `scripts/seed-demo-knowledge.mjs` (demo org only).

## 22. Stored knowledge graph (Neo4j)
Code in `graph/`. The growth graph (§17) is still built in memory per request for analytics; this one is a persisted graph of the whole ledger.
- **Ontology** (`ledgerGraph.js`, `ledger-v1`): business, customer, invoice, product, product_category, payment, vendor, expense, expense_category, filing, filing_type, recurring, city, state, month. Edges: LOCATED_IN, IN_STATE, BILLED, BOUGHT (aggregated qty/amount/first/last), CONTAINS, SUPPLIED_TO (place of supply), ISSUED_IN, IN_CATEGORY, SUPPLIED_BY, PAID, SETTLES, RECEIVED_IN, PAID_TO, INCURRED_IN, OF_TYPE, DUE_IN, HAS_SCHEDULE. Keys are readable and stable (`vendor:courier partner`, `month:2026-11`). Only stable facts are stored; overdue and days overdue are computed at read time with the org clock. Mock connectors (demo inbox) are never stored.
- **Sync** (`kgSync.service.js`): load ledger (paged, read-only) → build → diff against stored hashes → upsert changed, delete removed. A re-sync with no ledger change writes nothing. `graphSyncMiddleware` schedules a debounced (3 s), single-flight sync after any successful write to invoices/payments/customers/expenses/products/compliance/recurring or an executed AI action. `scripts/kg-sync.mjs [--org <id>]` runs one by hand.
- **Privacy switch:** `KG_SYNC_ORGS` = unset/`off` (default: nothing leaves Supabase) | `all` | comma-separated org ids. Applies to background, manual and API syncs. Currently set to the demo org only.
- **Stores** (`store.js`, `KG_STORE`): `neo4j` (AuraDB; `NEO4J_URI/USERNAME/PASSWORD/DATABASE`; nodes `(:KGNode:<Type> {org,key,type,label,props(JSON),hash})`, uniqueness on (org,key), full-text index on label, native `shortestPath`) or `postgres` (`database/migrations/20261224_knowledge_graph.sql`, **not applied**; recursive-CTE `kg_neighborhood`, BFS path search in JS). Same interface; tests run the Postgres store over an in-memory fake.
- **Queries** (`kgQuery.service.js`): `searchEntities` (full-text + exact-name/ID scoring, month and invoice-number parsing; full names beat contained names), `neighborhood` (k-hop), `findPath` (≤4 hops, never through months/states/cities/categories/filing types), `describeEntity` (code-written facts per type), `exploreKnowledgeGraph` (one call; lists known vendor/category/filing names when nothing matches, so the model can retry).
- **Agent use:** tool `explore_knowledge_graph {entity, related_to?}`; `retrieve_context` adds stored-graph facts (vendors, places, months, filings, categories) as `G#` items. `month_end_close` declines named months other than the current one and the router sends those to the tool loop (`namedOtherMonth`).
- **API:** `GET /ai/graph` (state, counts), `POST /ai/graph/sync` (403 unless allowed), `GET /ai/graph/search?q=`, `GET /ai/graph/entity?key=&depth=`, `GET /ai/graph/path?from=&to=`.
- **Demo org numbers:** 2,499 nodes, 10,667 relationships, first sync 16 s, no-change re-sync 6 s with 0 writes. Tests: `tests/eval/knowledgeGraph.test.mjs` (10).
