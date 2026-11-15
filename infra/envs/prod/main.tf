terraform {
  required_version = ">= 1.6"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
  }

  # Bucket is passed at init: -backend-config="bucket=$TF_STATE_BUCKET"
  backend "gcs" {
    prefix = "envs/prod"
  }
}

variable "state_bucket" {
  description = "Terraform state bucket (bootstrap output state_bucket). Set via TF_VAR_state_bucket."
  type        = string
}

variable "region" {
  description = "Default region for regional resources."
  type        = string
  default     = "us-central1"
}

locals {
  env = "prod"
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

module "apis" {
  source     = "../../modules/project-apis"
  project_id = local.project_id
}

output "project_id" {
  value = local.project_id
}

output "enabled_apis" {
  value = module.apis.enabled_apis
}
