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
    cloud-sql-postgres/   # Cloud SQL Postgres instance, app db + user, password in Secret Manager
```

| Root module | State location                                    | Creates                                                                                                                                                                                                                                                                                                                                         |
| ----------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap` | `gs://<state bucket>/bootstrap` (after migration) | Projects `condor-dev-<suffix>` and `condor-prod-<suffix>`, billing link, monthly budgets, state bucket                                                                                                                                                                                                                                          |
| `envs/dev`  | `gs://<state bucket>/envs/dev`                    | APIs, Firebase + Firebase Auth, service accounts + IAM + GitHub WIF (`iam.tf`), Cloud SQL Postgres (`cloudsql.tf`), Artifact Registry (`artifact_registry.tf`), Cloud Run service + migration job (`cloudrun.tf`), Cloud Tasks queue + Cloud Scheduler job (`jobs.tf`), condor-web Hosting deployer + WIF (`web_hosting.tf`) on the dev project |
| `envs/prod` | `gs://<state bucket>/envs/prod`                   | APIs, Firebase + Firebase Auth on the prod project (not applied yet)                                                                                                                                                                                                                                                                            |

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
| Dev Cloud SQL           | `condor-dev-0fa3:us-central1:condor-dev-pg` (Postgres 17.11, db-f1-micro; applied, migrations run)   |
| Dev image repository    | `us-central1-docker.pkg.dev/condor-dev-0fa3/condor/condor-api` (applied)                             |
| Dev Cloud Run service   | `condor-api`, https://condor-api-hpgw2rr6aq-uc.a.run.app (applied 2026-12-06, public)                |
| Dev migration job       | `condor-api-migrate` (applied; first run 2026-12-06 succeeded)                                       |
| Dev Cloud Tasks queue   | `projects/condor-dev-0fa3/locations/us-central1/queues/booking-jobs` (applied 2026-12-06)            |
| Dev Scheduler job       | `condor-api-sweep`, `*/15 * * * *` UTC => `POST /internal/jobs/sweep` (applied 2026-12-06)           |
| Dev jobs invoker SA     | `condor-jobs-invoker@condor-dev-0fa3.iam.gserviceaccount.com` (applied 2026-12-06)                   |
| Dev web deployer SA     | `condor-web-deployer@condor-dev-0fa3.iam.gserviceaccount.com` (WEB-0, applied 2026-12-06)             |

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
| CI deployer       | `condor-deployer@condor-dev-0fa3.iam.gserviceaccount.com` | `roles/run.developer` (deploy revisions, no IAM changes) · `roles/artifactregistry.writer` on the `condor` repository only (push images; `artifact_registry.tf`) · `roles/iam.serviceAccountUser` on the runtime account only                                                                                                                                                                                                                                                                                                            |

Not granted: `roles/logging.logWriter` / `roles/cloudtrace.agent`. Cloud Run ships stdout logs without them and the app emits no traces. Add them if a client library starts writing logs or traces directly.

**Secrets.** To let Cloud Run read a secret, add it to `local.runtime_secret_ids` in `iam.tf` (the runtime account reads INFRA-2's `condor-database-url`). Firebase needs no secret: `firebase-admin` uses the runtime account's credentials, and the web config is public.

**GitHub Actions (WIF).** Pool `github`, provider `condor-api`. The provider accepts only tokens whose `repository` is `frankschweitzer/condor-api` **and** whose `repository_id` is `1458406037`; only workflows on `refs/heads/main` can impersonate the deployer. Use in a workflow (with `permissions: id-token: write`):

```yaml
- uses: google-github-actions/auth@v2
  with:
    workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }} # terraform output github_workload_identity_provider
    service_account: ${{ vars.GCP_DEPLOYER_SA }} # terraform output deployer_service_account_email
```

## Cloud SQL (Postgres)

`modules/cloud-sql-postgres`, called from `envs/dev/cloudsql.tf`, creates:

- `google_sql_database_instance` `condor-dev-pg`: PostgreSQL 17 (same major as `docker-compose.yml`), Enterprise edition, `db-f1-micro` (shared core, no SLA), zonal, 10 GB SSD with autoresize capped at 50 GB.
- Daily automated backups (7 kept, 08:00 UTC) and point-in-time recovery (7 days of logs).
- Deletion protection twice: Terraform `deletion_protection` (plan/apply refuse to destroy) and the API's `deletion_protection_enabled` (console/gcloud can't delete). Turn both off on purpose to delete.
- Database `condor` and built-in user `condor`. The password is a 32-character `random_password` (letters and digits, so it is URL-safe).
- Secret Manager secrets `condor-db-password` (the password) and `condor-database-url` (full `DATABASE_URL` for Cloud Run: `postgresql://condor:<pw>@localhost/condor?host=/cloudsql/<connection name>`; node-postgres takes the socket directory from `host`). The Cloud Run runtime account can read `condor-database-url` (`local.runtime_secret_ids` in `iam.tf`).

