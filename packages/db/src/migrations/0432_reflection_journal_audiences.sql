CREATE OR REPLACE FUNCTION public.seed_reflection_authority_cutoffs()
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
WITH leaves AS (
  SELECT terminal_leaf_handle AS leaf FROM public.reflection_record_authority_closure
  UNION SELECT access_namespace_id::text FROM public.reflection_record_authority_alternatives
), audiences AS MATERIALIZED (
  SELECT r.namespace_id::text AS leaf, r.kind, r.external_context, r.archived_at, r.human_actor_ids,
    public.moderation_effective_humans(r.human_actor_ids, r.id) AS effective,
    ARRAY(SELECT a.id FROM public.room_members m JOIN public.actors a ON a.id = m.actor_id
      JOIN public.users u ON u.id = a.owner_id
      WHERE m.room_id = r.id AND a.kind = 'user' AND u.disabled_at IS NULL ORDER BY a.id)
      IS DISTINCT FROM ARRAY(SELECT id FROM unnest(r.human_actor_ids) ids(id) ORDER BY id) AS inconsistent,
    EXISTS (SELECT 1 FROM public.rooms sibling WHERE sibling.namespace_id = r.namespace_id
      AND sibling.id <> r.id AND (sibling.parent_room_id IS DISTINCT FROM r.id OR sibling.external_context)) AS ambiguous
  FROM public.rooms r JOIN leaves ON leaves.leaf = r.namespace_id::text WHERE r.kind <> 'subthread'
), suspect AS (
  SELECT DISTINCT c.terminal_leaf_handle AS leaf
    FROM public.reflection_record_authority_projections p
    JOIN public.reflection_record_authority_closure c
      ON c.record_id = p.record_id AND c.closure_generation = p.projection_generation
    LEFT JOIN public.reflection_record_authority_alternatives a
      ON a.record_id = p.record_id AND a.projection_generation = p.projection_generation
    LEFT JOIN audiences source ON source.leaf = c.terminal_leaf_handle
    LEFT JOIN audiences audience ON audience.leaf = a.access_namespace_id::text
    WHERE p.current AND p.cutoff_processing_state = 'current'
      AND (source.leaf IS NULL OR source.external_context OR source.archived_at IS NOT NULL
        OR source.inconsistent OR source.ambiguous OR audience.leaf IS NULL OR audience.kind <> 'access'
        OR audience.inconsistent OR audience.ambiguous OR audience.external_context OR audience.archived_at IS NOT NULL
        OR NOT (source.effective @> audience.human_actor_ids)
        OR (a.includes_public_boundary AND source.kind <> 'open')
        OR ((NOT (audience.human_actor_ids @> source.effective)
             OR (source.kind = 'open' AND NOT a.includes_public_boundary))
            AND public.reflection_is_native_journal(p.record_id, p.projection_generation)))
)
INSERT INTO public.reflection_authority_cutoffs AS live (terminal_leaf_handle, pending_since, next_boundary_at)
  SELECT leaves.leaf, CASE WHEN suspect.leaf IS NOT NULL THEN statement_timestamp() END,
    public.reflection_authority_next_boundary(leaves.leaf)
  FROM leaves LEFT JOIN suspect USING (leaf)
  ON CONFLICT (terminal_leaf_handle) DO UPDATE SET
    pending_since = least(live.pending_since, excluded.pending_since),
    expanded_through = CASE WHEN excluded.pending_since IS NULL THEN live.expanded_through END,
    next_boundary_at = least(live.next_boundary_at, excluded.next_boundary_at),
    change_transaction = NULL;
$$;
--> statement-breakpoint
SELECT public.seed_reflection_authority_cutoffs();
