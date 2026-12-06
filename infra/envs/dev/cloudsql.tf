# INFRA-2: Cloud SQL for PostgreSQL (dev). Kept out of main.tf so other
# tickets editing main.tf don't conflict. See infra/README.md (Cloud SQL).

module "cloud_sql" {
  source     = "../../modules/cloud-sql-postgres"
  project_id = local.project_id
  region     = var.region

  instance_name = "condor-${local.env}-pg"
  tier          = "db-f1-micro"
  labels        = { env = local.env, app = "condor" }

  depends_on = [module.apis] # sqladmin + secretmanager
}

output "cloudsql_instance_name" {
  value = module.cloud_sql.instance_name
}

output "cloudsql_connection_name" {
  description = "For the Cloud SQL Auth Proxy and Cloud Run's Cloud SQL connection (INFRA-4)."
  value       = module.cloud_sql.connection_name
}

output "cloudsql_database_name" {
  value = module.cloud_sql.database_name
}

output "cloudsql_user_name" {
  value = module.cloud_sql.user_name
}

output "db_password_secret_id" {
  value = module.cloud_sql.db_password_secret_id
}

output "database_url_secret_id" {
  description = "DATABASE_URL for Cloud Run (unix socket). Mount as an env var secret in INFRA-4."
  value       = module.cloud_sql.database_url_secret_id
}
