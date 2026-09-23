variable "cloudflare_api_token" {
  description = "Cloudflare API token scoped to Account > Workers R2 Storage > Edit. Set via terraform.tfvars (gitignored) or the TF_VAR_cloudflare_api_token env var — never commit a real value."
  type        = string
  sensitive   = true
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID that owns the R2 bucket (matches R2_ACCOUNT_ID in the API's .env)."
  type        = string
}
