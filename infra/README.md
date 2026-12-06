# infra

Terraform for Condor's GCP foundation: the `condor-dev` and `condor-prod` projects, billing, budgets, required APIs, and remote state in GCS.

## Layout

```
infra/
  bootstrap/              # projects, billing link, budgets, state bucket (run once, rarely changed)
  envs/
    dev/                  # per-environment resources for condor-dev
    prod/                 # per-environment resources for condor-prod
  modules/
    project-apis/         # enables the APIs every Condor environment needs
    firebase-auth/        # Firebase, Firebase Auth (Identity Platform) config, web app
```

| Root module | State location                                    | Creates                                                                                                |
| ----------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `bootstrap` | `gs://<state bucket>/bootstrap` (after migration) | Projects `condor-dev-<suffix>` and `condor-prod-<suffix>`, billing link, monthly budgets, state bucket |
| `envs/dev`  | `gs://<state bucket>/envs/dev`                    | APIs, Firebase + Firebase Auth, service accounts + IAM + GitHub WIF (`iam.tf`) on the dev project      |
| `envs/prod` | `gs://<state bucket>/envs/prod`                   | APIs, Firebase + Firebase Auth on the prod project (not applied yet)                                   |

The state bucket lives in the prod project in `us-central1` (inside the Cloud Storage free tier) and has versioning on, uniform bucket-level access, public access prevention, and keeps the last 20 old versions of each state file.

APIs enabled per environment: Cloud Run, Cloud SQL Admin, Secret Manager, Artifact Registry, Cloud Tasks, Cloud Scheduler, IAM, IAM Credentials, STS, Firebase, Cloud Resource Manager, Service Usage.

## Prerequisites

- Terraform >= 1.6 (`brew install hashicorp/tap/terraform`)
- gcloud CLI (`brew install --cask google-cloud-sdk`)
- An account with **Billing Account User** on the billing account and permission to create projects (**Project Creator** on the org/folder if you use one)

```bash
gcloud auth login
gcloud auth application-default login
```

## Current environment

The bootstrap has been applied. Its state is in the bucket, like every other root module's.

| Thing                   | Value                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------- |
| Dev project             | `condor-dev-0fa3`                                                                                    |
| Prod project            | `condor-prod-0fa3`                                                                                   |
| State bucket            | `condor-prod-0fa3-tfstate`                                                                           |
| Dev Firebase web app    | `1:329398967978:web:bfd475a1afc98ff81d3ad3` (`condor-web`, applied)                                  |
| Prod Firebase           | configured, not applied                                                                              |
| Dev runtime SA          | `condor-api-run@condor-dev-0fa3.iam.gserviceaccount.com` (applied)                                   |
| Dev deployer SA         | `condor-deployer@condor-dev-0fa3.iam.gserviceaccount.com` (applied)                                  |
| Dev GitHub WIF provider | `projects/329398967978/locations/global/workloadIdentityPools/github/providers/condor-api` (applied) |

## Bootstrap

### Changing it (normal case)

```bash
cd infra/bootstrap
cp terraform.tfvars.example terraform.tfvars   # fill in billing_account and quota_project
terraform init -backend-config="bucket=condor-prod-0fa3-tfstate"
terraform plan
terraform apply
```

### Quota project

With user credentials, Google bills API calls to a "quota project", which must already exist. `quota_project` (an existing project, `condor-514822` today) is used for every bootstrap call, so it needs these APIs enabled (all free):

```bash
gcloud services enable cloudresourcemanager.googleapis.com cloudbilling.googleapis.com \
  billingbudgets.googleapis.com serviceusage.googleapis.com storage.googleapis.com \
  --project <quota_project>
```

### From scratch (only if the bucket does not exist)

The bootstrap creates the bucket that holds its own state, so the first apply uses local state and then migrates:

```bash
cd infra/bootstrap
mv backend.tf backend.tf.off                   # first apply runs with local state
terraform init && terraform apply
export TF_STATE_BUCKET="$(terraform output -raw state_bucket)"
mv backend.tf.off backend.tf
terraform init -migrate-state -backend-config="bucket=$TF_STATE_BUCKET"
terraform plan                                 # expect "No changes", then remove the local terraform.tfstate*
```