The password is also in Terraform state (like every `random_password`); the state bucket is private.

### Connectivity

Public IP with **no authorized networks** and `ssl_mode = ENCRYPTED_ONLY`, so nothing connects directly. Every connection goes through the Cloud SQL Auth Proxy / language connectors or Cloud Run's built-in Cloud SQL connection, which authenticate with IAM (`roles/cloudsql.client`) and fetch ephemeral certificates. No VPC, private services access, or serverless connector is needed, so there is no extra cost. Private IP can be added later if needed.

The `cloudsql.iam_authentication` flag is on so IAM database users can be added later; the app uses the built-in `condor` user.

For Cloud Run (INFRA-4): add the instance as the service's Cloud SQL connection (`terraform output -raw cloudsql_connection_name`), set env `DATABASE_URL` from secret `condor-database-url` and run as the runtime account `condor-api-run`, which already has `roles/cloudsql.client` and access to that secret (`iam.tf`).

### Connecting from a dev machine

Needs `roles/cloudsql.client` (Owner/Editor include it) and the [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy) (`gcloud components install cloud-sql-proxy`).

```bash
CONN="$(terraform -chdir=infra/envs/dev output -raw cloudsql_connection_name)"
cloud-sql-proxy --port 5433 "$CONN"            # leave running

# in another shell (password never echoed):
PGPASSWORD="$(gcloud secrets versions access latest --secret condor-db-password --project condor-dev-0fa3)" \
  psql "host=127.0.0.1 port=5433 user=condor dbname=condor sslmode=disable"

# run the app's migrations against dev:
DATABASE_URL="postgres://condor:$(gcloud secrets versions access latest --secret condor-db-password --project condor-dev-0fa3)@127.0.0.1:5433/condor" \
  npm run db:migrate
```

(`sslmode=disable` is correct here: the proxy encrypts the connection to Cloud SQL; the hop to 127.0.0.1 is local.)

### Extensions

`btree_gist` (bookings exclusion constraint) and `pgcrypto` are on Cloud SQL's supported-extensions list. Verified on dev at apply (2026-12-05): `npm run db:migrate` through the Auth Proxy applied all migrations, created `btree_gist` 1.7 and `pgcrypto` 1.3, and created the `bookings_no_caddie_overlap` exclusion constraint. Migration `migrations/0000_extensions.sql` runs `CREATE EXTENSION IF NOT EXISTS` for both. The `condor` user can do this: Cloud SQL built-in users have `cloudsqlsuperuser`, which may create supported extensions. Nothing is set in Terraform for it.

### Cost (us-central1 list prices)

| Item                                    | ~ per month |
| --------------------------------------- | ----------- |
| `db-f1-micro` (0.6 GB RAM, shared vCPU) | $7.70       |
| 10 GB SSD                               | $1.70       |
| Backups + PITR logs (small dev data)    | < $1        |
| Secret Manager (2 versions, free tier)  | $0          |
| **Total**                               | **~ $10**   |

About 20% of the dev budget ($50). The instance bills while it runs, used or not; to pause, `gcloud sql instances patch condor-dev-pg --activation-policy=NEVER --project condor-dev-0fa3` (storage is still billed). `db-g1-small` would be ~$26/month; HA (`REGIONAL`) roughly doubles instance and storage cost.

## Cloud Run (dev, `envs/dev/cloudrun.tf`, `envs/dev/artifact_registry.tf`)

- **Artifact Registry** repo `condor` (Docker, us-central1). Images: `us-central1-docker.pkg.dev/condor-dev-0fa3/condor/condor-api:<git sha>` (`terraform output -raw api_image_repository`). Cleanup keeps the 5 newest versions and deletes the rest after 30 days. The deployer can push to this repo only.
- **Service** `condor-api`: runs as `condor-api-run`, Cloud SQL connection mounted at `/cloudsql`, `DATABASE_URL` from secret `condor-database-url`, plus `NODE_ENV=production`, `FIREBASE_PROJECT_ID=<project>`, `PUSH_SENDER=fcm`, `LOG_LEVEL=info`. 1 vCPU / 512 MiB, 80 concurrent requests, **min 0 / max 2 instances** (max 2 also bounds Postgres connections: up to 10 per instance, db-f1-micro allows ~25). Request-based billing (CPU throttled outside requests). Deletion protection on.
- **Migration job** `condor-api-migrate`: same image, runs `node dist/db/migrate.js` (`NODE_ENV` + `DATABASE_URL` only), no retries, 10 min timeout.

