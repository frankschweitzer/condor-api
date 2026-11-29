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
```

| Root module | State location                                    | Creates                                                                                                |
| ----------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `bootstrap` | `gs://<state bucket>/bootstrap` (after migration) | Projects `condor-dev-<suffix>` and `condor-prod-<suffix>`, billing link, monthly budgets, state bucket |
| `envs/dev`  | `gs://<state bucket>/envs/dev`                    | APIs on the dev project                                                                                |
| `envs/prod` | `gs://<state bucket>/envs/prod`                   | APIs on the prod project                                                                               |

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

| Thing        | Value                      |
| ------------ | -------------------------- |
| Dev project  | `condor-dev-0fa3`          |
| Prod project | `condor-prod-0fa3`         |
| State bucket | `condor-prod-0fa3-tfstate` |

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

## Checks

```bash
terraform -chdir=infra fmt -check -recursive
terraform -chdir=infra/envs/dev init -backend=false && terraform -chdir=infra/envs/dev validate
```

## Safety

- Projects have `deletion_policy = "PREVENT"`, so `terraform destroy` will not delete them.
- `google_project_service` never disables APIs on destroy.
- `*.tfvars` and state files are gitignored; only `*.tfvars.example` is committed.
- Budget alerts email the billing account's admins and users at 50%, 90%, and 100% of the monthly amount (defaults: dev $50, prod $200). Budgets alert only; they do not cap spend.