## Day to day (dev or prod)

```bash
export TF_STATE_BUCKET=condor-prod-0fa3-tfstate
export TF_VAR_state_bucket="$TF_STATE_BUCKET"

cd infra/envs/dev                     # or infra/envs/prod
terraform init -backend-config="bucket=$TF_STATE_BUCKET"
terraform plan
terraform apply
```

Each env reads its project ID from the bootstrap state (`terraform_remote_state`), so IDs are never copied by hand.

## Firebase Auth

`modules/firebase-auth` (used by `envs/dev` and `envs/prod`) creates:

- `google_firebase_project`: adds Firebase to the GCP project.
- `google_identity_platform_config`: Firebase Auth settings. Email sign-in on (password **and** passwordless email link). Phone sign-in off unless `enable_phone_auth = true`. SMS only to the regions in `sms_allowed_regions` (default `US`). Authorized domains: `<project>.firebaseapp.com`, `<project>.web.app`, plus `localhost` and `app.condorcaddies.com` in dev, `app.condorcaddies.com` in prod.
- `google_firebase_web_app` `condor-web`: the client config (`apiKey`, `authDomain`, `appId`, ...) the frontend passes to `initializeApp()`.
- The `identitytoolkit.googleapis.com` API.

The env roots use a `google-beta` provider with `user_project_override = true` and the env's own project as `billing_project`: Firebase and Identity Toolkit APIs reject user (ADC) credentials without a quota project.

### Cost

