# Bootstrap state lives in the bucket this module creates. Pass the bucket at
# init: terraform init -backend-config="bucket=condor-prod-0fa3-tfstate"
# Building from scratch? See README "From scratch".
terraform {
  backend "gcs" {
    prefix = "bootstrap"
  }
}
