terraform {
  required_version = ">= 1.6"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 6.0, < 8.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6, < 4.0"
    }
  }

  # Bucket is passed at init: -backend-config="bucket=$TF_STATE_BUCKET"
  backend "gcs" {
    prefix = "envs/dev"
  }
}

variable "state_bucket" {
  description = "Terraform state bucket (bootstrap output state_bucket). Set via TF_VAR_state_bucket."
  type        = string
}

variable "enable_phone_auth" {
  description = "Enable phone (SMS) sign-in. Each SMS sent is billed; see infra/README.md."
  type        = bool
  default     = false
}

variable "test_phone_numbers" {
  description = "Fictional phone numbers => fixed codes for SMS-free testing. Set in terraform.tfvars (gitignored)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "region" {
  description = "Default region for regional resources."
  type        = string
  default     = "us-central1"
}

locals {
  env = "dev"
}

# Project IDs come from the bootstrap so they are never copied by hand.
data "terraform_remote_state" "bootstrap" {
  backend = "gcs"
  config = {
    bucket = var.state_bucket
    prefix = "bootstrap"
  }
}

locals {
  project_id = data.terraform_remote_state.bootstrap.outputs.project_ids[local.env]
}

provider "google" {
  project = local.project_id
  region  = var.region
}

# Firebase / Identity Platform APIs reject user (ADC) credentials unless a
# quota project is set, so bill API quota to the project itself.
provider "google-beta" {
  project               = local.project_id
  region                = var.region
  billing_project       = local.project_id
  user_project_override = true
}

module "apis" {
  source     = "../../modules/project-apis"
  project_id = local.project_id
  extra_apis = ["identitytoolkit.googleapis.com"] # Firebase Auth / Identity Platform
}

module "firebase_auth" {
  source     = "../../modules/firebase-auth"
  project_id = local.project_id

  authorized_domains = ["localhost", "app.condorcaddies.com"]
  enable_phone_auth  = var.enable_phone_auth
  test_phone_numbers = var.test_phone_numbers

  depends_on = [module.apis]
}

output "project_id" {
  value = local.project_id
}

output "enabled_apis" {
  value = module.apis.enabled_apis
}

output "firebase_web_app_id" {
  value = module.firebase_auth.web_app_id
}

output "firebase_web_config" {
  description = "Client config for firebase.initializeApp(). Public, not a secret."
  value       = module.firebase_auth.web_app_config
}
