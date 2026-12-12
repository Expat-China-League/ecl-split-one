BEGIN;

ALTER TABLE public.lzyumi_viewer_refresh_jobs
  ADD COLUMN owner_requested BOOLEAN NOT NULL DEFAULT false,
  DROP CONSTRAINT lzyumi_viewer_refresh_jobs_distinct_profiles_check,
  ADD CONSTRAINT lzyumi_viewer_refresh_jobs_requester_mode_check
    CHECK (owner_requested = (requester_profile_id = target_profile_id));

COMMIT;
