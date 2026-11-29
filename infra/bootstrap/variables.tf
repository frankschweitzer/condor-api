variable "billing_account" {
  description = "Billing account ID to link both projects to (format XXXXXX-XXXXXX-XXXXXX)."
  type        = string

  validation {
    condition     = can(regex("^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$", var.billing_account))
    error_message = "billing_account must look like 0X0X0X-0X0X0X-0X0X0X."
  }
}

variable "org_id" {
  description = "Numeric GCP organization ID to create the projects under. Leave null (and folder_id null) for projects with no parent."
  type        = string
  default     = null
}

variable "folder_id" {
  description = "Folder ID (numeric, without the folders/ prefix) to create the projects under. Takes precedence over org_id."
  type        = string
  default     = null
}

variable "project_id_suffix" {
  description = "Suffix for globally unique project IDs (condor-dev-<suffix>). Leave null to generate a random 4-hex suffix."
  type        = string
  default     = null
}

variable "budgets" {
  description = "Monthly budget per environment, in whole units of budget_currency."
  type        = map(number)
  default = {
    dev  = 50
    prod = 200
  }

  validation {
    condition     = alltrue([for k in ["dev", "prod"] : contains(keys(var.budgets), k)])
    error_message = "budgets must have dev and prod entries."
  }
}

variable "budget_currency" {
  description = "Currency of the billing account (budgets must use the account's currency)."
  type        = string
  default     = "USD"
}

variable "budget_alert_thresholds" {
  description = "Fractions of the budget that trigger an alert email to billing account admins and users."
  type        = list(number)
  default     = [0.5, 0.9, 1.0]
}

variable "state_bucket_location" {
  description = "Location of the Terraform state bucket. A single US region (us-central1, us-east1, us-west1) stays inside the Cloud Storage free tier; multi-region \"US\" does not."
  type        = string
  default     = "us-central1"
}

variable "quota_project" {
  description = "Existing project billed for API quota when running with user credentials (needed for the Billing Budgets API). After the first apply this can be the prod project."
  type        = string
  default     = null
}
