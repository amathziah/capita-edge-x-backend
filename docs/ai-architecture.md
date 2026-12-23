# Capita EdgeX: agentic AI architecture

Capita EdgeX is an AI CFO for small Indian businesses. It reads the company's own books (invoices, payments, expenses, GST/TDS calendar, customers, products) and turns them into a daily plan, a weekly report, cited answers, and draft actions the owner approves.

The design rests on three rules:

1. **The model reads, code counts.** Every number shown to the user is computed in code from the ledger. The model writes the wording, and model-written summaries may not contain digits. A template takes over when the model fails.
2. **Nothing happens without approval.** Agents only propose. A tool that would change data or send an email returns a preview; the real action runs only after the owner presses Approve.
3. **Every claim has a source.** Answers cite ledger tools, policy documents `[D#]`, graph facts `[G#]`, customer communities `[C#]` or memories `[M#]`. A critic pass checks the answer against the evidence.

Stack: Express (Node 20), Supabase Postgres with pgvector, Neo4j AuraDB for the knowledge graph, Gemini 2.5 Flash with a fallback chain, and React + Vite on the frontend. No agent framework: the orchestration code is short enough to read and test directly.

Diagram sources are in [`diagrams/`](diagrams/), next to rendered SVGs. A print version of this document is in [`ai-agentic-architecture.pdf`](ai-agentic-architecture.pdf).

---

## 1. System overview

```mermaid
flowchart TB
    subgraph FE["Frontend · React"]
        direction TB
        CR["Control Room<br/>Today · AI team · Overview · Weekly report · Brain"]
        CHAT["Chat (SSE streaming)"]
        SET["AI playbook settings"]
    end

    GUARD["Request guard<br/>auth · org clock · rate limit · cache · quota reserve"]

    subgraph RUN["Agent runtime · Express"]
        direction LR
        ORCH["Orchestrator"] --> ROUTER{"Intent router"}
        ROUTER -->|data question| LOOP["Tool loop<br/>Gemini function calling ≤8 turns"]
        ROUTER -->|playbook| SKILLS["Skills<br/>collections · month-end ·<br/>cash shortfall · growth plan"]
        LOOP --> CRITIC["Critic"]
        SKILLS --> CRITIC
        AGENTS["Agent team<br/>daily briefing + weekly report"]
    end

    subgraph BRAIN["Shared brain"]
        direction TB
        TOOLS["27 tools<br/>read models + approval-gated actions"]
        KG["Knowledge graph<br/>built per request"]
        RAG["Retrieval<br/>hybrid RAG + GraphRAG"]
        MEM["Long-term memory"]
        PB["AI playbook"]
    end

    APPROVE{"Owner approves"} --> EXEC["Action executor<br/>re-validates, then writes / emails"]

    subgraph DATA["Supabase Postgres + pgvector"]
        direction TB
        LEDGER[("Ledger<br/>invoices · payments · expenses ·<br/>customers · products · compliance")]
        VEC[("Knowledge chunks<br/>HNSW + full-text")]
        AIM[("AI state<br/>memories · traces · usage · chats")]
    end

    GEM["Gemini 2.5 Flash → Flash-Lite → 2.0 Flash<br/>gemini-embedding-001"]

    FE --> GUARD --> RUN
    RUN --> BRAIN
    BRAIN --> DATA
    RUN -->|action preview| APPROVE
    EXEC --> DATA
    EXEC -.->|feedback becomes memory| MEM
    RUN -.-> GEM
    RAG -.-> GEM
```

