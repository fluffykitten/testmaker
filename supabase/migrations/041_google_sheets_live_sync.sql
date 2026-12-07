-- Migration 041: Live Google Sheets Sync for Exam Results
-- Creates quiz_sheet_links configuration/queue table, RLS policies for authenticated teachers,
-- and a dirty-flag trigger on quiz_submissions that coalesces 150-student bursts & MCQ regrades.

CREATE TABLE IF NOT EXISTS public.quiz_sheet_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quiz_id text NOT NULL UNIQUE,
  quiz_code text NOT NULL,
  spreadsheet_id text NOT NULL,
  spreadsheet_url text NOT NULL,
  tab_prefix text NOT NULL DEFAULT '',
  sync_tabs jsonb NOT NULL DEFAULT '{"gradebook":true,"itemAnalysis":false,"responseMatrix":false,"writtenResponses":false,"proctoringLog":false}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  needs_sync boolean NOT NULL DEFAULT false,
  last_dirty_at timestamptz,
  syncing_since timestamptz,
  last_synced_at timestamptz,
  last_synced_row_count integer,
  last_error text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quiz_sheet_links_dirty
  ON public.quiz_sheet_links (last_dirty_at)
  WHERE enabled = true AND needs_sync = true;

CREATE INDEX IF NOT EXISTS idx_quiz_sheet_links_quiz_code
  ON public.quiz_sheet_links (UPPER(TRIM(quiz_code)));

ALTER TABLE public.quiz_sheet_links ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Teacher select quiz_sheet_links" ON public.quiz_sheet_links;
DROP POLICY IF EXISTS "Teacher insert quiz_sheet_links" ON public.quiz_sheet_links;
DROP POLICY IF EXISTS "Teacher update quiz_sheet_links" ON public.quiz_sheet_links;
DROP POLICY IF EXISTS "Teacher delete quiz_sheet_links" ON public.quiz_sheet_links;

CREATE POLICY "Teacher select quiz_sheet_links"
  ON public.quiz_sheet_links
  FOR SELECT
  TO public
  USING ((SELECT public.is_authenticated_teacher()));

CREATE POLICY "Teacher insert quiz_sheet_links"
  ON public.quiz_sheet_links
  FOR INSERT
  TO public
  WITH CHECK ((SELECT public.is_authenticated_teacher()));

CREATE POLICY "Teacher update quiz_sheet_links"
  ON public.quiz_sheet_links
  FOR UPDATE
  TO public
  USING ((SELECT public.is_authenticated_teacher()))
  WITH CHECK ((SELECT public.is_authenticated_teacher()));

CREATE POLICY "Teacher delete quiz_sheet_links"
  ON public.quiz_sheet_links
  FOR DELETE
  TO public
  USING ((SELECT public.is_authenticated_teacher()));

CREATE OR REPLACE FUNCTION public.mark_quiz_sheet_dirty()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_quiz_id text;
  v_quiz_code text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_quiz_id := OLD.quiz_id;
    v_quiz_code := UPPER(TRIM(COALESCE(OLD.quiz_code, '')));
  ELSE
    v_quiz_id := NEW.quiz_id;
    v_quiz_code := UPPER(TRIM(COALESCE(NEW.quiz_code, '')));
  END IF;

  UPDATE public.quiz_sheet_links
  SET
    needs_sync = true,
    last_dirty_at = COALESCE(last_dirty_at, NOW()),
    updated_at = NOW()
  WHERE enabled = true
    AND (
      quiz_id = v_quiz_id
      OR (v_quiz_code <> '' AND UPPER(TRIM(quiz_code)) = v_quiz_code)
    );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_quiz_submissions_mark_sheet_dirty ON public.quiz_submissions;
CREATE TRIGGER trg_quiz_submissions_mark_sheet_dirty
  AFTER INSERT OR UPDATE OR DELETE
  ON public.quiz_submissions
  FOR EACH ROW
  EXECUTE FUNCTION public.mark_quiz_sheet_dirty();

-- Background flush scheduler (runs every 30 seconds via pg_cron + pg_net only when dirty rows exist).
DO $$
BEGIN
  IF to_regnamespace('cron') IS NOT NULL AND to_regnamespace('net') IS NOT NULL THEN
    PERFORM cron.unschedule(jobid)
    FROM cron.job
    WHERE jobname = 'flush-dirty-google-sheets';

    PERFORM cron.schedule(
      'flush-dirty-google-sheets',
      '30 seconds',
      $cron$
      SELECT net.http_post(
        url := 'https://jtxmlmexvfvrkhfavwdr.supabase.co/functions/v1/sync-google-sheet',
        headers := '{"Content-Type":"application/json"}'::jsonb,
        body := '{"action":"flush_dirty"}'::jsonb
      )
      WHERE EXISTS (
        SELECT 1 FROM public.quiz_sheet_links
        WHERE enabled = true AND needs_sync = true
      );
      $cron$
    );
  END IF;
END;
$$;
