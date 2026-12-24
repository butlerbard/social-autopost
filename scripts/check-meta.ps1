# 檢查 Meta 設定是否正確。只讀取資料，不會發文。
# 用法：powershell -ExecutionPolicy Bypass -File scripts\check-meta.ps1
param(
	[string]$EnvFile = (Join-Path $PSScriptRoot '..\.env')
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not (Test-Path $EnvFile)) {
	Write-Host '[失敗] 找不到 .env，請先複製 .env.example 並填寫' -ForegroundColor Red
	exit 1
}

$settings = @{}
foreach ($line in Get-Content $EnvFile -Encoding UTF8) {
	if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$') {
		$settings[$Matches[1]] = $Matches[2]
	}
}

foreach ($name in 'FB_PAGE_ID', 'IG_USER_ID', 'META_PAGE_TOKEN') {
	if (-not $settings[$name]) {
		Write-Host "[失敗] .env 的 $name 尚未填寫" -ForegroundColor Red
		exit 1
	}
}

$version = $settings['GRAPH_VERSION']
if (-not $version) {
	$version = 'v27.0'
}

function Get-Meta([string]$Path) {
	$headers = @{ Authorization = "Bearer $($settings['META_PAGE_TOKEN'])" }
	try {
		return Invoke-RestMethod -Uri "https://graph.facebook.com/$version/$Path" -Headers $headers -TimeoutSec 30
	} catch {
		$message = $_.Exception.Message
		if ($_.ErrorDetails.Message) {
			$message = $_.ErrorDetails.Message
		}
		Write-Host "[失敗] $message" -ForegroundColor Red
		exit 1
	}
}

# /me 必須是粉專本身，才代表填的是粉專 token，而不是個人 token
$me = Get-Meta 'me?fields=id,name'
if ($me.id -ne $settings['FB_PAGE_ID']) {
	Write-Host "[失敗] 這個 token 屬於「$($me.name)」，不是 FB_PAGE_ID 指定的粉專；請確認填的是粉專 token" -ForegroundColor Red
	exit 1
}
Write-Host "[通過] 粉專 token 有效：$($me.name)" -ForegroundColor Green

$page = Get-Meta "$($settings['FB_PAGE_ID'])?fields=instagram_business_account{id,username}"
if (-not $page.instagram_business_account) {
	Write-Host '[失敗] 粉專沒有連結 IG 專業帳號，或 token 缺少 IG 權限' -ForegroundColor Red
	exit 1
}
if ($page.instagram_business_account.id -ne $settings['IG_USER_ID']) {
	Write-Host "[失敗] IG_USER_ID 不正確，應為 $($page.instagram_business_account.id)" -ForegroundColor Red
	exit 1
}
Write-Host "[通過] 已連結 IG：@$($page.instagram_business_account.username)" -ForegroundColor Green

$limit = Get-Meta "$($settings['IG_USER_ID'])/content_publishing_limit?fields=quota_usage"
Write-Host "[通過] 可讀取 IG 發布額度，過去 24 小時已透過 API 發布 $($limit.data[0].quota_usage) 則" -ForegroundColor Green
Write-Host '以上只確認讀取功能，FB 和 IG 的發文權限要等實際發布測試才能確定。'