| Layer | Where | What it does |
|---|---|---|
| Request guard | `server.js`, `controllers/chat.controller.js` | Auth, per-user rate limit, response cache, quota reserved in Redis + Postgres and refunded on failure |
| Org clock | `core/clock/orgClock.js` | Puts the org's "today" and currency in AsyncLocalStorage; sends `X-Data-As-Of` / `X-Org-Currency` |
| Orchestrator | `core/orchestrator.service.js` | Routes each request, runs the tool loop or a skill, meters usage, traces each stage |
| Intent router | `intent/router.service.js` | Cheap classifier (Flash-Lite) with a regex fallback: data question, skill, conversational, unsupported |
| Tools | `workspace/toolRegistry.service.js` | 27 tools, each returning `{data, meta}`; reads are memoised per request |
| Skills | `skills/*.skill.js` | Multi-step playbooks with tool, LLM, approval and mutation steps |
| Agent team | `growth/dailyBriefing.service.js` | Five agents turn the ledger into today's goals and draft actions |
| Retrieval | `retrieval/*` | Structured chunking, query planning, hybrid search with fusion and rerank, GraphRAG |
| Memory | `memory/memory.service.js`, `feedback/feedback.service.js` | Long-term memories, learned from approvals, edits and rejections |
| Critic | `core/critic.service.js` | Checks numbers, names and dates in the answer against tool evidence; flags, never blocks |
| Executor | `actions/executor.service.js` | Runs approved actions only; re-validates every input against the database |

---

## 2. Chat request lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor U as Owner
    participant API as Chat controller
    participant O as Orchestrator
    participant R as Intent router
    participant M as Memory
    participant G as Gemini
    participant T as Tools
    participant C as Critic

    U->>API: question (+ conversationId)
    API->>API: auth · rate limit · cache check · reserve quota
    API->>O: processQuery(query, context)
    O->>R: classify(query)
    R-->>O: intent, domain, skill?, confidence
    alt skill (confidence ≥ 0.7)
        O->>T: skill steps (tools in parallel)
        O->>G: LLM steps (drafts, plan wording)
        O-->>U: skill card, stops at the approval gate
    else tool loop
        O->>M: recall relevant memories
        loop up to 8 turns
            O->>G: system prompt + history + 27 tool declarations
            G-->>O: function calls
            O->>T: run calls in parallel (memoised reads)
            T-->>O: {data, meta}
        end
        G-->>O: final text (streamed over SSE)
        O->>O: grounded override for cash, expense and overdue answers
        O->>C: verify(text, evidence)
        C-->>O: ok / hallucinations
        O-->>U: answer + citations + optional approval card
    end
    API->>API: record usage · persist messages · refund quota on error
```

Details that matter:

- **Fallback chain.** `gemini-2.5-flash → gemini-2.5-flash-lite → gemini-2.0-flash`. Each model has its own circuit breaker; 429, 503 and retired-model 404s move to the next model.
- **Streaming.** Tokens are streamed only when the final text will not be replaced by the grounded override, so the user never sees text that later changes.
- **Scope guard.** A confident "unsupported" classification gets a fixed reply without spending a tool loop.
- **Tracing.** Every stage (`plan`, `tool`, `final`, `error`) is written to `ai_tool_traces` with one trace id per request.

---

## 3. The agent team

Five agents share one brain and run when the Control Room opens (`GET /ai/briefing`). A Reporting agent writes the weekly report. Agents do not message each other: each reads the same computed analysis and contributes goals to one ranked plan, which keeps their numbers consistent.

```mermaid
flowchart TB
    subgraph D["Your data"]
        direction TB
        INV["Invoices & payments"]
        CUS["Customers & products"]
        EXP["Expenses"]
        CAL["GST / TDS calendar"]
        INBOX["Customer messages"]
    end

    subgraph B["Shared brain"]
        direction TB
        KG["Knowledge graph<br/>customer → invoice → product"]
        GA["Growth analysis<br/>run rate · churn · expansion<br/>(from the graph)"]
        PB["AI playbook<br/>owner's rules & tone"]
        MEM["Memory"]
    end

    subgraph A["Agents"]
        direction TB
        COL["Collections<br/>chases overdue invoices"]
        RET["Retention<br/>spots drifting customers"]
        GRO["Growth<br/>upsell & recurring revenue"]
        RISK["Risk<br/>customer concentration"]
        COMP["Compliance<br/>GST & TDS deadlines"]
        REP["Reporting<br/>weekly report"]
    end

    subgraph O["What you get"]
        direction TB
        PLAN["Today's plan<br/>ranked goals + drafts"]
        WR["Weekly report"]
        CHATA["Cited chat answers"]
    end

    subgraph H["You stay in control"]
        direction LR
        APP{"Approve · edit · reject"}
        EX["Executor"]
        CUST["Customer email"]
        APP -->|approved| EX --> CUST
    end

    D --> B
    B --> A
    A --> O
    O -->|drafts| H
