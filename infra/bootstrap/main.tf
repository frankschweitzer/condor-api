# Bootstrap: the GCP projects, billing link, budgets, and the GCS bucket that
# holds Terraform state for every root module (including this one, after the
# first apply migrates its local state into the bucket).

resource "random_id" "suffix" {
  byte_length = 2
}

locals {
  suffix = coalesce(var.project_id_suffix, random_id.suffix.hex)

  envs = {
    dev  = { name = "condor-dev", budget = var.budgets["dev"] }
    prod = { name = "condor-prod", budget = var.budgets["prod"] }
  }

  # APIs the bootstrap itself needs on the prod project (it hosts the state
  # bucket and can serve as the quota project for budget calls).
  bootstrap_apis = toset([
    "billingbudgets.googleapis.com",
    "cloudbilling.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "serviceusage.googleapis.com",
    "storage.googleapis.com",
  ])
}

resource "google_project" "env" {
  for_each = local.envs

  name            = each.value.name
  project_id      = "${each.value.name}-${local.suffix}"
  billing_account = var.billing_account
  org_id          = var.folder_id == null ? var.org_id : null
  folder_id       = var.folder_id

  labels = {
    app = "condor"
    env = each.key
  }

  # Refuse `terraform destroy` on the projects; flip to "DELETE" deliberately.
  deletion_policy = "PREVENT"
}

resource "google_project_service" "bootstrap" {
  for_each = local.bootstrap_apis

  project            = google_project.env["prod"].project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_billing_budget" "env" {
  for_each = local.envs

  billing_account = var.billing_account
  display_name    = "${each.value.name} monthly"

  budget_filter {
    projects = ["projects/${google_project.env[each.key].number}"]
  }

  amount {
    specified_amount {
      currency_code = var.budget_currency
      units         = tostring(each.value.budget)
    }
  }

  dynamic "threshold_rules" {
    for_each = var.budget_alert_thresholds
    content {
      threshold_percent = threshold_rules.value
      spend_basis       = "CURRENT_SPEND"
    }
  }

  # No notification channels: GCP emails billing account admins and users by
  # default when a threshold is crossed.
}

resource "google_storage_bucket" "tfstate" {
  project  = google_project.env["prod"].project_id
  name     = "${google_project.env["prod"].project_id}-tfstate"
  location = var.state_bucket_location

  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  versioning {
    enabled = true
  }

  # Keep the last 20 superseded versions of each state file.
  lifecycle_rule {
    condition {
      num_newer_versions = 20
      with_state         = "ARCHIVED"
    }
    action {
      type = "Delete"
    }
  }

  labels = {
    app     = "condor"
    purpose = "terraform-state"
  }

  depends_on = [google_project_service.bootstrap]
}
