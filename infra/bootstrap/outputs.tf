output "project_ids" {
  description = "Project ID per environment. envs/* read this through terraform_remote_state."
  value       = { for k, p in google_project.env : k => p.project_id }
}

output "project_numbers" {
  description = "Project number per environment."
  value       = { for k, p in google_project.env : k => p.number }
}

output "state_bucket" {
  description = "GCS bucket holding Terraform state for all root modules."
  value       = google_storage_bucket.tfstate.name
}
