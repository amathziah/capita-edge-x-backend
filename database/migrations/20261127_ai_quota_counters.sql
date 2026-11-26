-- Durable monthly AI quota accounting. Redis is the fast shared counter;
-- these atomic Postgres counters seed Redis and provide failover enforcement.
CREATE TABLE IF NOT EXISTS public.ai_quota_counters (
    organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    period_start date NOT NULL,
    query_count bigint NOT NULL DEFAULT 0 CHECK (query_count >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, period_start)
);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ai_requests' AND column_name = 'created_at'
    ) THEN
        EXECUTE $seed$
            INSERT INTO public.ai_quota_counters (organization_id, period_start, query_count)
            SELECT organization_id, date_trunc('month', created_at)::date, count(*)
            FROM public.ai_requests
            WHERE created_at >= date_trunc('month', now()) AND organization_id IS NOT NULL
            GROUP BY organization_id, date_trunc('month', created_at)::date
            ON CONFLICT (organization_id, period_start)
            DO UPDATE SET query_count = GREATEST(ai_quota_counters.query_count, EXCLUDED.query_count)
        $seed$;
    ELSIF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ai_requests' AND column_name = 'createdAt'
    ) THEN
        EXECUTE $seed$
            INSERT INTO public.ai_quota_counters (organization_id, period_start, query_count)
            SELECT organization_id, date_trunc('month', "createdAt")::date, count(*)
            FROM public.ai_requests
            WHERE "createdAt" >= date_trunc('month', now()) AND organization_id IS NOT NULL
            GROUP BY organization_id, date_trunc('month', "createdAt")::date
            ON CONFLICT (organization_id, period_start)
            DO UPDATE SET query_count = GREATEST(ai_quota_counters.query_count, EXCLUDED.query_count)
        $seed$;
    ELSE
        RAISE EXCEPTION 'ai_requests requires a created_at or createdAt timestamp column';
    END IF;
END;
$$;

ALTER TABLE public.ai_quota_counters ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.get_ai_quota_usage(
    p_organization_id uuid,
    p_period_start date
) RETURNS bigint
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT COALESCE((
        SELECT query_count FROM public.ai_quota_counters
        WHERE organization_id = p_organization_id AND period_start = p_period_start
    ), 0);
$$;

CREATE OR REPLACE FUNCTION public.reserve_ai_quota(
    p_organization_id uuid,
    p_period_start date,
    p_limit bigint
) RETURNS TABLE (allowed boolean, used bigint, quota_limit bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    reserved_count bigint;
BEGIN
    IF p_limit < 1 THEN
        RETURN QUERY SELECT false, 0::bigint, p_limit;
        RETURN;
    END IF;

    INSERT INTO public.ai_quota_counters (organization_id, period_start, query_count)
    VALUES (p_organization_id, p_period_start, 1)
    ON CONFLICT (organization_id, period_start)
    DO UPDATE SET
        query_count = public.ai_quota_counters.query_count + 1,
        updated_at = now()
    WHERE public.ai_quota_counters.query_count < p_limit
    RETURNING query_count INTO reserved_count;

    IF FOUND THEN
        RETURN QUERY SELECT true, reserved_count, p_limit;
        RETURN;
    END IF;

    SELECT query_count INTO reserved_count
    FROM public.ai_quota_counters
    WHERE organization_id = p_organization_id AND period_start = p_period_start;

    RETURN QUERY SELECT false, COALESCE(reserved_count, 0), p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.get_ai_quota_usage(uuid, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reserve_ai_quota(uuid, date, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_ai_quota_usage(uuid, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_ai_quota(uuid, date, bigint) TO service_role;
