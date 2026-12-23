-- Stored knowledge graph of each organization's ledger.
--
-- Nodes and edges are derived data: the sync service
-- (src/modules/ai/graph/kgSync.service.js) rebuilds them from the ledger and
-- writes only what changed (props_hash). Dropping these tables loses nothing
-- that cannot be rebuilt.
--
-- Keys are readable and stable, e.g. 'customer:<uuid>', 'vendor:acme traders',
-- 'state:karnataka', 'month:2026-11', so upserts are idempotent.

CREATE TABLE IF NOT EXISTS public.kg_nodes (
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    node_key   TEXT NOT NULL,
    type       TEXT NOT NULL,
    label      TEXT NOT NULL,
    props      JSONB NOT NULL DEFAULT '{}'::jsonb,
    props_hash TEXT NOT NULL,
    search_tsv TSVECTOR NOT NULL DEFAULT ''::tsvector,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, node_key)
);

CREATE TABLE IF NOT EXISTS public.kg_edges (
    organization_id UUID NOT NULL,
    src_key    TEXT NOT NULL,
    type       TEXT NOT NULL,
    dst_key    TEXT NOT NULL,
    props      JSONB NOT NULL DEFAULT '{}'::jsonb,
    props_hash TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, src_key, type, dst_key),
    FOREIGN KEY (organization_id, src_key) REFERENCES public.kg_nodes (organization_id, node_key) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, dst_key) REFERENCES public.kg_nodes (organization_id, node_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.kg_sync_state (
    organization_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
    builder_version TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'running')),
    node_count  INTEGER NOT NULL DEFAULT 0,
    edge_count  INTEGER NOT NULL DEFAULT 0,
    last_change JSONB NOT NULL DEFAULT '{}'::jsonb,   -- rows upserted / deleted in the last sync
    duration_ms INTEGER,
    error       TEXT,
    synced_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Reverse traversal (who points at this node) and type scans.
CREATE INDEX IF NOT EXISTS idx_kg_edges_dst ON public.kg_edges (organization_id, dst_key, type);
CREATE INDEX IF NOT EXISTS idx_kg_edges_type ON public.kg_edges (organization_id, type);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_type ON public.kg_nodes (organization_id, type);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_search ON public.kg_nodes USING GIN (search_tsv);

-- Full-text vector for entity linking, kept by a trigger (same reason as
-- business_knowledge_chunks: some hosts reject to_tsvector in generated columns).
CREATE OR REPLACE FUNCTION public.refresh_kg_node_search_tsv()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    NEW.search_tsv := setweight(to_tsvector('simple', coalesce(NEW.label, '')), 'A')
                   || setweight(to_tsvector('simple', coalesce(NEW.type, '')), 'B');
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_refresh_kg_node_search_tsv ON public.kg_nodes;
CREATE TRIGGER trg_refresh_kg_node_search_tsv
    BEFORE INSERT OR UPDATE OF label, type ON public.kg_nodes
    FOR EACH ROW EXECUTE FUNCTION public.refresh_kg_node_search_tsv();

-- k-hop neighbourhood in both directions. UNION de-duplicates (node, depth)
-- pairs, so the work is bounded by nodes x depth, not by the number of paths.
CREATE OR REPLACE FUNCTION public.kg_neighborhood(
    p_org UUID,
    p_start TEXT[],
    p_depth INTEGER DEFAULT 1,
    p_edge_types TEXT[] DEFAULT NULL,
    p_limit INTEGER DEFAULT 500
)
RETURNS TABLE (node_key TEXT, depth INTEGER)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    WITH RECURSIVE walk(node_key, depth) AS (
        SELECT s, 0 FROM unnest(p_start) AS s
        UNION
        SELECT CASE WHEN e.src_key = w.node_key THEN e.dst_key ELSE e.src_key END, w.depth + 1
        FROM walk w
        JOIN public.kg_edges e
          ON e.organization_id = p_org
         AND (e.src_key = w.node_key OR e.dst_key = w.node_key)
        WHERE w.depth < LEAST(GREATEST(p_depth, 0), 3)
          AND (p_edge_types IS NULL OR e.type = ANY (p_edge_types))
    )
    SELECT node_key, min(depth)::int AS depth
    FROM walk
    GROUP BY node_key
    ORDER BY min(depth), node_key
    LIMIT LEAST(GREATEST(p_limit, 1), 5000);
$$;

-- Row-level security: members read their own organization's graph. Writes go
-- through the backend's service role only.
ALTER TABLE public.kg_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kg_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kg_sync_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Organization members read kg nodes" ON public.kg_nodes;
CREATE POLICY "Organization members read kg nodes" ON public.kg_nodes FOR SELECT
    USING (organization_id IN (SELECT organization_id FROM public.organization_users WHERE user_id = auth.uid()));
DROP POLICY IF EXISTS "Organization members read kg edges" ON public.kg_edges;
CREATE POLICY "Organization members read kg edges" ON public.kg_edges FOR SELECT
    USING (organization_id IN (SELECT organization_id FROM public.organization_users WHERE user_id = auth.uid()));
DROP POLICY IF EXISTS "Organization members read kg sync state" ON public.kg_sync_state;
CREATE POLICY "Organization members read kg sync state" ON public.kg_sync_state FOR SELECT
    USING (organization_id IN (SELECT organization_id FROM public.organization_users WHERE user_id = auth.uid()));

REVOKE EXECUTE ON FUNCTION public.kg_neighborhood(UUID, TEXT[], INTEGER, TEXT[], INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kg_neighborhood(UUID, TEXT[], INTEGER, TEXT[], INTEGER) TO service_role;
