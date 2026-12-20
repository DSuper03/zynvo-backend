# Read-only production report. Use a Cloudflare Analytics read token or an existing Wrangler login.
# Estimates observed SQL across sampled requests. Cache hits may still emit SQL events.
param([ValidateRange(1, 168)][int]$Hours = 24)
$ErrorActionPreference = 'Stop'
$account = 'b1808a3115c408a0114d3e8a0c2df26f'
$token = $env:CLOUDFLARE_API_TOKEN
if (!$token) {
  $config = Get-Content -Raw -LiteralPath "$env:APPDATA\xdg.config\.wrangler\config\default.toml"
  $token = [regex]::Match($config, '(?m)^oauth_token\s*=\s*"([^"]+)"').Groups[1].Value
}
if (!$token) { throw 'Provide CLOUDFLARE_API_TOKEN or sign in with Wrangler.' }
$sql = @"
SELECT blob2 AS method, blob1 AS route, blob3 AS variant,
  SUM(_sample_interval * double1) AS estimated_statements,
  SUM(_sample_interval * double2) AS estimated_calls_with_sql,
  SUM(_sample_interval * double1) / SUM(_sample_interval * double2) AS statements_per_call
FROM zynvo_route_sql
WHERE timestamp >= NOW() - INTERVAL '$Hours' HOUR
GROUP BY blob2, blob1, blob3
ORDER BY estimated_statements DESC
LIMIT 100
FORMAT JSON
"@
$result = Invoke-RestMethod "https://api.cloudflare.com/client/v4/accounts/$account/analytics_engine/sql" -Method Post -Headers @{Authorization="Bearer $token"} -Body $sql -ContentType 'text/plain'
if (!$result.data) { Write-Warning "No SQL samples available in the selected window." }
$result.data
