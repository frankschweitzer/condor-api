# INFRA-4: Cloud Run service condor-api and the migration job (dev).
# See infra/README.md (Cloud Run).
#
# Who owns what: Terraform owns the configuration (identity, env, secrets,
# Cloud SQL, scaling, IAM). Deploys own the image: `gcloud run services update
# --image` / `gcloud run jobs update --image` (by hand now, CI on merge in
# INFRA-10). Terraform ignores image changes so a plan never rolls a deploy
# back. Terraform creates both with a public placeholder image because the
# service can't exist without one; the first real image is pushed right after
# (README, "First deploy").

variable "api_allow_unauthenticated" {
  description = <<-EOT
    Let anyone invoke the condor-api service (allUsers => roles/run.invoker).
    The web and mobile apps call it directly and the app does its own
    Firebase ID-token auth on every route except /healthz, so Cloud Run's IAM
    check stays off. Set false to require an IAM identity token on every request.
  EOT
  type        = bool
  default     = true
}

variable "api_cpu_always_allocated" {
  description = <<-EOT
    Keep CPU allocated outside requests (instance-based billing, gcloud's
    --no-cpu-throttling). Lets pushes that outlive the response finish
    promptly; costs every second an instance is up, not just while it serves.
    Off in dev; see README.
  EOT
  type        = bool
  default     = false
}

locals {
  api_service_name = "condor-api"
  # Public sample image, used only until the first real image is deployed.
  api_placeholder_image = "us-docker.pkg.dev/cloudrun/container/hello"

  # Settings the service and the migration job share.
  api_env = merge({
    NODE_ENV            = "production"
    FIREBASE_PROJECT_ID = local.project_id # Firebase lives in the GCP project
    LOG_LEVEL           = "info"
    PUSH_SENDER         = "fcm"
  }, local.jobs_env)                # JOBS_* for /internal/jobs (INFRA-7, jobs.tf)
  cloudsql_mount_path = "/cloudsql" # DATABASE_URL uses host=/cloudsql/<connection name>
}

resource "google_cloud_run_v2_service" "api" {
  project  = local.project_id
  location = var.region
  name     = local.api_service_name
  ingress  = "INGRESS_TRAFFIC_ALL"
  labels   = { env = local.env, app = "condor" }

  deletion_protection = true

  template {
    service_account = google_service_account.api_runtime.email
    timeout         = "60s"

    # Dev: scale to zero. Max 2 also bounds Postgres connections (node-postgres
    # pools up to 10 per instance; db-f1-micro allows ~25).
    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }
    max_instance_request_concurrency = 80

    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [module.cloud_sql.connection_name]
      }
    }

    containers {
      image = local.api_placeholder_image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle          = !var.api_cpu_always_allocated
        startup_cpu_boost = true
      }

      dynamic "env" {
        for_each = local.api_env
        content {
          name  = env.key
          value = env.value
        }
      }

      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = module.cloud_sql.database_url_secret_id
            version = "latest"
          }
        }
      }

      volume_mounts {
        name       = "cloudsql"
        mount_path = local.cloudsql_mount_path
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image, # owned by deploys, see top of file
      client,
      client_version,
    ]
  }

  depends_on = [
    module.apis, # run.googleapis.com
    google_project_iam_member.api_runtime,
    google_secret_manager_secret_iam_member.api_runtime,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "api_public" {
  count = var.api_allow_unauthenticated ? 1 : 0

  project  = local.project_id
  location = google_cloud_run_v2_service.api.location
  name     = google_cloud_run_v2_service.api.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# Applies migrations/ with `node dist/db/migrate.js` from the same image.
# Run it before deploying a new service revision:
#   gcloud run jobs update condor-api-migrate --image <image> --region us-central1
#   gcloud run jobs execute condor-api-migrate --wait --region us-central1
resource "google_cloud_run_v2_job" "migrate" {
  project  = local.project_id
  location = var.region
  name     = "${local.api_service_name}-migrate"
  labels   = { env = local.env, app = "condor" }

  deletion_protection = true

  template {
    task_count = 1

    template {
      service_account = google_service_account.api_runtime.email
      timeout         = "600s"
      max_retries     = 0 # a failed migration needs a person, not a retry

      volumes {
        name = "cloudsql"
        cloud_sql_instance {
          instances = [module.cloud_sql.connection_name]
        }
      }

      containers {
        image   = local.api_placeholder_image
        command = ["node", "dist/db/migrate.js"]

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }

        env {
          name  = "NODE_ENV"
          value = local.api_env.NODE_ENV
        }

        env {
          name = "DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = module.cloud_sql.database_url_secret_id
              version = "latest"
            }
          }
        }

        volume_mounts {
          name       = "cloudsql"
          mount_path = local.cloudsql_mount_path
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].template[0].containers[0].image, # owned by deploys
      client,
      client_version,
    ]
  }

  depends_on = [
    module.apis,
    google_project_iam_member.api_runtime,
    google_secret_manager_secret_iam_member.api_runtime,
  ]
}

output "api_service_name" {
  value = google_cloud_run_v2_service.api.name
}

output "api_service_url" {
  value = google_cloud_run_v2_service.api.uri
}

output "api_migrate_job_name" {
  value = google_cloud_run_v2_job.migrate.name
}
