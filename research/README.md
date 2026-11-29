# Research: trustworthy agentic AI for small-business finance

Branch: `research/trustworthy-agentic-ai` (backend and frontend).

## Question

> Do per-claim sources and approval gates improve users' calibrated trust in a finance agent without slowing them down, and can approval feedback personalize the agent over time?

## Phases

| # | Phase | Status | Where |
|---|---|---|---|
| 1 | **Evaluation harness**: ablation switches, run metadata, Python statistics and reports | Built | `src/modules/ai/research/`, `tests/eval/`, `research/analysis/` |
| 2 | **Memory + personalization from approval feedback**: episodic, semantic and procedural memory; learning from edits | Planned (needs new DB tables) | — |
| 3 | **HCI layer + user study**: per-claim sources, live progress, editable skill plans, a study with 8–12 users | Planned | frontend |
| 4 | **Knowledge graph / GraphRAG** for multi-hop questions, compared with plain RAG | Optional | — |

## Phase 1: ablations

Four components can be switched off for a single request (`context.research`) or for the whole process (`AI_RESEARCH_ABLATIONS=critic,templates`). They all default to **on**, so production behaviour is unchanged.

| Switch | Component | Question it answers |
|---|---|---|
| `critic` | Post-hoc grounding verifier | Does the critic catch anything the other layers miss, and at what token cost? |
| `templates` | Deterministic overrides for cash flow / expense / overdue answers | How much fact accuracy comes from templates rather than the model? |
| `router` | LLM intent router (off = everything goes to the tool loop) | Is a separate routing call worth its latency? |
| `groundingRules` | GROUNDING RULES section of the system prompt | How much do prompt rules reduce untraceable numbers? |

Named configs live in `tests/eval/configs.mjs`: `full`, `no_critic`, `no_templates`, `no_router`, `no_grounding_rules`, `minimal`.

### Run

```bash
# one-time: Python analysis environment
cd research/analysis && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && cd -

npm run test:eval                       # offline tests (no API key)
npm run research:test                   # Python tests

# needs GEMINI_API_KEY in .env; ~250k tokens per config per repeat
npm run eval:ai -- --config no_critic --repeat 3
npm run eval:ablations                  # every config × 3 repeats, then the report
npm run research:report                 # report over everything in tests/eval/results/
```

The report goes to `research/analysis/out/`: `report.md`, `metrics.csv` and `ablation.png`.

### How results are analysed

- **Unit of analysis is the case.** Repeated runs of one case are correlated, so 95% intervals come from a cluster bootstrap that resamples cases.
- **Comparisons are paired** on case id. The exact McNemar test is applied to per-case majority pass, and the bootstrap CI to the per-case pass-rate difference.
- **Hallucination rate** is the share of answers containing a number that can't be traced to tool results or the user's message (the eval's deterministic grounding check).
- **Critic agreement** reports precision, recall, false-alarm rate and Cohen's κ against that grounding check. The check covers numbers only, so review the critic's "false alarms" by hand before concluding.
- With about 40 cases only large effects reach significance. Phase 1 should therefore also grow the case set, aiming for 150 or more (see `tests/eval/README.md`, "Adding a case").

## Data rules

- The eval and the analysis never touch the real database. The eval swaps the Supabase client for an in-memory fixture.
- The Supabase project in `.env` contains live organizations. Research schema changes (Phase 2) need an explicit migration in `database/migrations/` and the owner's go-ahead. Never seed research data into real organizations.
