# Cloud SQL for PostgreSQL: one instance, the app database and its user, and
# the user's password in Secret Manager. See infra/README.md (Cloud SQL).
#
# Connectivity: public IP with NO authorized networks and encrypted
# connections only. Nothing can connect directly over the network; every
# connection goes through the Cloud SQL Auth Proxy / connectors (dev machines)
# or Cloud Run's built-in Cloud SQL connection, which both authenticate with
# IAM (roles/cloudsql.client) and get ephemeral certificates from the Cloud
# SQL Admin API. No VPC, peering or connector is needed, so it costs nothing
# extra.

terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6, < 4.0"
    }
  }
}

variable "project_id" {
  description = "Project to create the instance in."
  type        = string
}

variable "region" {
  description = "Region for the instance."
  type        = string
}

variable "instance_name" {
  description = "Cloud SQL instance name. Names can't be reused for about a week after deletion."
  type        = string
}

variable "database_version" {
  description = "Must match the major version in docker-compose.yml."
  type        = string
  default     = "POSTGRES_17"
}

variable "tier" {
  description = "Machine tier. db-f1-micro is shared-core (no SLA), fine for dev."
  type        = string
  default     = "db-f1-micro"
}

variable "availability_type" {
  description = "ZONAL (single zone) or REGIONAL (HA, about double the cost)."
  type        = string
  default     = "ZONAL"
}

variable "disk_size_gb" {
  description = "Initial SSD size. Autoresize grows it (it never shrinks)."
  type        = number
  default     = 10
}

variable "disk_autoresize_limit_gb" {
  description = "Upper bound for disk autoresize, so a runaway can't grow storage cost without limit."
  type        = number
  default     = 50
}

variable "backup_retained_count" {
  description = "Number of automated daily backups to keep."
  type        = number
  default     = 7
}

variable "database_name" {
  description = "App database."
  type        = string
  default     = "condor"
}

variable "user_name" {
  description = "App database user (built-in password auth)."
  type        = string
  default     = "condor"
}

variable "secret_prefix" {
  description = "Prefix for the Secret Manager secret IDs (<prefix>-db-password, <prefix>-database-url)."
  type        = string
  default     = "condor"
}

variable "labels" {
  description = "Labels for the instance and secrets."
  type        = map(string)
  default     = {}
}

resource "google_sql_database_instance" "this" {
  project          = var.project_id
  region           = var.region
  name             = var.instance_name
  database_version = var.database_version

  # Terraform-side guard: plan/apply refuse to destroy the instance.
  deletion_protection = true

  settings {
    # PG 16+ defaults to Enterprise Plus, which has no shared-core tiers.
    edition           = "ENTERPRISE"
    tier              = var.tier
    availability_type = var.availability_type

    disk_type             = "PD_SSD"
    disk_size             = var.disk_size_gb
    disk_autoresize       = true
    disk_autoresize_limit = var.disk_autoresize_limit_gb

    # API-side guard: the instance can't be deleted (console, gcloud, API)
    # until this is turned off.
    deletion_protection_enabled = true

    user_labels = var.labels

    backup_configuration {
      enabled                        = true
      start_time                     = "08:00" # UTC, ~midnight-1am Pacific
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = 7

      backup_retention_settings {
        retained_backups = var.backup_retained_count
        retention_unit   = "COUNT"
      }
    }

    ip_configuration {
      ipv4_enabled = true # needed by the Auth Proxy and Cloud Run without a VPC
      ssl_mode     = "ENCRYPTED_ONLY"
      # No authorized_networks: no direct connections from any IP.
    }

    maintenance_window {
      day          = 7 # Sunday
      hour         = 9 # UTC
      update_track = "stable"
    }

    # Allows IAM database users later (e.g. people via the Auth Proxy with
    # --auto-iam-authn). The app uses the built-in user below.
    database_flags {
      name  = "cloudsql.iam_authentication"
      value = "on"
    }

    insights_config {
      query_insights_enabled = true # free
    }
  }
}

resource "google_sql_database" "app" {
  project  = var.project_id
  instance = google_sql_database_instance.this.name
  name     = var.database_name
}

# URL-safe (letters and digits only) so it can go in DATABASE_URL unescaped.
resource "random_password" "app" {
  length  = 32
  special = false
}

resource "google_sql_user" "app" {
  project  = var.project_id
  instance = google_sql_database_instance.this.name
  name     = var.user_name
  password = random_password.app.result
}

# Secrets. IAM on them (secretAccessor for the Cloud Run runtime service
# account) is owned by INFRA-3, not this module.

resource "google_secret_manager_secret" "db_password" {
  project   = var.project_id
  secret_id = "${var.secret_prefix}-db-password"
  labels    = var.labels

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "db_password" {
  secret      = google_secret_manager_secret.db_password.id
  secret_data = random_password.app.result
}

# Full DATABASE_URL for Cloud Run. Cloud Run's Cloud SQL connection exposes a
# unix socket at /cloudsql/<connection name>; node-postgres takes the socket
# directory from the `host` query parameter.
resource "google_secret_manager_secret" "database_url" {
  project   = var.project_id
  secret_id = "${var.secret_prefix}-database-url"
  labels    = var.labels

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "database_url" {
  secret = google_secret_manager_secret.database_url.id
  secret_data = format(
    "postgresql://%s:%s@localhost/%s?host=/cloudsql/%s",
    google_sql_user.app.name,
    random_password.app.result,
    google_sql_database.app.name,
    google_sql_database_instance.this.connection_name,
  )
}

output "instance_name" {
  value = google_sql_database_instance.this.name
}

output "connection_name" {
  description = "<project>:<region>:<instance>, for the Auth Proxy and Cloud Run's Cloud SQL connection."
  value       = google_sql_database_instance.this.connection_name
}

output "public_ip_address" {
  description = "Not reachable directly (no authorized networks); informational."
  value       = google_sql_database_instance.this.public_ip_address
}

output "database_name" {
  value = google_sql_database.app.name
}

output "user_name" {
  value = google_sql_user.app.name
}

output "db_password_secret_id" {
  description = "Secret Manager secret holding the app user's password."
  value       = google_secret_manager_secret.db_password.secret_id
}

output "database_url_secret_id" {
  description = "Secret Manager secret holding the Cloud Run DATABASE_URL (unix socket)."
  value       = google_secret_manager_secret.database_url.secret_id
}
