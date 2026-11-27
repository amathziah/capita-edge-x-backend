-- Refund a reserved AI query slot when the request fails before producing an
-- answer (model outage, orchestrator error). Never drops below zero.
CREATE OR REPLACE FUNCTION public.release_ai_quota(
    p_organization_id uuid,
    p_period_start date
) RETURNS bigint
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    UPDATE public.ai_quota_counters
    SET query_count = GREATEST(query_count - 1, 0),
        updated_at = now()
    WHERE organization_id = p_organization_id AND period_start = p_period_start
    RETURNING query_count;
$$;

REVOKE ALL ON FUNCTION public.release_ai_quota(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_ai_quota(uuid, date) TO service_role;