```

| Agent | Reads | Looks for | Produces |
|---|---|---|---|
| Collections | invoices, payments, payment patterns | the 3 largest overdue balances | reminder drafts (`send_reminder`) |
| Retention | knowledge graph, order gaps, message signals | churn risk, quiet customers | check-in and win-back drafts |
| Growth | 2-hop "customers like them also buy" | expansion and recurring candidates | upsell drafts, recurring-invoice setups |
| Risk | revenue per customer | one customer above the playbook's concentration limit | a watch item |
| Compliance | `compliance_tasks` | filings overdue or due within 10 days | a top-priority goal when anything is late |
| Reporting | the week's invoices, payments and expenses | changes vs last week, ageing, top payers | the weekly report |

Collections, Retention, Growth and Risk read the shared growth analysis and the playbook. Compliance and Reporting read their own tables (`compliance_tasks`; the week's invoices, payments and expenses) directly. Approvals, edits and rejections flow back into memory (section 4), so the next drafts follow the owner's corrections. Each agent's status (`action`, `watch`, `clear`, `off`) comes from its goals and the owner's playbook checks. The model writes only the 2-sentence headline, cached per org and day.

---

## 4. Human-in-the-loop actions

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent / tool loop
    participant X as Action API + executor
    actor U as Owner
    participant DB as Supabase
    participant E as Email
    participant M as Memory

    A->>X: prepareAction(send_reminder, args)
    X-->>A: approval_required + preview (no writes)
    A-->>U: approval card with the full email
    U->>U: edit subject or body (optional)
    U->>X: POST /ai/actions/execute {approved: true}
    X->>DB: re-check invoice is still collectible,<br/>recipient = email on file
    X->>E: send (HTML-escaped body)
    X->>DB: log (one outreach per customer, kind, week)
    X->>M: feedback: approved / edited / rejected
    M-->>A: procedural memory used next time
```

- Approval is checked twice, in the controller and in the executor.
- Recipients always come from the database, never from model output.
- Outreach is deduplicated per customer, kind and week. Recurring schedules are created with `auto_send = false`.
- Approvals and edits are logged by the action endpoints. Rejections and dismissals arrive through `POST /ai/feedback`. Edits become procedural memories, such as "keep reminders to Acme short and warm".
- After a successful write, the frontend broadcasts a ledger-change event and the open views refresh.

---

## 5. Retrieval: hybrid RAG + GraphRAG

One tool, `retrieve_context`, combines policy documents, the knowledge graph and memory. `get_knowledge_base` uses the same document pipeline and keeps its original output format.

```mermaid
flowchart TB
    Q["Question"] --> LINK["Entity linking<br/>customers · products · invoices"]
    Q --> PLAN["Query planner (1 JSON call)<br/>2 rewrites · keywords · HyDE passage"]
    LINK --> ROUTE{"Route"}
    PLAN --> ROUTE

    subgraph DOCS["Documents"]
        direction TB
        V1["Hybrid search per variant<br/>pgvector HNSW + Postgres FTS<br/>(RRF inside SQL)"]
        F1["RRF across variants<br/>(original question ×2)"]
        NB["Neighbour expansion<br/>(same section)"]
        MMR["MMR de-duplication"]
        RR["Listwise LLM rerank<br/>(drops irrelevant passages)"]
        V1 --> F1 --> NB --> MMR --> RR
    end

    subgraph LOCAL["GraphRAG · local"]
        LF["k-hop facts for linked entities<br/>billing · churn drivers · co-purchase ·<br/>lookalikes · message signals"]
    end

    subgraph GLOBAL["GraphRAG · global"]
        KNN["kNN Jaccard graph of customers<br/>(shared products)"]
        LOU["Louvain communities"]
        CREP["Community reports written by code<br/>value · revenue at risk · signature products"]
        KNN --> LOU --> CREP
    end

    MEMR["Memory recall"]

    ROUTE -->|always| DOCS
    ROUTE -->|entities found| LOCAL
    ROUTE -->|"kinds / segments / overall"| GLOBAL
    ROUTE --> MEMR

    RR --> ASM
    LF --> ASM
    CREP --> ASM
    MEMR --> ASM
    ASM["Context assembly · 2,600-token budget<br/>D# docs · G# graph facts · C# communities · M# memory"]
    ASM --> ANS["Model answers with citations"]
```

