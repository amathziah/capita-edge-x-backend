-- Research phase 2: agent memory + approval feedback.
-- Branch research/trustworthy-agentic-ai. Additive only: two new tables, one
-- function, no changes to existing tables. Safe to re-run.
--
-- ai_feedback_events  every approve / edit / reject of something the agent
--                     produced (collection drafts, action previews, answers,
--                     insights). The personalization signal and the study log.
-- ai_memories         long-term agent memory with embeddings:
--                       episodic    what happened (conversation summaries)
--                       semantic    facts about the business, customers, user
--                       procedural  how this user likes things done (learned
--                                   from feedback, e.g. tone per customer)

CREATE EXTENSION IF NOT EXISTS vector;

-- ── Feedback events ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.ai_feedback_events (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    user_id         uuid,
    conversation_id uuid REFERENCES public.ai_conversations(id) ON DELETE SET NULL,
    trace_id        uuid,
    subject_type    text NOT NULL CHECK (subject_type IN ('collection_draft', 'action', 'answer', 'insight', 'skill_plan')),
    subject_id      text,                 -- draft id, action type, message id …
    customer_id     uuid,                 -- set when the subject concerns one customer
    decision        text NOT NULL CHECK (decision IN ('approved', 'edited', 'rejected', 'dismissed')),
    original        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- what the agent proposed
    final           jsonb,                                -- what the user kept or sent
    edit_distance   real,                 -- normalised 0..1 between original and final text
    latency_ms      integer,              -- time from shown to decided
    metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_feedback_events_org_created_idx ON public.ai_feedback_events (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_feedback_events_customer_idx ON public.ai_feedback_events (organization_id, customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_feedback_events_trace_idx ON public.ai_feedback_events (trace_id) WHERE trace_id IS NOT NULL;

-- ── Memories ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.ai_memories (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    user_id         uuid,                 -- NULL = shared across the organization
    kind            text NOT NULL CHECK (kind IN ('episodic', 'semantic', 'procedural')),
    scope_type      text NOT NULL DEFAULT 'org' CHECK (scope_type IN ('org', 'user', 'customer', 'vendor')),
    scope_id        text,                 -- customer id etc. when scope_type needs one
    content         text NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
    embedding       vector(768),          -- gemini-embedding-001, same as knowledge chunks
    salience        real NOT NULL DEFAULT 0.5 CHECK (salience BETWEEN 0 AND 1),
    source          text NOT NULL CHECK (source IN ('conversation', 'feedback', 'explicit', 'system')),
    source_ref      text,                 -- conversation id / feedback event id
    use_count       integer NOT NULL DEFAULT 0,
    last_used_at    timestamptz,
    expires_at      timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_memories_org_kind_idx ON public.ai_memories (organization_id, kind, scope_type, scope_id);
CREATE INDEX IF NOT EXISTS ai_memories_embedding_idx ON public.ai_memories USING hnsw (embedding vector_cosine_ops);

-- ── Retrieval ───────────────────────────────────────────────────────────────
-- Nearest memories for one organization (and optionally one user / scope).
-- Score = cosine similarity, lightly weighted by salience. Expired rows skipped.
CREATE OR REPLACE FUNCTION public.match_ai_memories(
    p_organization_id uuid,
    p_query_embedding vector(768),
    p_user_id         uuid DEFAULT NULL,
    p_kinds           text[] DEFAULT NULL,
    p_scope_type      text DEFAULT NULL,
    p_scope_id        text DEFAULT NULL,
    p_match_count     integer DEFAULT 8
) RETURNS TABLE (
    id uuid, kind text, scope_type text, scope_id text, content text,
    salience real, similarity double precision, score double precision, created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
    SELECT m.id, m.kind, m.scope_type, m.scope_id, m.content, m.salience,
           1 - (m.embedding <=> p_query_embedding) AS similarity,
           (1 - (m.embedding <=> p_query_embedding)) * (0.8 + 0.2 * m.salience) AS score,
           m.created_at
    FROM public.ai_memories m
    WHERE m.organization_id = p_organization_id
      AND m.embedding IS NOT NULL
      AND (m.expires_at IS NULL OR m.expires_at > now())
      AND (m.user_id IS NULL OR p_user_id IS NULL OR m.user_id = p_user_id)
      AND (p_kinds IS NULL OR m.kind = ANY (p_kinds))
      AND (p_scope_type IS NULL OR m.scope_type = p_scope_type)
      AND (p_scope_id IS NULL OR m.scope_id = p_scope_id)
    ORDER BY score DESC
    LIMIT LEAST(GREATEST(p_match_count, 1), 50);
$$;

-- SECURITY DEFINER bypasses RLS, so only the backend may call it. Supabase's
-- default privileges grant EXECUTE on new public functions to anon and
-- authenticated directly; revoking from PUBLIC alone does not remove those.
REVOKE ALL ON FUNCTION public.match_ai_memories(uuid, vector, uuid, text[], text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.match_ai_memories(uuid, vector, uuid, text[], text, text, integer) TO service_role;

-- ── Row level security (backend uses service_role; members may read their org) ──
ALTER TABLE public.ai_feedback_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_memories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_feedback_events_org_read ON public.ai_feedback_events;
CREATE POLICY ai_feedback_events_org_read ON public.ai_feedback_events FOR SELECT
    USING (organization_id IN (SELECT ou.organization_id FROM public.organization_users ou WHERE ou.user_id = (SELECT auth.uid())));

DROP POLICY IF EXISTS ai_memories_org_read ON public.ai_memories;
CREATE POLICY ai_memories_org_read ON public.ai_memories FOR SELECT
    USING (organization_id IN (SELECT ou.organization_id FROM public.organization_users ou WHERE ou.user_id = (SELECT auth.uid())));