### Who owns the image

Terraform owns the configuration; **deploys own the image**. Both resources `ignore_changes` their image, so a plan never rolls a deploy back. Terraform created them with Google's public placeholder `us-docker.pkg.dev/cloudrun/container/hello` because a service can't exist without an image. Change env, secrets, scaling or IAM in Terraform; change the image with a deploy: the Deploy workflow on every merge to main (INFRA-10, below), or by hand with the steps under Deploy.

### Deploy by hand

CI does this on every merge (see Continuous deployment); by hand only to redeploy or debug. Build for `linux/amd64` (Cloud Run's platform; needed on Apple silicon), push, migrate, then roll the service:

```bash
IMG="$(terraform -chdir=infra/envs/dev output -raw api_image_repository):$(git rev-parse --short=12 HEAD)"
gcloud auth configure-docker us-central1-docker.pkg.dev
docker build --platform linux/amd64 -t "$IMG" . && docker push "$IMG"

R="--project condor-dev-0fa3 --region us-central1"
gcloud run jobs update condor-api-migrate --image "$IMG" $R
gcloud run jobs execute condor-api-migrate --wait $R
gcloud run services update condor-api --image "$IMG" $R
```

Only `--image` is changed. Don't use `gcloud run deploy` flags that set env, secrets or scaling: Terraform would revert them on the next apply.

First deploy (2026-12-06): image `condor-api:49a13aa4e260`, migration execution `condor-api-migrate-bnj7m` succeeded, revision `condor-api-00002-cv9` serving 100%, and the re-plan showed no changes.

### Health check URL

Cloud Run's front end reserves URL paths ending in `z` on `*.run.app` URLs, so `GET /healthz` gets Google's own 404 and never reaches the container. Use **`/healthz/`** (Express matches it to the same route): `curl https://condor-api-hpgw2rr6aq-uc.a.run.app/healthz/` → `200 {"status":"ok",...}`. Cloud Run's own probes call the container directly, so they aren't affected. A custom domain behind a load balancer wouldn't have this limit.

### Public access (decision)

`api_allow_unauthenticated = true` (default) binds `allUsers` to `roles/run.invoker`: the web and mobile apps call the API directly, and the app verifies a Firebase ID token on every route except `/healthz` (`/internal/*` also needs the operator claim) and `/internal/jobs/*` (Google OIDC token from the jobs invoker, see Background jobs). Set it to `false` to require a Google IAM identity token on every request.

### CPU outside requests (BE-23 pushes)

`api_cpu_always_allocated = false` in dev. The notifier waits up to 2 s for a push inside the request, so most finish before the response. A slower push keeps running in the background, but with CPU throttled it may stall until the instance's next request. Setting the variable to `true` (gcloud's `--no-cpu-throttling`) switches to instance-based billing: every second an instance is up is billed, including ~15 idle minutes after the last request. Light dev traffic likely stays in the free tier; an instance that never goes idle would cost about $45/month (1 vCPU, 512 MiB). Recommended for prod, not dev.

### Cost (estimate, list prices from memory)

| Item                                                          | ~ per month |
| ------------------------------------------------------------- | ----------- |
| Cloud Run at min 0, request-based (dev traffic: free tier)    | $0          |
| Migration job runs (seconds each)                             | $0          |
| Artifact Registry storage (0.5 GB free, then $0.10/GB)        | $0–0.20     |
| Secret Manager accesses (one per instance start; 10,000 free) | $0          |
| **Total**                                                     | **< $1**    |

With Cloud SQL, dev is about $11 of the $50 budget.

## Continuous deployment (INFRA-10)

`.github/workflows/deploy.yml` deploys every commit that passes CI on `main`. It starts on `workflow_run` when the CI workflow (both jobs) completes successfully for a push to `main` in this repository; PR runs, forks and failed or cancelled CI never deploy. It deploys the commit CI tested (`workflow_run.head_sha`). The steps live in `.github/workflows/deploy-env.yml` (one environment) and match "Deploy by hand":

