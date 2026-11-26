-- Hybrid RAG index for business knowledge. Embeddings are 768 dimensions so
-- pgvector can index them with HNSW while retaining cosine similarity.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;

-- Bootstrap the source table too: some deployments have not yet applied the
-- original business_knowledge migration when this feature migration is run.
CREATE TABLE IF NOT EXISTS public.business_knowledge (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT[],
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_business_knowledge_org_cat
    ON public.business_knowledge (organization_id, category);
ALTER TABLE public.business_knowledge ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow members of organization to read business_knowledge"
    ON public.business_knowledge;
CREATE POLICY "Allow members of organization to read business_knowledge"
    ON public.business_knowledge FOR SELECT
    USING (organization_id IN (
        SELECT organization_id FROM public.organization_users WHERE user_id = auth.uid()
    ));

CREATE TABLE IF NOT EXISTS public.business_knowledge_chunks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    business_knowledge_id UUID NOT NULL REFERENCES public.business_knowledge(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    document_hash TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    tags TEXT[] NOT NULL DEFAULT '{}',
    content TEXT NOT NULL,
    embedding extensions.vector(768) NOT NULL,
    search_tsv TSVECTOR NOT NULL DEFAULT ''::tsvector,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (business_knowledge_id, chunk_index)
);

-- Keep the full-text vector in a trigger. Some hosted Postgres versions reject
-- to_tsvector in generated columns as non-immutable despite an explicit config.
CREATE OR REPLACE FUNCTION public.refresh_business_knowledge_chunk_search_tsv()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    NEW.search_tsv := to_tsvector(
        'simple',
        coalesce(NEW.title, '') || ' ' || coalesce(NEW.category, '') || ' ' ||
        coalesce(NEW.content, '') || ' ' || coalesce(array_to_string(NEW.tags, ' '), '')
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_refresh_business_knowledge_chunk_search_tsv
    ON public.business_knowledge_chunks;
CREATE TRIGGER trg_refresh_business_knowledge_chunk_search_tsv
    BEFORE INSERT OR UPDATE OF title, category, tags, content
    ON public.business_knowledge_chunks
    FOR EACH ROW
    EXECUTE FUNCTION public.refresh_business_knowledge_chunk_search_tsv();

CREATE INDEX IF NOT EXISTS idx_bk_chunks_org_doc
    ON public.business_knowledge_chunks (organization_id, business_knowledge_id);
CREATE INDEX IF NOT EXISTS idx_bk_chunks_search_tsv
    ON public.business_knowledge_chunks USING GIN (search_tsv);
CREATE INDEX IF NOT EXISTS idx_bk_chunks_embedding_hnsw
    ON public.business_knowledge_chunks USING hnsw (embedding extensions.vector_cosine_ops);

ALTER TABLE public.business_knowledge_chunks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Organization members read knowledge chunks" ON public.business_knowledge_chunks;
CREATE POLICY "Organization members read knowledge chunks"
    ON public.business_knowledge_chunks FOR SELECT
    USING (organization_id IN (
        SELECT organization_id FROM public.organization_users WHERE user_id = auth.uid()
    ));

CREATE OR REPLACE FUNCTION public.hybrid_search_business_knowledge(
    p_organization_id UUID,
    p_query TEXT,
    p_query_embedding extensions.vector(768),
    p_match_count INTEGER DEFAULT 8
)
RETURNS TABLE (
    business_knowledge_id UUID,
    title TEXT,
    category TEXT,
    tags TEXT[],
    content TEXT,
    score DOUBLE PRECISION,
    matched_terms TEXT[]
)
LANGUAGE SQL
STABLE
SECURITY INVOKER
SET search_path = public, extensions
AS $$
    WITH vector_matches AS (
        SELECT c.id,
               row_number() OVER (ORDER BY c.embedding <=> p_query_embedding) AS rank
        FROM public.business_knowledge_chunks c
        WHERE c.organization_id = p_organization_id
        ORDER BY c.embedding <=> p_query_embedding
        LIMIT greatest(1, least(p_match_count * 4, 100))
    ),
    query_terms AS (
        SELECT websearch_to_tsquery('simple', coalesce(p_query, '')) AS tsq
    ),
    keyword_matches AS (
        SELECT c.id,
               row_number() OVER (ORDER BY ts_rank(c.search_tsv, q.tsq) DESC) AS rank
        FROM public.business_knowledge_chunks c
        CROSS JOIN query_terms q
        WHERE c.organization_id = p_organization_id
          AND numnode(q.tsq) > 0
          AND c.search_tsv @@ q.tsq
        ORDER BY ts_rank(c.search_tsv, q.tsq) DESC
        LIMIT greatest(1, least(p_match_count * 4, 100))
    ),
    fused AS (
        SELECT id, sum(1.0 / (60 + rank))::DOUBLE PRECISION AS score
        FROM (
            SELECT id, rank FROM vector_matches
            UNION ALL
            SELECT id, rank FROM keyword_matches
        ) matches
        GROUP BY id
    )
    SELECT c.business_knowledge_id,
           c.title,
           c.category,
           c.tags,
           c.content,
           fused.score,
           ARRAY[]::TEXT[]
    FROM fused
    JOIN public.business_knowledge_chunks c ON c.id = fused.id
    WHERE c.organization_id = p_organization_id
    ORDER BY fused.score DESC
    LIMIT greatest(1, least(p_match_count, 20));
$$;

GRANT EXECUTE ON FUNCTION public.hybrid_search_business_knowledge(UUID, TEXT, extensions.vector, INTEGER)
    TO authenticated, service_role;
