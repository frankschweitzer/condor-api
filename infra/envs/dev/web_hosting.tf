# WEB-0: deploy condor-web (github.com/frankschweitzer/condor-web) to this
# project's default Firebase Hosting site, https://<project>.web.app, from
# GitHub Actions on main. No service-account keys.
#
# A separate deployer from condor-api's: Hosting rights only, and only
# condor-web's main branch can impersonate it.
#
# Why a second WIF provider and no attribute.ref mapping: the condor-api
# deployer is bound to the pool-wide principalSet `attribute.ref/refs/heads/main`
# (iam.tf), which would match any provider in the pool that maps attribute.ref.
# This provider leaves attribute.ref unmapped, so condor-web tokens never match
# that binding, and instead checks the branch in its attribute_condition.

locals {
  web_github_repository = "frankschweitzer/condor-web"
  # Numeric repo ID (gh api repos/frankschweitzer/condor-web --jq .id), pinned
  # like condor-api's so a deleted-and-recreated repo can't get tokens.
  web_github_repository_id = "1486005111"

  web_deployer_project_roles = {
    # Create Hosting versions and releases on the project's sites.
    hosting_admin = "roles/firebasehosting.admin"
    # firebase-tools reads the Cloud Run service behind the /api rewrite.
    run_viewer = "roles/run.viewer"
    # firebase-tools checks the Hosting API is enabled and bills API quota
    # to the project (serviceusage.services.get / .use).
    service_usage_consumer = "roles/serviceusage.serviceUsageConsumer"
  }
}

# Already enabled on the project (by Firebase); declared so the dependency is
# explicit. Never disabled on destroy.
resource "google_project_service" "firebase_hosting" {
  project = local.project_id
  service = "firebasehosting.googleapis.com"

  disable_on_destroy         = false
  disable_dependent_services = false
}

resource "google_service_account" "web_deployer" {
  project      = local.project_id
  account_id   = "condor-web-deployer"
  display_name = "Condor web CI deployer"
  description  = "Impersonated by GitHub Actions (main branch of ${local.web_github_repository}) via WIF to deploy Firebase Hosting. No keys."
}

resource "google_project_iam_member" "web_deployer" {
  for_each = local.web_deployer_project_roles

  project = local.project_id
  role    = each.value
  member  = google_service_account.web_deployer.member
}

resource "google_iam_workload_identity_pool_provider" "github_web" {
  project                            = local.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "condor-web"
  display_name                       = "condor-web repo"

  # No attribute.ref on purpose (see the top of this file).
  attribute_mapping = {
    "google.subject"          = "assertion.sub"
    "attribute.repository"    = "assertion.repository"
    "attribute.repository_id" = "assertion.repository_id"
  }

  # Only condor-web's main branch; tokens from any other repo or ref are
  # rejected outright.
  attribute_condition = "assertion.repository == '${local.web_github_repository}' && assertion.repository_id == '${local.web_github_repository_id}' && assertion.ref == 'refs/heads/main'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "web_deployer_wif" {
  service_account_id = google_service_account.web_deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${local.web_github_repository}"
}

output "web_deployer_service_account_email" {
  description = "condor-web repo variable GCP_DEPLOYER_SA."
  value       = google_service_account.web_deployer.email
}

output "github_web_workload_identity_provider" {
  description = "condor-web repo variable GCP_WIF_PROVIDER."
  value       = google_iam_workload_identity_pool_provider.github_web.name
}