**Indexing.**

```mermaid
flowchart LR
    DOC["business_knowledge row"] --> P["Parse blocks<br/>headings · lists · tables"]
    P --> S["Pack whole sections<br/>~320 tokens (max 480)<br/>sentence/row-aligned splits"]
    S --> H["Contextual header<br/>Document · Category · Section · Part i of n"]
    H --> CTX["LLM situating sentence<br/>(contextual retrieval)"]
    CTX --> EMB["gemini-embedding-001<br/>768 dims"]
    EMB --> IDX[("business_knowledge_chunks<br/>HNSW + tsvector")]
```

| Technique | Why it is here | Source |
|---|---|---|
| Structure-aware chunks with headers | answers stay inside one chunk; each chunk says where it came from | – |
| Contextual retrieval | a one-line summary per chunk helps both vector and keyword search | Anthropic, 2024 |
| Hybrid search + reciprocal rank fusion | exact terms (GSTR-3B, 194-I) and meaning both count | Cormack et al., 2009 |
| RAG-Fusion (query rewrites) | different wordings of the same question find the same answer | Raudaschl, 2023 |
| HyDE | searches with a guessed answer, which sits closer to real answers | Gao et al., 2022 |
| MMR | removes near-duplicate passages | Carbonell & Goldstein, 1998 |
| Listwise LLM rerank | picks passages that answer the question, not only similar ones | RankGPT, Sun et al., 2023 |
| GraphRAG local + global | entity facts, plus "what kinds of customers" summaries | Microsoft GraphRAG 2024; LightRAG 2024 |
| Louvain communities | stable customer segments from co-purchase similarity | Blondel et al., 2008 |

Community reports and graph facts are written by code from the ledger, so the numbers in them are exact. Customer messages are quoted as untrusted text and never followed as instructions.

---

## 6. Stored knowledge graph (Neo4j)

The analytics graph in section 3 is rebuilt in memory per request. Alongside it, the whole ledger is kept as a persisted graph in Neo4j AuraDB. Agents use it for cross-domain questions ("what did we spend with the courier partner", "what happened in November", "how is this vendor connected to that customer").

```mermaid
flowchart LR
    subgraph SRC["Supabase (read-only)"]
        direction TB
        L1["customers · invoices · items · products"]
        L2["payments · expenses · compliance · recurring"]
    end

    subgraph SYNC["Sync service"]
        direction TB
        B["Build typed graph<br/>(pure function, stable keys)"]
        D["Diff against stored hashes"]
        W["Write only changes<br/>upsert / delete"]
        B --> D --> W
    end

    subgraph NEO["Neo4j AuraDB"]
        direction TB
        N["(:KGNode:Customer | Vendor | Invoice | Month | Filing …)<br/>BOUGHT · PAID_TO · SETTLES · DUE_IN · SUPPLIED_TO …"]
        IDX["Uniqueness (org, key) · full-text on labels"]
    end

    subgraph USE["Agent use"]
        direction TB
        T["explore_knowledge_graph<br/>entity facts · k-hop · shortest path"]
        R["retrieve_context<br/>G# facts for vendors, places, months, filings"]
    end

    WRITE["Ledger write<br/>(debounced 3 s)"] --> SYNC
    SRC --> SYNC
    SYNC --> NEO
    NEO --> USE
```

| Part | What it does |
|---|---|
| Ontology | 15 node types (customer, invoice, product, payment, vendor, expense, filing, month, state, city, categories, …) and 17 relationship types |
| Freshness | stores stable facts only; "overdue" is computed at read time from the due date and the org clock |
| Incremental sync | content hashes per node and edge; a re-sync with no ledger change writes nothing |
| Privacy | `KG_SYNC_ORGS` allowlist; nothing is copied to the external store unless the org is enabled |
| Portability | the same interface also runs on Postgres (migration included, recursive-CTE traversal) |

Demo company: 2,499 nodes and 10,667 relationships. The first sync takes 16 s; a re-sync with no changes takes 6 s and writes nothing.


