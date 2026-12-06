# INFRA-4: Docker repository for condor-api images (dev).
#
# Images: <region>-docker.pkg.dev/<project>/condor/condor-api:<git sha>
# (output api_image_repository). See infra/README.md (Cloud Run).

resource "google_artifact_registry_repository" "condor" {
  project       = local.project_id
  location      = var.region
  repository_id = "condor"
  format        = "DOCKER"
  description   = "condor-api container images (${local.env})."
  labels        = { env = local.env, app = "condor" }

  # Keep storage near the 0.5 GB free tier: keep the 5 newest versions of each
  # image, delete anything older than 30 days that isn't among them.
  cleanup_policy_dry_run = false

  cleanup_policies {
    id     = "keep-newest-5"
    action = "KEEP"
    most_recent_versions {
      keep_count = 5
    }
  }

  cleanup_policies {
    id     = "delete-older-than-30d"
    action = "DELETE"
    condition {
      tag_state  = "ANY"
      older_than = "2592000s" # 30 days
    }
  }

  depends_on = [module.apis] # artifactregistry.googleapis.com
}

# The CI deployer pushes images to this repository only. This replaces the
# project-wide roles/artifactregistry.writer INFRA-3 granted (iam.tf).
resource "google_artifact_registry_repository_iam_member" "deployer_writer" {
  project    = local.project_id
  location   = google_artifact_registry_repository.condor.location
  repository = google_artifact_registry_repository.condor.name
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.deployer.member
}

output "api_image_repository" {
  description = "Image path without tag: docker push <this>:<tag>."
  value       = "${var.region}-docker.pkg.dev/${local.project_id}/${google_artifact_registry_repository.condor.repository_id}/condor-api"
}
