# Firebase + Firebase Authentication (Identity Platform) for one Condor project.
#
# Creating google_identity_platform_config upgrades the project to "Firebase
# Authentication with Identity Platform". That upgrade cannot be undone. It is
# free up to 50,000 monthly active users for email/phone/social sign-in; SMS
# messages are billed per message sent (see infra/README.md "Firebase Auth").

terraform {
  required_providers {
    google-beta = {
      source  = "hashicorp/google-beta"
      version = ">= 6.0, < 8.0"
    }
  }
}

variable "project_id" {
  description = "GCP project to add Firebase to."
  type        = string
}

variable "authorized_domains" {
  description = "Extra domains allowed for OAuth redirects and email links. <project>.firebaseapp.com and <project>.web.app are always added."
  type        = list(string)
  default     = []
}

variable "enable_phone_auth" {
  description = "Enable phone (SMS) sign-in. Every SMS sent is billed (US: $0.01), so this is opt-in."
  type        = bool
  default     = false
}

variable "sms_allowed_regions" {
  description = "ISO country codes SMS may be sent to. Limits SMS-pumping fraud and cost."
  type        = list(string)
  default     = ["US"]
}

variable "test_phone_numbers" {
  description = "Fictional phone numbers mapped to fixed codes. They sign in without sending an SMS, so they cost nothing. Keep them out of git (tfvars)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "web_app_display_name" {
  description = "Display name of the Firebase web app whose config clients use."
  type        = string
  default     = "condor-web"
}

resource "google_firebase_project" "this" {
  provider = google-beta
  project  = var.project_id
}

resource "google_identity_platform_config" "this" {
  provider = google-beta
  project  = var.project_id

  authorized_domains = distinct(concat(
    ["${var.project_id}.firebaseapp.com", "${var.project_id}.web.app"],
    var.authorized_domains,
  ))

  sign_in {
    allow_duplicate_emails = false

    email {
      enabled = true
      # false = both email/password and passwordless email link are allowed.
      password_required = false
    }

    phone_number {
      enabled            = var.enable_phone_auth
      test_phone_numbers = var.test_phone_numbers
    }
  }

  sms_region_config {
    allowlist_only {
      allowed_regions = var.sms_allowed_regions
    }
  }

  depends_on = [google_firebase_project.this]
}

resource "google_firebase_web_app" "this" {
  provider     = google-beta
  project      = var.project_id
  display_name = var.web_app_display_name

  # Keep the app if this resource is ever removed; clients depend on its config.
  deletion_policy = "ABANDON"

  depends_on = [google_firebase_project.this]
}

data "google_firebase_web_app_config" "this" {
  provider   = google-beta
  project    = var.project_id
  web_app_id = google_firebase_web_app.this.app_id
}

output "web_app_id" {
  description = "Firebase web app ID."
  value       = google_firebase_web_app.this.app_id
}

output "web_app_config" {
  description = "Public Firebase client config for the web app (safe to ship in the frontend)."
  value = {
    apiKey            = data.google_firebase_web_app_config.this.api_key
    authDomain        = data.google_firebase_web_app_config.this.auth_domain
    projectId         = var.project_id
    storageBucket     = data.google_firebase_web_app_config.this.storage_bucket
    messagingSenderId = data.google_firebase_web_app_config.this.messaging_sender_id
    appId             = google_firebase_web_app.this.app_id
  }
}

output "authorized_domains" {
  value = google_identity_platform_config.this.authorized_domains
}