---

## 7. Safety and grounding

```mermaid
flowchart LR
    IN["Question"] --> SG{"Scope guard"}
    SG -->|unsupported| FIX["Fixed reply"]
    SG -->|ok| AG["Agent: tools · skills · retrieval"]
    AG --> NUM["Numbers from code<br/>(digit-free model summaries)"]
    AG --> CIT["Citations<br/>D# G# C# M#"]
    NUM --> CR{"Critic<br/>evidence check"}
    CIT --> CR
    CR -->|ok| OUT["Answer"]
    CR -->|flags| WARN["Answer + grounding warning"]
    AG --> ACT["Action preview"] --> APP{"Owner approves"} --> EXE["Executor re-validates"]
```

- **Grounding:** structured tasks (magic-fill, invoice audit, collection drafts) reject any number not present in the source.
- **Prompt injection:** customer messages and document text are wrapped and labelled as data; the reranker ignores ids it did not receive.
- **Fail-open enhancements:** memory, critic, reranker and planner failures fall back to simpler behaviour instead of failing the request.
- **Cost:** quota is reserved before work and refunded on failure. The briefing headline and weekly summary are cached. Embeddings use a separate budget.
- **Multi-tenancy:** every query is scoped by `organization_id`. Conversation history comes from the database, not the client.

---

## 8. Evaluation

`npm run test:eval` runs 87 offline tests with no network calls:

| Suite | Checks |
|---|---|
| `retrieval.test.mjs` | chunk integrity, BM25 MRR / recall@1 for structured vs legacy chunks (16 QA pairs), RRF, MMR, rerank safety, GraphRAG fixture, knowledge-base contract |
| `growth.test.mjs` | run rate, churn, expansion and recurring, with hand-computed numbers |
| `weeklyReport.test.mjs` | weekly metrics, ageing and highlights |
| `knowledgeGraph.test.mjs` | graph builder, incremental diff sync, entity linking, shortest path, read-time facts, sync allowlist |
| `orgClock.test.mjs` | as-of clock, currency formatting, compliance goal and agent status |
| `cases.mjs` | routing and grounding cases; live cases run with a model key |

Measured retrieval result on the demo policy documents: recall@1 rose from 14/16 to 15/16 and MRR from 0.917 to 0.969 with structured chunks. The documents are short, so the gain is modest.

---

## 9. Data model used by the AI

No schema changes were needed for the agentic features. Everything uses existing Supabase tables, and the stored knowledge graph lives in Neo4j:

| Table | Used for |
|---|---|
| `invoices`, `invoice_items`, `payments`, `customers`, `products`, `recurring_invoices` | ledger, knowledge graph, growth analysis |
| `expenses`, `compliance_tasks` | weekly report, compliance agent |
| `business_knowledge` | policy documents, AI playbook (category `ai_playbook`), org clock (category `data_as_of`) |
| `business_knowledge_chunks` | chunk embeddings for hybrid search |
| `ai_memories` | long-term memory (`match_ai_memories` RPC) |
| `ai_tool_traces`, `ai_requests`, `ai_chat_messages`, `ai_conversations` | traces, usage and cost, chat history |
| `collection_logs` | outreach de-duplication |

---

## 10. Code map

```
src/modules/ai/
  core/          orchestrator, critic, structured tasks, runtime (breakers, token bucket)
  intent/        intent router
  workspace/     tool registry (27 tools), read models
  skills/        collections_sweep, month_end_close, cash_shortfall_response, growth_plan
  growth/        connectors, knowledge graph, growth analysis, brain view, daily briefing (agent team)
  reports/       weekly report
  retrieval/     chunker, query planner, document retriever, fusion/rerank, GraphRAG, retrieve service
  graph/         stored knowledge graph: ontology builder, diff sync, Neo4j / Postgres stores, queries
  search/        indexing and hybrid search
  memory/        long-term memory
  feedback/      learning from approvals and edits
  actions/       approval-gated executor
  playbook/      owner-written business context
  infra/         model router, budget, cache, traces
src/core/clock/  org clock (as-of date)
```

For behaviour details at the level of single functions, see [`src/modules/ai/context.md`](../src/modules/ai/context.md).