1. Authenticate with WIF as the deployer (`google-github-actions/auth`; no keys). Only the deploy job has `id-token: write`; CI stays `contents: read`.
2. `docker build --platform linux/amd64` and push `us-central1-docker.pkg.dev/<project>/condor/condor-api:<full commit sha>`.
3. `gcloud run jobs update condor-api-migrate --image …` then `gcloud run jobs execute … --wait`. A failed migration fails the run and the service is not touched.
4. `gcloud run services update condor-api --image …` (only the image).
5. Smoke check: `GET <status.url>/healthz/` must return 200 (retries for about a minute). Keep the trailing slash (see Health check URL).

Concurrency: one deploy per environment (`deploy-dev`, `deploy-prod`), never cancelled midway. A newer merge waiting for the slot replaces an older one that hasn't started, so the newest commit wins.

**Repo variables** (Settings → Secrets and variables → Actions → Variables; not secrets):

| Variable           | Value                                                                           |
| ------------------ | ------------------------------------------------------------------------------- |
| `GCP_WIF_PROVIDER` | `terraform -chdir=infra/envs/dev output -raw github_workload_identity_provider` |
| `GCP_DEPLOYER_SA`  | `terraform -chdir=infra/envs/dev output -raw deployer_service_account_email`    |

Deployer permissions (checked for INFRA-10, `iam.tf` / `artifact_registry.tf`): `roles/run.developer` includes `run.jobs.update`, `run.jobs.run`, `run.executions.get`, `run.services.update`, `run.operations.get`; `roles/iam.serviceAccountUser` on `condor-api-run` only (deploy as the runtime account); `roles/artifactregistry.writer` on repo `condor` only. The WIF binding accepts `refs/heads/main` only, which `workflow_run` runs on.

**Environments.** The dev job uses GitHub environment `dev` (created automatically on the first run, no protection) so deployments show in GitHub with the URL. The `prod` job uses environment `prod` and is **off until INFRA-8**: it runs only when the repo variable `PROD_DEPLOY_ENABLED` is `true`, so today it is skipped and never asks for approval. To switch it on with INFRA-8:

1. Create the prod project's Cloud Run, Artifact Registry repo `condor`, deployer and WIF (copy `envs/dev`).
2. Create environment `prod` with required reviewers (Settings → Environments → New environment → Required reviewers) and, optionally, restrict it to the `main` branch.
3. Set repo variables `GCP_PROD_PROJECT`, `GCP_PROD_WIF_PROVIDER`, `GCP_PROD_DEPLOYER_SA`, `GCP_PROD_SERVICE_URL`, then `PROD_DEPLOY_ENABLED=true`.

Prod then runs the same pipeline after dev succeeds, waiting for an approval. It rebuilds the image from the same commit into prod's own registry.

**Rollback.** Migrations only move forward. To roll the service back, run `gcloud run services update-traffic condor-api --to-revisions <previous>=100 --project condor-dev-0fa3 --region us-central1`, or revert the commit on `main`.

## condor-web on Firebase Hosting (WEB-0, `envs/dev/web_hosting.tf`)

