# Deploys gk-oura-mcp to Yandex Cloud Functions and publishes it through Yandex API Gateway.
#
# Prerequisites:
#   1. `yc init` (or an active YC CLI profile).
#   2. An Object Storage bucket:  yc storage bucket create --name <bucket> --default-storage-class standard --public-read false
#   3. A service account with `storage.uploader` on that bucket:
#        yc iam service-account create --name oura-mcp
#        yc storage bucket update --name <bucket> --grant sa-<id>,storage.uploader   # or assign via console
#   4. An Oura API app (https://developer.ouraring.com) - add the redirect URI printed
#      by this script AFTER the gateway is created.
#
# Usage:
#   .\deploy\yc\deploy.ps1 -Bucket my-bucket -ServiceAccountId aje... -ClientId <id> -ClientSecret <secret> -McpSecret <long-random>
param(
  [string]$FunctionName = "gk-oura-mcp",
  [Parameter(Mandatory = $true)][string]$Bucket,
  [string]$StateObject = "oura-mcp-state.json",
  [Parameter(Mandatory = $true)][string]$ClientId,
  [Parameter(Mandatory = $true)][string]$ClientSecret,
  [Parameter(Mandatory = $true)][string]$McpSecret,
  [Parameter(Mandatory = $true)][string]$ServiceAccountId,
  [string]$GatewayName = "gk-oura-mcp"
)
$ErrorActionPreference = "Stop"

# 1. Stage package.json + the entry point + src/ (ESM needs package.json's "type": "module" inside the zip).
# The YC entrypoint is "yc.handler", so src\yc.js must land at the zip root as yc.js.
$staging = Join-Path $env:TEMP "gk-oura-mcp-yc"
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging | Out-Null
Copy-Item package.json -Destination $staging
Copy-Item src -Destination $staging -Recurse
Copy-Item src\yc.js -Destination (Join-Path $staging "yc.js")
$zip = Join-Path (Get-Location) "function.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zip
Write-Host "Packed $zip"

# 2. Create the function (already-exists is tolerated on purpose).
yc serverless function create --name $FunctionName 2>$null

# 3. Publish a new version. concurrency=1 keeps token rotation single-writer per instance.
yc serverless function version create `
  --function-name $FunctionName `
  --runtime nodejs22 `
  --entrypoint yc.handler `
  --source-path $zip `
  --memory 128m `
  --execution-timeout 30s `
  --concurrency 1 `
  --service-account-id $ServiceAccountId `
  --environment "OURA_CLIENT_ID=$ClientId,OURA_CLIENT_SECRET=$ClientSecret,MCP_SECRET=$McpSecret,STATE_BUCKET=$Bucket,STATE_OBJECT=$StateObject"
if ($LASTEXITCODE -ne 0) { throw "yc serverless function version create failed (exit $LASTEXITCODE)" }

$functionId = (yc serverless function get --name $FunctionName --format json | ConvertFrom-Json).id
$spec = (Get-Content "deploy\yc\api-gateway.yaml" -Raw).Replace("__FUNCTION_ID__", $functionId).Replace("__SA_ID__", $ServiceAccountId)

# 4. Create or update the API Gateway, then finalize the spec with the real domain.
$specPath = Join-Path $staging "api-gateway.yaml"
Set-Content -Path $specPath -Value $spec
yc serverless api-gateway create --name $GatewayName --spec $specPath 2>$null
if ($LASTEXITCODE -ne 0) {
  yc serverless api-gateway update --name $GatewayName --spec $specPath
  if ($LASTEXITCODE -ne 0) { throw "yc serverless api-gateway update failed (exit $LASTEXITCODE)" }
}
$gateway = yc serverless api-gateway get --name $GatewayName --format json | ConvertFrom-Json
$domain = $gateway.domain

Set-Content -Path $specPath -Value $spec.Replace("__GATEWAY_DOMAIN__", $domain)
yc serverless api-gateway update --name $GatewayName --spec $specPath
if ($LASTEXITCODE -ne 0) { throw "yc serverless api-gateway update failed (exit $LASTEXITCODE)" }

Write-Host ""
Write-Host "Done. MCP URL:       https://$domain/$McpSecret/mcp"
Write-Host "Login (open once):   https://$domain/$McpSecret/login"
Write-Host "Register in Oura:    https://$domain/callback"
Write-Host "Grant on bucket:     yc storage bucket update --name $Bucket --grant sa-$ServiceAccountId,storage.uploader"
