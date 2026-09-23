output "trainer_videos_bucket_name" {
  description = "R2 bucket name — matches R2_BUCKET in the API's .env"
  value       = cloudflare_r2_bucket.trainer_videos.name
}

output "trainer_videos_bucket_id" {
  value = cloudflare_r2_bucket.trainer_videos.id
}