- Creating `google_identity_platform_config` upgrades the project to **Firebase Authentication with Identity Platform**. This cannot be undone. Email, phone, and Google/Apple sign-in are free up to 50,000 monthly active users, then $0.0055/MAU. Inactive users cost nothing.
- **Phone (SMS)** is billed per SMS sent (US $0.01; other countries more, see the [pricing page](https://cloud.google.com/identity-platform/pricing)). Nothing is charged while no SMS is sent, but a public phone sign-in page can be abused to send SMS (SMS pumping). That is why phone auth is opt-in and SMS is limited to `US`. Test phone numbers never send an SMS and are free.
- The Firebase web app and its browser API key are free.

### Getting the client config

```bash
terraform -chdir=infra/envs/dev output -json firebase_web_config
```

This is public configuration, not a secret. Web API keys only identify the project; access is controlled by Firebase Auth and authorized domains.

### Getting an ID token in dev

With email sign-in on, create a user and get its ID token through the Identity Toolkit REST API (the same calls the client SDK makes):

```bash
API_KEY="$(terraform -chdir=infra/envs/dev output -json firebase_web_config | jq -r .apiKey)"
curl -s -X POST "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=$API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"email":"you+test@example.com","password":"<a password>","returnSecureToken":true}' | jq -r .idToken
```

Sign in again with `accounts:signInWithPassword` and the same body. Delete test users in the Firebase console (Authentication > Users). For local work use the emulator instead (see the root README).

### Phone test numbers

Put fictional numbers in the env's gitignored `terraform.tfvars`, e.g. `test_phone_numbers = { "+16505550101" = "123456" }`. They sign in with the fixed code and never send an SMS.

### Manual console steps

Terraform cannot do these without OAuth client secrets or an Apple developer account:

1. **Google sign-in**: Firebase console > Authentication > Sign-in method > Add provider > Google > Enable, pick a support email, Save. Firebase creates the OAuth client itself. (Terraform's `google_identity_platform_default_supported_idp_config` needs an existing client ID and secret, and OAuth brands can't be created by API for projects without an organization.) Then set up the OAuth consent screen (APIs & Services > OAuth consent screen): app name Condor, authorized domain `condorcaddies.com`.
2. **Apple sign-in**: needs an Apple Developer Program account. Create a Services ID with Sign in with Apple, return URL `https://<project>.firebaseapp.com/__/auth/handler`, and a Sign in with Apple key. Then Firebase console > Sign-in method > Apple > Enable, and enter Services ID, Team ID, Key ID, and private key.
3. **Phone sign-in**: set `enable_phone_auth = true` in the env's `terraform.tfvars` and apply (billed per SMS, see Cost). For production, also turn on App Check / reCAPTCHA Enterprise for phone auth to limit abuse.

If Google or Apple are later moved into Terraform, store their client secrets in Secret Manager, not in tfvars.

## Service accounts and Secret Manager (dev, `envs/dev/iam.tf`)

No service-account keys exist anywhere: Cloud Run runs as the runtime account, and GitHub Actions impersonates the deployer through Workload Identity Federation.

| Account           | Email                                                     | Roles (and why)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud Run runtime | `condor-api-run@condor-dev-0fa3.iam.gserviceaccount.com`  | `roles/cloudsql.client` (connect to Cloud SQL) · `roles/cloudtasks.enqueuer` (background jobs) · custom `condorFcmSender` = `cloudmessaging.messages.create` only (push, BE-23; narrower than `roles/firebasecloudmessaging.admin`) · custom `condorFirebaseAuthUserManager` = `firebaseauth.users.{create,get,update,delete,sendEmail}` (`/internal/clubs` club onboarding, BE-9; narrower than `roles/firebaseauth.admin`) · `roles/secretmanager.secretAccessor` **per secret**, only on secrets listed in `local.runtime_secret_ids` |
| CI deployer       | `condor-deployer@condor-dev-0fa3.iam.gserviceaccount.com` | `roles/run.developer` (deploy revisions, no IAM changes) · `roles/artifactregistry.writer` (push images; INFRA-4 may narrow to its repo) · `roles/iam.serviceAccountUser` on the runtime account only                                                                                                                                                                                                                                                                                                                                    |

Not granted: `roles/logging.logWriter` / `roles/cloudtrace.agent`. Cloud Run ships stdout logs without them and the app emits no traces. Add them if a client library starts writing logs or traces directly.

**Secrets.** To let Cloud Run read a secret, add it to `local.runtime_secret_ids` in `iam.tf` (e.g. `db_password = google_secret_manager_secret.db_password.secret_id` from INFRA-2). Firebase needs no secret: `firebase-admin` uses the runtime account's credentials, and the web config is public.

**GitHub Actions (WIF).** Pool `github`, provider `condor-api`. The provider accepts only tokens whose `repository` is `frankschweitzer/condor-api` **and** whose `repository_id` is `1458406037`; only workflows on `refs/heads/main` can impersonate the deployer. Use in a workflow (with `permissions: id-token: write`):

```yaml
- uses: google-github-actions/auth@v2
  with:
    workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }} # terraform output github_workload_identity_provider
    service_account: ${{ vars.GCP_DEPLOYER_SA }} # terraform output deployer_service_account_email
```

## Checks

```bash
terraform -chdir=infra fmt -check -recursive
terraform -chdir=infra/envs/dev init -backend=false && terraform -chdir=infra/envs/dev validate
```

CI runs the same checks for `bootstrap`, `envs/dev` and `envs/prod` (see the CI section of the root README).

### Provider lock files

CI runs on Linux and runs `terraform init` with `-lockfile=readonly`. That fails if a `.terraform.lock.hcl` lacks the provider's linux_amd64 checksum. `terraform init` on a Mac records only the Mac checksum. So after you add or upgrade a provider (or create a new root), record every platform in each root you changed, then commit the lock file:

```bash
terraform -chdir=infra/envs/dev providers lock \
  -platform=linux_amd64 -platform=darwin_arm64 -platform=darwin_amd64
```

The root needs a prior `terraform init` (`-backend=false` is fine) so its modules are installed.

## Safety

- Projects have `deletion_policy = "PREVENT"`, so `terraform destroy` will not delete them.
- `google_project_service` never disables APIs on destroy.
- `*.tfvars` and state files are gitignored; only `*.tfvars.example` is committed.
- Budget alerts email the billing account's admins and users at 50%, 90%, and 100% of the monthly amount (defaults: dev $50, prod $200). Budgets alert only; they do not cap spend.
