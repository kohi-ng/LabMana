# LabMana - Deploy Google Apps Script and keep the existing Web App URL.
# Usage:
#   $env:DEPLOYMENT_ID = "AKfycb..."; .\scripts\deploy-gas.ps1 -Description "2026-11-22-t1"
#   or: .\scripts\deploy-gas.ps1 -DeploymentId "AKfycb..." -Description "2026-11-22-t1"

param(
  [string]$DeploymentId = $env:DEPLOYMENT_ID,
  [string]$Description = "",
  [string]$ClaspFile = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$RootClasp = Join-Path $RepoRoot ".clasp.json"
$GasClasp  = Join-Path $RepoRoot "GAS\.clasp.json"

$ClaspProject = $null
if (-not [string]::IsNullOrWhiteSpace($ClaspFile)) {
  if (Test-Path -LiteralPath $ClaspFile -PathType Leaf) {
    $ClaspProject = (Resolve-Path -LiteralPath $ClaspFile).Path
  }
} elseif (Test-Path -LiteralPath $RootClasp -PathType Leaf) {
  $ClaspProject = $RootClasp
} elseif (Test-Path -LiteralPath $GasClasp -PathType Leaf) {
  $ClaspProject = $GasClasp
}

if (-not $ClaspProject) {
  [Console]::Error.WriteLine("ERROR: Missing .clasp.json (checked repo root and GAS\.clasp.json). Copy GAS\.clasp.json.example to .clasp.json and fill scriptId.")
  exit 1
}

$ClaspRaw = Get-Content -LiteralPath $ClaspProject -Raw
if ($ClaspRaw -match 'YOUR_APPS_SCRIPT_PROJECT_ID|<DAN_SCRIPT_ID>|"scriptId"\s*:\s*""') {
  [Console]::Error.WriteLine("ERROR: scriptId in $ClaspProject is still a placeholder or empty.")
  exit 1
}

if ([string]::IsNullOrWhiteSpace($DeploymentId) -or $DeploymentId.StartsWith("<") -or $DeploymentId -match "YOUR_") {
  [Console]::Error.WriteLine("ERROR: Missing DEPLOYMENT_ID (required to preserve Web App URL in js/drive.js). Run 'clasp deployments' and pass -DeploymentId <ID> or set `$env:DEPLOYMENT_ID.")
  exit 1
}

if ([string]::IsNullOrWhiteSpace($Description)) {
  $Description = "LabMana " + (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
}

if (-not (Get-Command clasp -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine("ERROR: 'clasp' CLI not found. Install with 'npm i -g @google/clasp' and run 'clasp login'.")
  exit 1
}

if ($ClaspProject -eq $GasClasp -and $ClaspRaw -match '"rootDir"\s*:\s*"\."') {
  $WorkDir = Join-Path $RepoRoot "GAS"
} else {
  $WorkDir = $RepoRoot
}

Push-Location -LiteralPath $WorkDir
try {
  Write-Host "==> Pushing GAS files to Apps Script..."
  & clasp push --force --project $ClaspProject
  if ($LASTEXITCODE -ne 0) { throw "clasp push failed (exit code $LASTEXITCODE)." }

  Write-Host "==> Updating deployment $DeploymentId ($Description)..."
  & clasp deploy --deploymentId $DeploymentId --description $Description --project $ClaspProject
  if ($LASTEXITCODE -ne 0) { throw "clasp deploy failed (exit code $LASTEXITCODE)." }

  Write-Host "==> Done. Verify running build with action 'ping'."
} finally {
  Pop-Location
}

