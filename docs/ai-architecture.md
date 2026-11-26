# AI Backend Architecture

This document describes the current implementation in `src/modules/ai`. The backend README contains the request, tool/RAG, and skill diagrams plus setup instructions for knowledge indexing.

## Runtime flow

The primary chat entry points are `POST /api/ai/chat` and `POST /api/ai/chat/stream`. Routes are mounted under `/api` in `src/server.js`; global authentication resolves the organization before the AI router applies per-user rate limits.

```mermaid
flowchart TD
    REQ[Authenticated request] --> CTRL[Chat controller]
    CTRL --> CTX[Organization and request context]
    CTX --> ORCH[AI orchestrator]
    ORCH --> CACHE{Chat cache hit?}
    CACHE -->|Yes| RESPONSE[Return cached response]
    CACHE -->|No| INTENT[Intent router]
    INTENT --> SKILL{Known skill at confidence >= 0.7?}
    SKILL -->|Yes| PLAYBOOK[Execute fixed skill steps]
    SKILL -->|No| TOOLS[Gemini function-calling loop]
    TOOLS --> REG[Tool registry]
    REG --> DATA[Read model, knowledge search, or action executor]
    DATA --> TOOLS
    TOOLS --> CRITIC[Advisory critic]
    PLAYBOOK --> CRITIC
    CRITIC --> PERSIST
    PERSIST --> RESPONSE
```

The function-calling loop permits up to eight model/tool turns per request. The stream endpoint currently returns a final completion event through SSE; it does not stream generated tokens incrementally. Chat history is persisted by the controller. Session-manager state is in memory during the chat path and is not saved there via `saveSession()`.

## Modules

| Area | Files | Responsibility |
| --- | --- | --- |
| Routing/controllers | `ai.route.js`, `controllers/*` | HTTP routing, rate limits, request context, chat/history/ops endpoints, usage persistence. |
| Orchestration | `core/orchestrator.service.js`, `intent/router.service.js` | Intent classification, skill-vs-tool-loop routing, model tool loop, traces, answer packaging. |
| Tools/data | `workspace/toolRegistry.service.js`, `workspace/readModel.service.js`, `workspace/guidedDesk.service.js` | Tool schemas/execution, organization-scoped domain retrieval, and frontend workspace payloads. |
| Skills | `skills/*` | Three registered deterministic workflows: Collections Sweep, Month-End Close, and Cash Shortfall Response. |
| AI runtime/tasks | `core/ai.service.js`, `core/runtime.service.js`, `core/structuredTask.service.js`, `core/critic.service.js` | Gemini setup, fallback/retry helpers, structured JSON tasks and validators, advisory critic. |
| Retrieval | `search/semantic.service.js` | Knowledge chunking/indexing, query embedding, hybrid search, and lexical fallback. |
| Actions/sessions | `actions/executor.service.js`, `agent/session.service.js` | Application side effects and lightweight conversation state. |
| Infrastructure | `infra/*` | Budget interface, response cache, model router, and trace persistence. |

## Skill execution

The intent router can select a registered skill only with a valid skill ID and confidence of at least `0.7`; other requests use the Gemini function-calling path.

- **Collections Sweep:** reads overdue invoices and payment patterns, drafts up to ten follow-ups, and returns `awaiting_approval`. The skill does not persist and resume its plan. The send endpoint is separate.
- **Month-End Close:** reads dashboard, payment, expense, invoice, and compliance data concurrently, then generates a narrative (or fallback).
- **Cash Shortfall Response:** runs the cash predictor, reads overdue invoices and expense categories, then generates recommendations (or fallback).

Tool-backed skill and regular tool-loop responses run the critic against tool evidence. The critic adds verdict metadata but neither blocks nor revises the answer, and it fails open when the critic model is unavailable. General conversational responses without tool calls skip it.

## Knowledge retrieval

`get_knowledge_base` is a registered Gemini function tool. It is available to the model, which chooses when to call it. The current service:

1. Chunks knowledge records with overlap and embeds each chunk plus its title/category/tags using `gemini-embedding-001` at 768 dimensions.
2. Stores vectors and metadata in `business_knowledge_chunks`.
3. Calls `hybrid_search_business_knowledge`, which combines pgvector cosine matches with PostgreSQL full-text matches by reciprocal-rank fusion.
4. Returns source excerpts in the tool contract `{ data, meta }`, which the orchestrator forwards to Gemini as a function response.
5. Uses organization-scoped lexical matching over `business_knowledge` if vector search fails or indexed search returns no matches.

The migration is `database/migrations/20261119_hybrid_business_knowledge_search.sql`. Existing records must be indexed with authenticated `POST /api/ai/knowledge/reindex`; future knowledge writers should call `aiSemanticSearchService.indexEntry()` after saving. Until migration and indexing finish, the vector index will not serve existing entries.

## Operational truth and limitations

- Monthly organization quotas use Redis counters mirrored to atomic Postgres reservations; Postgres enforces the limit when Redis is unavailable. Apply `database/migrations/20261127_ai_quota_counters.sql` before enabling the quota gate.
- `AIModelRouterService.selectModel()` currently always returns `gemini-2.5-flash`; complexity detection does not change model choice.
- The token bucket and per-model circuit breaker state are process-local; Redis counters provide cross-instance tenant quota enforcement.
- Chat cache keys are scoped by organization, user, conversation, persona, and history; only conversational answers are cached. Structured task and local-insights caches are capped LRU caches with scoped keys and 5–30-minute TTLs.
- Mutation tools return previews. The action endpoint and collection-send endpoint require explicit approval before customer creation, invoice draft creation, or reminder sending; the frontend sends that confirmation after user approval.
- Financial aggregations in the AI read model, cash-flow tools, and AI invoice actions use `decimal.js` configured to 28-digit precision and half-even rounding, with conversion to JSON numbers at the API boundary.
- Explicit `organization_id` filtering is critical because the backend often uses the Supabase service role.

See the [backend README](../README.md#ai-agent-architecture) for the complete diagrams, endpoint setup, and rollout instructions.
