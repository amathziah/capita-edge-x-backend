# Research: trustworthy agentic AI for small-business finance

Branch: `research/trustworthy-agentic-ai` (backend and frontend). Updated 2026-11-29.

## Question

> Do per-claim sources and approval gates improve users' calibrated trust in a finance agent without slowing them down, and can approval feedback personalize the agent over time?

## Phases

| # | Phase | Status | Where |
|---|---|---|---|
| 1 | **Evaluation harness**: ablation switches, run metadata, Python statistics and reports | ✅ Built; first ablation run done | `src/modules/ai/research/`, `tests/eval/`, `research/analysis/` |
| 2 | **Memory + personalization from approval feedback**: memory store, feedback log, learning from edits, editable drafts | ✅ Built and wired (backend + frontend); not yet measured | `src/modules/ai/memory/`, `src/modules/ai/feedback/`, migration `20261129_ai_memory_feedback.sql`, frontend `AISkillPlanCard` |
| 3 | **HCI layer + user study**: per-claim sources, live progress, editable skill plans, "what Capita remembers" view, a study with 8–12 users | Planned | frontend |
| 4 | **Knowledge graph / GraphRAG** for multi-hop questions, compared with plain RAG | Optional | — |

## Phase 1: ablations

Five components can be switched off for a single request (`context.research`) or for the whole process (`AI_RESEARCH_ABLATIONS=critic,templates`). They all default to **on**, so production behaviour is unchanged.

| Switch | Component | Question it answers |
|---|---|---|
| `critic` | Post-hoc grounding verifier | Does the critic catch anything the other layers miss, and at what token cost? |
| `templates` | Deterministic overrides for cash flow / expense / overdue answers | How much fact accuracy comes from templates rather than the model? |
| `router` | LLM intent router (off = everything goes to the tool loop) | Is a separate routing call worth its latency? |
| `groundingRules` | GROUNDING RULES section of the system prompt | How much do prompt rules reduce untraceable numbers? |
| `memory` | Long-term memory recall (tool loop and collections drafts) | Does learned personalization reduce how much users edit drafts? |

Named configs live in `tests/eval/configs.mjs`: `full`, `no_critic`, `no_templates`, `no_router`, `no_grounding_rules`, `no_memory`, `minimal`.

### Run

```bash
# one-time: Python analysis environment
cd research/analysis && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && cd -

npm run test:eval                       # offline tests (no API key)
npm run research:test                   # Python tests

# needs GEMINI_API_KEY in .env; ~250k tokens per config per repeat
npm run eval:ai -- --config no_critic --repeat 3
npm run eval:ablations                  # every config × 3 repeats (concurrency 1), then the report
npm run eval:ablations -- --configs full,no_critic --repeat 3
npm run research:report                 # report over everything in tests/eval/results/
```

The report goes to `research/analysis/out/`: `report.md`, `metrics.csv` and `ablation.png`. Each result row also stores the tool arguments the model used (`toolArgs`). Keep one-off diagnostic runs in `tests/eval/results/debug/` so the report doesn't count them.

### How results are analysed