[condor-web](https://github.com/frankschweitzer/condor-web) deploys to the project's default Hosting site, https://condor-dev-0fa3.web.app, from its own GitHub Actions on every merge to `main`. Its `firebase.json` rewrites `/api/**` to the Cloud Run service `condor-api`; Hosting forwards the path unchanged and the app strips the `/api` prefix (`src/middleware/api-prefix.ts`), so the browser calls the API same-origin with no CORS.

- **Deployer SA** `condor-web-deployer`: `roles/firebasehosting.admin`, `roles/run.viewer` (firebase-tools reads the rewrite's service) and `roles/serviceusage.serviceUsageConsumer`. No keys. Separate from `condor-deployer`, so neither repo gets the other's rights.
- **WIF provider** `condor-web` in the existing `github` pool. Its condition accepts only `frankschweitzer/condor-web` (name and numeric ID) on `refs/heads/main`, and the SA is bound to `attribute.repository/frankschweitzer/condor-web`. It does **not** map `attribute.ref`: `condor-deployer` is bound to the pool-wide `attribute.ref/refs/heads/main` set, and leaving that attribute unmapped keeps condor-web tokens out of it.
- `firebasehosting.googleapis.com` is declared (it was already on, enabled by Firebase).
- condor-web repo variables: `GCP_WIF_PROVIDER` = `terraform output -raw github_web_workload_identity_provider`, `GCP_DEPLOYER_SA` = `terraform output -raw web_deployer_service_account_email`, and `VITE_FIREBASE_API_KEY` = the `apiKey` of `firebase_web_config` (public).
- Health through Hosting: `curl https://condor-dev-0fa3.web.app/api/healthz`.

## Background jobs (dev, `envs/dev/jobs.tf`)

- **Invoker SA** `condor-jobs-invoker`: the identity in every OIDC token Cloud Tasks and Cloud Scheduler send. No roles, no keys. The runtime SA `condor-api-run` has `roles/iam.serviceAccountUser` on it (needed to create OIDC tasks) and `roles/cloudtasks.enqueuer` on the project (`iam.tf`).
- **Cloud Tasks queue** `booking-jobs` (us-central1). Queue-level `http_target`: every task is sent to `https://condor-api-<project number>.us-central1.run.app` (`uri_override_enforce_mode = ALWAYS`) with an OIDC token for the invoker, whatever host or auth the task itself carries. A task only picks the path and body. 5 dispatches/s, 10 concurrent; up to 10 attempts over 1 hour (10 s to 10 min backoff); every attempt is logged (`resource.type="cloud_tasks_queue"`).
- **Cloud Scheduler job** `condor-api-sweep`: `POST /internal/jobs/sweep` every 15 minutes (UTC), OIDC as the invoker, 60 s deadline, no retries.
- **Service env** (added to `local.api_env`): `JOBS_OIDC_AUDIENCE` (the service's `https://condor-api-<number>.us-central1.run.app` URL), `JOBS_INVOKER_EMAIL`, `JOBS_QUEUE` (full queue name). Outputs: `jobs_oidc_audience`, `jobs_invoker_service_account_email`, `jobs_queue_id`.

### How the app checks job calls

The service is public, so Cloud Run does not check these tokens; the app does (`src/middleware/job-auth.ts`, mounted at `/internal/jobs` before the Firebase-operator `/internal` routes). It verifies the signature against Google's keys, the issuer (`accounts.google.com`), expiry, `aud == JOBS_OIDC_AUDIENCE` and `email == JOBS_INVOKER_EMAIL` with `email_verified`. A missing or invalid token gets a 401, and a valid Google token for any other identity gets a 403. Without both env vars the job routes aren't served.

The audience is the deterministic `-<project number>` URL, built from parts so the service's own env can use it; a Terraform `check` warns if Cloud Run ever stops serving it.

### Enqueueing a task (BE-19 / BE-21)

From the app (runtime SA, `@google-cloud/tasks`):

```ts
await tasks.createTask({
  parent: env.JOBS_QUEUE,
  task: {
    httpRequest: {
      httpMethod: 'POST',
      url: `${env.JOBS_OIDC_AUDIENCE}/internal/jobs/<job>`, // host is overridden by the queue anyway
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify(payload)).toString('base64'),
      // oidcToken optional: the queue adds the invoker token.
    },
    scheduleTime: { seconds: Math.floor(runAt.getTime() / 1000) },
    // name: `${env.JOBS_QUEUE}/tasks/<deterministic id>` to dedupe (a name stays reserved for about an hour after its task finishes)
  },
});
```

Handlers go in `src/routes/jobs.ts`. Cloud Tasks retries any non-2xx, so they must be idempotent. Avoid paths ending in `z` (Cloud Run reserves them on `*.run.app`).

By hand:

```bash
gcloud tasks create-http-task --queue booking-jobs --location us-central1 --project condor-dev-0fa3 \
  --url "$(terraform -chdir=infra/envs/dev output -raw jobs_oidc_audience)/internal/jobs/sweep" --method POST
gcloud scheduler jobs run condor-api-sweep --location us-central1 --project condor-dev-0fa3
```

### Applied (2026-12-06)

4 added, 1 changed (service env), 0 destroyed. The image `condor-api:49568c46b80e` was deployed by hand (revision `condor-api-00005-5gg`). Acceptance: task `infra7-acceptance-1796521228`, enqueued with no auth of its own, reached `POST /internal/jobs/sweep` as `condor-jobs-invoker` and got a 204. A call with no token got 401, a garbage token 401 (`malformed`), and a user's Google identity token 401 (`wrong audience`). The re-plan showed no changes.

### Cost

Cloud Tasks: first 1M operations a month free. Cloud Scheduler: 3 jobs free per billing account, then $0.10 per job per month. About 2,900 sweep requests a month are inside Cloud Run's free tier. **About $0–0.10 a month.**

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
