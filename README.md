# CapitaEdgeX Backend

Standalone Node.js backend for the CapitaEdgeX invoicing platform. It provides REST APIs for invoices, customers, products, expenses, payments, compliance, analytics, and a Gemini-powered finance assistant backed by Supabase.

## Features

- REST APIs for business and finance workflows.
- Multilingual invoice generation and PDF output.
- AI chat with tool calling, bounded multi-step skills, structured finance tasks, and business knowledge retrieval.
- Email notifications and payment reminders with Nodemailer.
- Supabase database and authentication integration.

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and configure the required values, including:

   - `GEMINI_API_KEY`
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY` for backend service-role database access
   - `SMTP_*` settings, or `MOCK_EMAIL=true` for local development

3. Start the server:

   ```bash
   npm run dev
   ```

   For production, run `npm start`.

## AI Agent Architecture

The AI assistant uses a bounded agentic design. An intent router chooses between registered multi-step skills and Gemini function calling. Tools retrieve organization-scoped business data or business knowledge. The model cannot call arbitrary application code: available operations are declared in the AI tool registry.

```mermaid
flowchart TD
    U[User] --> API[Authenticated /api/ai/chat or /api/ai/chat/stream]
    API --> CTX[Build organization and conversation context]
    CTX --> CACHE{Cached chat response?}
    CACHE -->|Yes| OUT[Return cached response]
    CACHE -->|No| TRACE[Create trace and record plan stage]
    TRACE --> INTENT[LLM intent router]
    INTENT --> ROUTE{Confident skill match?}
    ROUTE -->|Yes| SKILL[Run registered skill]
    ROUTE -->|No| LOOP[Gemini function-calling loop]
    SKILL --> TOOLS[Registered tool registry]
    LOOP -->|Requests a tool| TOOLS
    TOOLS --> DATA[Read model, knowledge search, or action executor]
    DATA -->|Tool result| LOOP
    LOOP -->|Final response| CRITIC[Advisory critic check]
    SKILL --> RESULT[Skill result]
    CRITIC --> RESULT
    RESULT --> PERSIST[Usage, trace, conversation persistence]
    PERSIST --> OUT
```

### Chat request lifecycle

1. The global authentication middleware resolves the user’s organization. The AI router applies per-user rate limits.
2. The chat controller builds request context from organization settings, caller-supplied history, persona, and conversation metadata.
3. The orchestrator creates or loads an in-memory session and checks the organization/query chat cache.
4. On a cache miss, the intent router classifies the query. It uses Gemini with a heuristic fallback. A registered skill runs only when the router returns `skill_invocation`, names a known skill, and has confidence of at least `0.7`.
5. Otherwise, Gemini can request tools from the registry. The backend executes requested tools, returns their results to Gemini, and repeats for up to **8 tool-calling rounds**. The limit is a per-request loop cap, not a conversation length.
6. Tool and skill results with tool evidence send the final answer and evidence through a second-model critic. Its verdict is returned as metadata; it does not rewrite or block the answer and fails open if the model is unavailable.
7. The controller stores usage and chat history. Traces record planning, routing, tool, final, and error events.

`POST /api/ai/chat/stream` uses server-sent events and heartbeats, but the current orchestrator yields a final `complete` event rather than incremental generated tokens.

### Skills and approval boundaries

Skills are deterministic playbooks with explicit steps and optional LLM writing. The registry currently contains:

| Skill | Workflow |
| --- | --- |
| `collections_sweep` | Fetch overdue invoices and payment patterns, draft up to 10 follow-ups, then stop with `awaiting_approval`. |
| `month_end_close` | Fetch dashboard, payment, expense, invoice, and compliance data in parallel; synthesize a summary. |
| `cash_shortfall_response` | Run the 30-day predictor, inspect overdue invoices and expense categories, then recommend actions. |

Collections Sweep does not resume as a persisted workflow after approval. Sending reminders is handled through the separate collections send endpoint or an explicit action. Mutation tools now return a preview only; the backend requires `{ approved: true }` at `/ai/actions/execute` before creating a customer, creating a draft invoice, or sending a reminder. The frontend approval card submits that confirmation.

### Tool and data architecture

```mermaid
flowchart LR
    MODEL[Gemini function call] --> REG[AI tool registry]
    REG --> READ[AI read model]
    READ --> ANALYTICS[Analytics service]
    READ --> DB[(Organization-scoped Supabase data)]
    REG --> KB[Business knowledge search]
    KB --> EMBED[Gemini query embedding]
    EMBED --> HYBRID[Postgres hybrid search]
    HYBRID --> VEC[pgvector cosine similarity]
    HYBRID --> FTS[Postgres full-text search]
    VEC --> FUSE[Reciprocal-rank fusion]
    FTS --> FUSE
    FUSE --> CHUNKS[Relevant chunks with source metadata]
    CHUNKS --> MODEL
    REG --> ACTION[AI action executor]
    ACTION --> MUTATE[Scoped database writes or email]
