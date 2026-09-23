# Existing production bucket, created by hand in the Cloudflare dashboard. Brought
# under Terraform management via `terraform import` — see README.md before running
# plan/apply. Do not apply until `terraform plan` shows no changes after import.
resource "cloudflare_r2_bucket" "trainer_videos" {
  account_id    = var.cloudflare_account_id
  name          = "agile-athletes-trainer-videos"
  storage_class = "Standard"

  # `location` is intentionally omitted — it's only honored at creation, and this
  # bucket already exists. If `terraform plan` proposes a change to it after import,
  # set it here to whatever the plan shows as the real value, not a guess.
}
