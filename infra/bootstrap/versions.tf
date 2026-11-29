terraform {
  required_version = ">= 1.6"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "google" {
  # Budgets are billing-account resources. With user credentials (ADC) the
  # Billing Budgets API needs a quota project; see README "Bootstrap".
  billing_project       = var.quota_project
  user_project_override = var.quota_project != null
}