- **Unit of analysis is the case.** Repeated runs of one case are correlated, so 95% intervals come from a cluster bootstrap that resamples cases.
- **Comparisons are paired** on case id. The exact McNemar test is applied to per-case majority pass, and the bootstrap CI to the per-case pass-rate difference.
- **Hallucination rate** is the share of answers containing a number that can't be traced to tool results or the user's message (the eval's deterministic grounding check).
- **Critic agreement** reports precision, recall, false-alarm rate and Cohen's κ against that grounding check. The check covers numbers only, so review the critic's "false alarms" by hand before concluding.

### Result 1: `full` vs `no_critic` (2026-11-29, gemini-2.5-flash, 37 cases × 3 runs, judge off)

| | `full` | `no_critic` |
|---|---|---|
| Pass rate | 95.5% [91.0, 99.1] | 95.5% [89.2, 100] |
| Δ pass rate | — | +0.0 pp [−3.6, +3.6], p = 1.0 |
| Latency p50 / p95 | 4.5s / 10.6s | 3.5s / 5.1s |
| Tokens per answer | 6,486 | 5,495 |

Findings:
1. **The critic changes no outcomes** (by design it only flags, never revises) but roughly doubles p95 latency and adds ~18% tokens.
2. **All 8 critic flags were false alarms.** Each was reviewed by hand: the flagged figures were correct in the fixture. Precision 0/8.
3. **The critic is structurally blind to the worst failure.** The only untraceable number in the run ("45 days overdue", truth 75, `robustness.follow_up`) came from an answer given without any tool call, and the critic skips answers with no tool calls. Next experiment: run the critic (or force a tool lookup) whenever an answer states business numbers without tool evidence.
4. **Noise floor.** The two configs produce the same answers up to sampling, yet fact accuracy differed by ~5 pp (93.7% vs 88.9%). On 37 cases, differences under ~5 pp are noise, so the case set needs to grow to 150+.

The run also exposed a bug: Gemini sometimes passes an undeclared `customerName` argument to customer tools, which read only `customerId` (`facts.nimbus_history` failed 8/10). Fixed in `52a5978`; the case now passes 4/4.

## Phase 2: memory and approval feedback

```
 user edits / rejects a draft ──▶ ai_feedback_events ──▶ meaningful edit or rejection
          ▲                         (decision, edit       of a customer reminder
          │                          distance, latency)            │
          │                                                        ▼
 next draft for that customer ◀── recall ◀────────────── ai_memories (procedural,
   "Tailored from your past edits"                         scope = customer)
```

| Piece | Behaviour |
|---|---|
| `ai_memories` + `match_ai_memories` | Episodic / semantic / procedural memories with 768-d embeddings (HNSW). Retrieval = cosine similarity × salience. The RPC is backend-only (EXECUTE revoked from `anon` and `authenticated`). |
| `AIMemoryService` | `remember` reinforces near-duplicates (similarity ≥ 0.95) instead of storing them twice; `recall` skips the embedding call when the org has no memories (cached `hasAny`); every method fails open. |
| `AIFeedbackService` | Word-level edit distance decides approved vs edited. A missing original keeps the distance unknown. Edits ≥ 0.15 and rejections of customer reminders become procedural memories, summarized in one sentence by the model (deterministic fallback). |
| Agent | The tool loop adds recalled memories to the system prompt, marked "may be outdated; figures still come from tools". Answers that used memory are never cached. `collections_sweep` uses per-customer preferences for tone and wording only. |
| Endpoints | `POST /ai/feedback`, `GET /ai/memories`, `DELETE /ai/memories/:id`. Sending reminders, approving actions and the `rejected` list log feedback in the background. |
| Frontend | Sweep drafts are editable; "Edited" and "Tailored from your past edits" badges; send passes original + final text and decision latency; unticked drafts, "Reject all" and rejected action cards are recorded. |

**Not measured yet.** The eval fixture has no memories, so `full` and `no_memory` currently behave the same. Next: a simulated-user eval (draft → scripted edit → draft again; does the second draft follow the preference, and does edit distance fall?).

## Open risks and gaps

| Risk | Status |
|---|---|
| **Consent.** Production users' edits are logged and turned into memories with no consent flag. | Open. Add a per-org/user consent setting before using real feedback as study data. |
| **Memory poisoning.** Customer data can carry injected instructions; an LLM-written memory could persist them into future prompts. | Partly mitigated (procedural memories are learned only from the user's own edits, labelled as non-data in the prompt). Add sanitization and an eval case. |
| **Real email in testing.** Orgs with a connected Google account send real reminders even with `MOCK_EMAIL=true`. | Open. One org in the live database has this. Test with your own email address as the customer. |
| **Quota RPCs open to `anon`.** `reserve_ai_quota`, `release_ai_quota` and `get_ai_quota_usage` are SECURITY DEFINER and executable with the publishable key. | Open, predates this work. Fix: `REVOKE EXECUTE … FROM anon, authenticated`. |
| **Small, synthetic benchmark; Gemini judging Gemini.** | Open. Grow to 150+ cases, add a second business, hand-label ~100 answers to calibrate the judge. |
| **Memory lifecycle.** No salience decay or expiry; `use_count` is never incremented. Thresholds (0.95 / 0.55 / 0.15) are untuned. | Open. |

## Data rules

- The eval and the analysis never touch the real database. The eval swaps the Supabase client for an in-memory fixture.
- The Supabase project in `.env` contains live organizations. Schema changes need an explicit migration in `database/migrations/` and the owner's go-ahead. Never seed research data into real organizations.
- Phase 2 tables (`ai_feedback_events`, `ai_memories`) are live; anything learned from real users is personal data and falls under the consent item above.
