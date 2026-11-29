terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
  }
}

variable "project_id" {
  description = "Project to enable the APIs on."
  type        = string
}

variable "extra_apis" {
  description = "Additional APIs to enable on top of the Condor baseline."
  type        = list(string)
  default     = []
}

locals {
  # Baseline from the design doc's System architecture.
  baseline_apis = [
    "artifactregistry.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "cloudscheduler.googleapis.com",
    "cloudtasks.googleapis.com",
    "firebase.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com", # Workload Identity Federation token exchange
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "serviceusage.googleapis.com",
    "sqladmin.googleapis.com",
    "sts.googleapis.com", # Workload Identity Federation
  ]

  apis = toset(concat(local.baseline_apis, var.extra_apis))
}

resource "google_project_service" "this" {
  for_each = local.apis

  project = var.project_id
  service = each.value

  # Turning an API off can break running resources; never do it implicitly.
  disable_on_destroy         = false
  disable_dependent_services = false
}

output "enabled_apis" {
  description = "APIs this module enabled."
  value       = sort([for s in google_project_service.this : s.service])
}
