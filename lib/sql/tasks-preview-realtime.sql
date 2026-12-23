-- Enable Realtime UPDATE events on public.tasks so the local processing worker
-- can wake immediately when gallery preview regeneration is requested or
-- generate_gallery flips from false to true.
--
-- public.tasks is already in supabase_realtime on the live Photoshoot App
-- project; this snippet is idempotent for other environments.
-- REPLICA IDENTITY FULL lets UPDATE payloads include the previous row so the
-- worker can detect generate_gallery false -> true without relying only on
-- in-memory last-seen state.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'tasks'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.tasks;
  END IF;
END $$;

ALTER TABLE public.tasks REPLICA IDENTITY FULL;
