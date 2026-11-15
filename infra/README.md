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

## Bootstrap (once)

The bootstrap creates the bucket that will hold its own state, so its first apply uses local state and then migrates.

```bash
cd infra/bootstrap
cp terraform.tfvars.example terraform.tfvars   # fill in billing_account (and org/folder if any)
terraform init
terraform plan
terraform apply
```

Budgets use the Billing Budgets API, which needs a quota project when you run with user credentials. If the budget step fails with a quota-project error, set `quota_project` in `terraform.tfvars` to the new prod project ID (`terraform output project_ids`) and apply again.

Then move bootstrap state into the bucket:

```bash
export TF_STATE_BUCKET="$(terraform output -raw state_bucket)"
cp backend.tf.example backend.tf
terraform init -migrate-state -backend-config="bucket=$TF_STATE_BUCKET"
rm terraform.tfstate terraform.tfstate.backup   # now stored in GCS
```

Commit `backend.tf` afterwards (the `.terraform.lock.hcl` files are already committed).

## Day to day (dev or prod)

```bash
export TF_STATE_BUCKET=condor-prod-<suffix>-tfstate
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