```

The read model is the adapter for invoices, payments, expenses, compliance, customer analytics, and dashboard metrics. Tool outputs use `{ data, meta }`, with provenance such as source, organization, domain, and generation time where available.

### Business knowledge retrieval (RAG)

The `get_knowledge_base` tool uses hybrid retrieval:

1. Source records live in `business_knowledge`.
2. The reindex service splits content into overlapping chunks, adds title/category/tags as context, and generates 768-dimensional embeddings using `gemini-embedding-001`.
3. Chunks are stored in `business_knowledge_chunks`. Postgres ranks them by pgvector cosine distance and full-text search, then combines the ranked lists with reciprocal-rank fusion.
4. The tool returns excerpts and source metadata to Gemini. When no indexed chunks are available or hybrid search fails, it falls back to organization-scoped keyword matching against source records.

To enable this path in a database:

1. Apply [`database/migrations/20261119_hybrid_business_knowledge_search.sql`](database/migrations/20261119_hybrid_business_knowledge_search.sql). The migration creates the source table if it is missing, enables pgvector, and creates the chunk table, indexes, trigger, RLS policies, and hybrid-search RPC.
2. Set `GEMINI_API_KEY` on the backend.
3. Reindex existing knowledge with the authenticated endpoint `POST /api/ai/knowledge/reindex`. Optionally pass `{ "entryId": "<uuid>" }` to index one source record.
4. Future code that creates or updates a knowledge record should call `aiSemanticSearchService.indexEntry(entry, organizationId)` after saving the source row.

Until the migration and reindex complete, retrieval can only use the keyword fallback; vector search is not yet active for unindexed records.

### Other AI endpoints

The AI module also exposes endpoints for invoice text extraction (`/ai/magic-fill`), invoice audits, insights, local revenue forecasts, command parsing, collection drafts and sending, settlement drafts, workspace views, traces, usage, budgets, conversations, history, and action execution. See [`src/modules/ai/ai.route.js`](src/modules/ai/ai.route.js) for the full route list.

Structured tasks use JSON-mode generation and task-specific validators. Insights and revenue forecasts currently include rule-based/local implementations rather than requiring model generation.

### Runtime, grounding, and current limitations

- The runtime manages Gemini model creation, a three-model fallback chain, an in-process token bucket, retry classification, per-model Opossum circuit breakers (50% error threshold, 30-second reset), and in-flight request locks for structured tasks.
- Chat answers receive grounding instructions; structured tasks validate output against their input. Tool-backed chat and skills invoke an advisory second-model critic; it fails open when unavailable and reports its verdict without changing the answer.
- The model router detects complexity, but `selectModel()` currently always selects `gemini-2.5-flash`; tier-specific routing is not active.
- Monthly query quotas use Redis organization counters mirrored to atomic Postgres reservations; Postgres enforces the limit when Redis is unavailable. Apply `database/migrations/20261127_ai_quota_counters.sql` before enabling the quota gate.
- Session objects are held in process memory and populated during chat. The main chat path does not save them through the session service’s database save method; conversation history is separately persisted by the chat controller.
- Chat cache keys include organization, user, conversation, persona, and history. Only conversational answers are cached; tool-backed financial answers are recomputed to avoid stale balances. Structured task and local-insights caches are capped LRU caches with organization/user scope where applicable and 5–30-minute TTLs.
- The AI read models and cash-flow calculations use the shared `decimal.js` engine configured for 28-digit precision and half-even rounding. Values are converted to JSON numbers at the API boundary.
- Tenant data reads and writes rely on explicit `organization_id` filtering because backend queries use the Supabase service role.

For detailed module responsibilities, see [`docs/ai-architecture.md`](docs/ai-architecture.md).

## Docker

```bash
docker build -t capita-ai-backend .
docker run -p 3000:3000 --env-file .env capita-ai-backend
```
