# Infrastructure as Code — Agile Athletes Platform

Terraform-managed infrastructure for Agile Athletes. Phase 5 of `docs/devops-portfolio-roadmap.md` —
starting with **one resource**, on purpose. Not everything in the stack lives here yet; see
"What's not managed here" below.

## What this manages

- `agile-athletes-trainer-videos` — the Cloudflare R2 bucket trainer video uploads live in.
  It already exists (created by hand in the Cloudflare dashboard) and holds real production
  files, so it was brought under management via `terraform import`, not created fresh.

## What's not managed here (yet)

- **MongoDB Atlas** and **Render** — stay dashboard/platform-managed for now. Per the roadmap,
  terraforming these isn't worth it at this stage; this is a deliberate choice, not an oversight.
- **The R2 API token** the app itself uses (`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` in `.env`)
  — that's a separate, S3-compatible *data-plane* credential for reading/writing objects, distinct
  from the Cloudflare *API token* Terraform uses below to manage the bucket itself. Bringing the
  app's token under Terraform is a reasonable next step, but it means the token's secret value
  would live in Terraform state — that needs a remote, encrypted state backend first, not local
  state. Not done in this first pass.

## One-time setup

1. **Create a Cloudflare API token** (this is different from the R2 access keys the app uses):
   Cloudflare dashboard → profile icon → **API Tokens** → **Create Token** → **Custom token** →
   permission **Account / Workers R2 Storage / Edit**, scoped to this account only. Copy the
   token value once — Cloudflare won't show it again.

2. **Copy the tfvars template and fill in real values:**
   ```
   cp terraform.tfvars.example terraform.tfvars
   ```
   Edit `terraform.tfvars` with the API token from step 1 and the account ID (matches
   `R2_ACCOUNT_ID` in the API's `.env`). This file is gitignored — never commit it.

3. **Initialize:**
   ```
   terraform init
   ```

## Bringing the existing bucket under management

The bucket already exists in production. Do **not** skip straight to `apply` — that would try to
*create* a new bucket and fail (or worse, if the name ever changed, create a duplicate). Import
the real one first:

```
terraform import cloudflare_r2_bucket.trainer_videos '<account_id>/agile-athletes-trainer-videos/default'
```

(`default` is the jurisdiction — if that fails, the bucket may be scoped to `eu` or `us`; check
under the bucket's Settings in the Cloudflare dashboard.)

Then:

```
terraform plan
```

This **must** show `No changes.` before you ever run `apply`. If it proposes changing anything
(most likely `location`), that means the config doesn't match reality yet — copy whatever value
`plan` shows as the real one into `r2.tf`, then run `plan` again until it's clean. Only once
`plan` is clean is it safe to run `apply` for any *future* change.

## Everyday workflow

```
terraform plan     # always run this first, read it
terraform apply     # only after reviewing the plan output
```

Never run `apply` without reading the preceding `plan` output — it tells you exactly what's about
to change on a bucket with real user-uploaded video files in it.
