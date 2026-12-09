# Deploys gk-oura-mcp to Google Cloud Functions gen2 (Node.js 22).
#
# Prerequisites:
#   1. `gcloud auth login` and a billing-enabled project.
#   2. A Cloud Storage bucket:  gcloud storage buckets create gs://<bucket> --location=<region>
#   3. The runtime service account needs objectAdmin on the bucket (grant after first
#      deploy, when gcloud prints the service account, or pre-create the function).
#   4. An Oura API app (https://developer.ouraring.com) - add the redirect URI printed
#      by this script.
#
# Usage:
#   .\deploy\gcp\deploy.ps1 -GcsBucket my-bucket -ClientId <id> -ClientSecret <secret> -McpSecret <long-random>
param(
  [string]$Project,
  [string]$Region = "europe-west1",
  [string]$FunctionName = "gk-oura-mcp",
  [Parameter(Mandatory = $true)][string]$GcsBucket,
  [string]$GcsObject = "oura-mcp-state.json",
  [Parameter(Mandatory = $true)][string]$ClientId,
  [Parameter(Mandatory = $true)][string]$ClientSecret,
  [Parameter(Mandatory = $true)][string]$McpSecret
)
$ErrorActionPreference = "Stop"

if ($Project) { gcloud config set project $Project }
$project = gcloud config get-value project
$url = "https://$Region-$project.cloudfunctions.net/$FunctionName"

# --allow-unauthenticated is safe: every route except /health requires the MCP_SECRET path prefix.
gcloud functions deploy $FunctionName `
  --gen2 `
  --runtime=nodejs22 `
  --region=$Region `
  --source=. `
  --entry-point=gcpHandler `
  --trigger-http `
  --allow-unauthenticated `
  --set-build-env-vars="GOOGLE_FUNCTION_SOURCE=src/gcp.js" `
  --set-env-vars="OURA_CLIENT_ID=$ClientId,OURA_CLIENT_SECRET=$ClientSecret,MCP_SECRET=$McpSecret,GCS_BUCKET=$GcsBucket,GCS_OBJECT=$GcsObject"
if ($LASTEXITCODE -ne 0) { throw "gcloud functions deploy failed (exit $LASTEXITCODE)" }

Write-Host ""
Write-Host "Done. MCP URL:       $url/$McpSecret/mcp"
Write-Host "Login (open once):   $url/$McpSecret/login"
Write-Host "Register in Oura:    $url/callback"
Write-Host "Grant on bucket:     gcloud storage buckets add-iam-policy-binding gs://$GcsBucket --member=serviceAccount:$(gcloud functions describe $FunctionName --gen2 --region=$Region --format='value(serviceConfig.serviceAccount)') --role=roles/storage.objectAdmin"
