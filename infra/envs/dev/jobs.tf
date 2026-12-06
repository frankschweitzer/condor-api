# INFRA-7: background jobs for condor-api (dev).
# See infra/README.md (Background jobs).
#
# - Cloud Tasks queue `booking-jobs`: delayed one-off jobs (booking request
#   expiry, reminders: BE-19 / BE-21). The app enqueues as the runtime SA.
# - Cloud Scheduler job `condor-api-sweep`: POST /internal/jobs/sweep every
#   15 minutes.
#
# Both call the public Cloud Run service with a Google OIDC token minted for
# the dedicated invoker SA below. The service is public (cloudrun.tf), so the
# app checks that token itself (src/middleware/job-auth.ts): signature,
# issuer, audience = local.jobs_audience, email = the invoker SA.

data "google_project" "this" {
  project_id = local.project_id
}

locals {
  jobs_queue_name = "booking-jobs"

  # The service's deterministic URL, https://<service>-<project number>.<region>.run.app.
  # Built from parts rather than read from the service so the service's own
  # env (JOBS_OIDC_AUDIENCE) can use it without a dependency cycle. The check
  # below makes sure Cloud Run really serves it.
  jobs_service_host = "${local.api_service_name}-${data.google_project.this.number}.${var.region}.run.app"
  jobs_audience     = "https://${local.jobs_service_host}"

  jobs_queue_id = "projects/${local.project_id}/locations/${var.region}/queues/${local.jobs_queue_name}"

  # Added to the service's env (cloudrun.tf, local.api_env).
  jobs_env = {
    JOBS_OIDC_AUDIENCE = local.jobs_audience
    JOBS_INVOKER_EMAIL = google_service_account.jobs_invoker.email
    JOBS_QUEUE         = local.jobs_queue_id
  }
}

check "jobs_audience_is_a_service_url" {
  assert {
    condition     = contains(google_cloud_run_v2_service.api.urls, local.jobs_audience)
    error_message = "local.jobs_audience (${local.jobs_audience}) is not one of the service's URLs; job calls would get the wrong audience and the app would reject them."
  }
}

# --- Identity ---------------------------------------------------------------

# The identity in every OIDC token Cloud Tasks and Cloud Scheduler send. It has
# no roles: the app only checks that the token was minted for it. (No
# run.invoker either: the service is public. If api_allow_unauthenticated is
# ever turned off, grant it roles/run.invoker on the service.)
resource "google_service_account" "jobs_invoker" {
  project      = local.project_id
  account_id   = "condor-jobs-invoker"
  display_name = "Condor jobs invoker (Cloud Tasks / Scheduler)"
  description  = "OIDC identity Cloud Tasks and Cloud Scheduler use to call condor-api /internal/jobs. No roles, no keys."
}

# Creating a task with an OIDC token for the invoker needs actAs on it. The
# runtime SA already has roles/cloudtasks.enqueuer (iam.tf).
resource "google_service_account_iam_member" "api_runtime_acts_as_jobs_invoker" {
  service_account_id = google_service_account.jobs_invoker.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.api_runtime.member
}

# --- Cloud Tasks ------------------------------------------------------------

resource "google_cloud_tasks_queue" "booking_jobs" {
  project  = local.project_id
  location = var.region
  name     = local.jobs_queue_name

  # Every task in this queue goes to the condor-api service with an OIDC token
  # for the invoker, whatever host or auth the enqueuer put on the task: the
  # task only chooses the path (e.g. /internal/jobs/booking-expiry) and body.
  http_target {
    uri_override {
      scheme                    = "HTTPS"
      host                      = local.jobs_service_host
      uri_override_enforce_mode = "ALWAYS"
    }
    oidc_token {
      service_account_email = google_service_account.jobs_invoker.email
      audience              = local.jobs_audience
    }
  }

  # The service runs at most 2 instances x 80 requests (cloudrun.tf).
  rate_limits {
    max_dispatches_per_second = 5
    max_concurrent_dispatches = 10
  }

  # Handlers are idempotent (non-2xx => retry). About an hour of retries.
  retry_config {
    max_attempts       = 10
    min_backoff        = "10s"
    max_backoff        = "600s"
    max_doublings      = 4
    max_retry_duration = "3600s"
  }

  # Log every dispatch attempt in dev (a handful a day; well inside free logging).
  stackdriver_logging_config {
    sampling_ratio = 1.0
  }

  depends_on = [module.apis] # cloudtasks.googleapis.com
}

# --- Cloud Scheduler --------------------------------------------------------

resource "google_cloud_scheduler_job" "sweep" {
  project     = local.project_id
  region      = var.region
  name        = "${local.api_service_name}-sweep"
  description = "POST /internal/jobs/sweep on condor-api every 15 minutes (booking expiry/reminder sweep, BE-19/BE-21)."
  schedule    = "*/15 * * * *"
  time_zone   = "Etc/UTC"

  # The service's request timeout is 60s.
  attempt_deadline = "60s"

  # No retry_config: the default (retry_count 0) is what we want, since the
  # next run is 15 minutes away. An explicit retry_count = 0 is not stored by
  # the API and shows as a perpetual diff.

  http_target {
    http_method = "POST"
    uri         = "${local.jobs_audience}/internal/jobs/sweep"

    oidc_token {
      service_account_email = google_service_account.jobs_invoker.email
      audience              = local.jobs_audience
    }
  }

  depends_on = [module.apis] # cloudscheduler.googleapis.com
}

# --- Outputs ----------------------------------------------------------------

output "jobs_queue_id" {
  description = "Full Cloud Tasks queue name (env JOBS_QUEUE) for enqueueing booking jobs."
  value       = google_cloud_tasks_queue.booking_jobs.id
}

output "jobs_invoker_service_account_email" {
  description = "Identity in the OIDC tokens Cloud Tasks / Scheduler send (env JOBS_INVOKER_EMAIL)."
  value       = google_service_account.jobs_invoker.email
}

output "jobs_oidc_audience" {
  description = "Audience of those OIDC tokens (env JOBS_OIDC_AUDIENCE)."
  value       = local.jobs_audience
}

output "jobs_sweep_scheduler_job" {
  value = google_cloud_scheduler_job.sweep.name
}
