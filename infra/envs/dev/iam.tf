# INFRA-3: service accounts, their roles, Secret Manager access and GitHub
# Actions Workload Identity Federation for the dev project.
#
# No service-account keys are created here or anywhere else: Cloud Run uses
# the runtime account as its identity and CI impersonates the deployer through
# Workload Identity Federation.

locals {
  github_repository = "frankschweitzer/condor-api"
  # Numeric ID of the repo (gh api repos/frankschweitzer/condor-api --jq .id).
  # Pinned as well as the name so a deleted-and-recreated repo with the same
  # name can't get tokens.
  github_repository_id = "1458406037"

  # Secret Manager secrets the runtime account may read: key => secret_id.
  # Access is granted per secret, never project-wide. Add a secret here when
  # Cloud Run needs it.
  runtime_secret_ids = {
    # DATABASE_URL (INFRA-2, cloudsql.tf). The bare password secret is for
    # people via the Auth Proxy; Cloud Run doesn't need it.
    database_url = module.cloud_sql.database_url_secret_id
  }
}

# BE-23 sends push through FCM (firebase-admin messaging). Kept here rather
# than in the shared API list in main.tf.
resource "google_project_service" "fcm" {
  project = local.project_id
  service = "fcm.googleapis.com"

  disable_on_destroy         = false
  disable_dependent_services = false
}

# --- Cloud Run runtime -------------------------------------------------------

resource "google_service_account" "api_runtime" {
  project      = local.project_id
  account_id   = "condor-api-run"
  display_name = "Condor API (Cloud Run runtime)"
  description  = "Identity of the condor-api Cloud Run service. No keys."
}

# Only the permission firebase-admin's messaging.send* calls need, instead of
# roles/firebasecloudmessaging.admin.
resource "google_project_iam_custom_role" "fcm_sender" {
  project     = local.project_id
  role_id     = "condorFcmSender"
  title       = "Condor FCM sender"
  description = "Send FCM messages (HTTP v1 messages:send). Nothing else."
  permissions = ["cloudmessaging.messages.create"]
}

# The /internal/clubs endpoint (BE-9) creates the club's Firebase user, sets
# custom claims and makes a password-setup link. These are the permissions
# those firebase-admin calls use, instead of roles/firebaseauth.admin.
resource "google_project_iam_custom_role" "firebase_auth_user_manager" {
  project     = local.project_id
  role_id     = "condorFirebaseAuthUserManager"
  title       = "Condor Firebase Auth user manager"
  description = "Create, read, update and delete Firebase Auth users (club onboarding)."
  permissions = [
    "firebaseauth.users.create",
    "firebaseauth.users.delete",
    "firebaseauth.users.get",
    "firebaseauth.users.sendEmail",
    "firebaseauth.users.update",
  ]
}

locals {
  api_runtime_project_roles = {
    # Connect to Cloud SQL through the Cloud Run connector / Auth Proxy.
    cloudsql_client = "roles/cloudsql.client"
    # Enqueue background jobs (request timeouts, reminders).
    cloudtasks_enqueuer = "roles/cloudtasks.enqueuer"
    # Push notifications (BE-23).
    fcm_sender = google_project_iam_custom_role.fcm_sender.id
    # Club onboarding (BE-9 /internal/clubs).
    firebase_auth_users = google_project_iam_custom_role.firebase_auth_user_manager.id
  }
}

resource "google_project_iam_member" "api_runtime" {
  for_each = local.api_runtime_project_roles

  project = local.project_id
  role    = each.value
  member  = google_service_account.api_runtime.member
}

resource "google_secret_manager_secret_iam_member" "api_runtime" {
  for_each = local.runtime_secret_ids

  project   = local.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.api_runtime.member
}

# --- CI deployer -------------------------------------------------------------

resource "google_service_account" "deployer" {
  project      = local.project_id
  account_id   = "condor-deployer"
  display_name = "Condor CI deployer"
  description  = "Impersonated by GitHub Actions (main branch of frankschweitzer/condor-api) via WIF. No keys."
}

locals {
  deployer_project_roles = {
    # Deploy new Cloud Run revisions; cannot change the service's IAM policy.
    run_developer = "roles/run.developer"
    # Push images. INFRA-4 can narrow this to its repository.
    artifactregistry_writer = "roles/artifactregistry.writer"
  }
}

resource "google_project_iam_member" "deployer" {
  for_each = local.deployer_project_roles

  project = local.project_id
  role    = each.value
  member  = google_service_account.deployer.member
}

# Deploying a revision that runs as the runtime account needs actAs on that
# account only, not on every service account in the project.
resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  service_account_id = google_service_account.api_runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.deployer.member
}

# --- GitHub Actions Workload Identity Federation -----------------------------

resource "google_iam_workload_identity_pool" "github" {
  project                   = local.project_id
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"
  description               = "OIDC tokens from GitHub Actions in ${local.github_repository}."
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = local.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "condor-api"
  display_name                       = "condor-api repo"

  attribute_mapping = {
    "google.subject"          = "assertion.sub"
    "attribute.repository"    = "assertion.repository"
    "attribute.repository_id" = "assertion.repository_id"
    "attribute.ref"           = "assertion.ref"
  }

  # Tokens from any other repository are rejected outright.
  attribute_condition = "assertion.repository == '${local.github_repository}' && assertion.repository_id == '${local.github_repository_id}'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

# Only workflows running on main (deploy on merge) can impersonate the deployer.
resource "google_service_account_iam_member" "deployer_wif" {
  service_account_id = google_service_account.deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.ref/refs/heads/main"
}

# --- Outputs -----------------------------------------------------------------

output "api_runtime_service_account_email" {
  description = "Cloud Run service identity (--service-account) for condor-api."
  value       = google_service_account.api_runtime.email
}

output "deployer_service_account_email" {
  description = "Service account GitHub Actions impersonates (google-github-actions/auth service_account)."
  value       = google_service_account.deployer.email
}

output "github_workload_identity_provider" {
  description = "google-github-actions/auth workload_identity_provider."
  value       = google_iam_workload_identity_pool_provider.github.name
}
