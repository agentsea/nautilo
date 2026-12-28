-- Replace only the retiring ElevenLabs ID, including aliases and language slots.
-- Keep the canonical default when the old single-voice columns are stale.
UPDATE public.profiles AS p
SET voices = CASE WHEN jsonb_typeof(p.voices) = 'object' THEN
      p.voices || COALESCE((
        SELECT jsonb_object_agg(slot, ref || '{"voiceId":"g7LVvkPWALzPxOQbF6OE","voiceName":"Jade"}'::jsonb)
        FROM jsonb_each(p.voices) AS v(slot, ref)
        WHERE ref->>'voiceId' = 'cgSgspJ2msm6clMCkdW9'
      ), '{}'::jsonb)
      || CASE WHEN p.voice_id = 'cgSgspJ2msm6clMCkdW9' AND NOT (p.voices ? 'default')
           THEN '{"default":{"voiceId":"g7LVvkPWALzPxOQbF6OE","voiceName":"Jade"}}'::jsonb
           ELSE '{}'::jsonb END
    ELSE p.voices END,
    voice_id = CASE WHEN p.voice_id = 'cgSgspJ2msm6clMCkdW9' THEN 'g7LVvkPWALzPxOQbF6OE' ELSE p.voice_id END,
    voice_name = CASE WHEN p.voice_id = 'cgSgspJ2msm6clMCkdW9' THEN 'Jade' ELSE p.voice_name END,
    updated_at = now()
WHERE p.voice_id = 'cgSgspJ2msm6clMCkdW9'
   OR p.voices @? 'strict $.*.voiceId ? (@ == "cgSgspJ2msm6clMCkdW9")';
