# 把本仓库推送到 GitHub（自动建仓 + 推送 + 校验）。
#
# 用法：
#   pwsh -File .\scripts\push-to-github.ps1 -Repo "<GITHUB_USER>/url-extractor-pro" -Token "<PAT>"
#   pwsh -File .\scripts\push-to-github.ps1 -Repo "<GITHUB_USER>/url-extractor-pro" -Token "<PAT>" -Private
#   pwsh -File .\scripts\push-to-github.ps1 -Repo "<GITHUB_USER>/url-extractor-pro" -DryRun
#
# Token 只在本进程内使用，通过 http.extraheader 传给 git，不会写进 .git/config。
# 需要 token 具备 repo 权限；推送 .github/workflows/ 还需要 workflow 权限。

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Repo,

    [string]$Token = $env:GITHUB_TOKEN,

    [switch]$Private,

    [string]$Branch = 'main',

    [string]$Description = 'Chrome / Edge 扩展：提取标签页与历史记录 URL，筛选、去重、批量打开、JSON 导出',

    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ($Repo -notmatch '^[^/]+/[^/]+$') {
    throw "Repo 必须是 OWNER/NAME 形式，当前为: $Repo"
}
$owner, $name = $Repo.Split('/', 2)

$gitRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $gitRoot '.git'))) {
    throw "找不到 .git 目录：$gitRoot"
}

function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }

# ---------- Dry run ----------
if ($DryRun) {
    Write-Step 'Dry run，不发起任何网络请求'
    Write-Host "仓库      : $Repo"
    Write-Host "可见性    : $(if ($Private) { 'private' } else { 'public' })"
    Write-Host "分支      : $Branch"
    Write-Host "本地 HEAD : $(git -C $gitRoot log -1 --pretty='%h %s')"
    Write-Host "待推送文件: $((git -C $gitRoot ls-files | Measure-Object).Count) 个"
    Write-Host ''
    Write-Host '实际执行时会：'
    Write-Host "  1) GET  https://api.github.com/user                    校验 token"
    Write-Host "  2) POST https://api.github.com/user/repos              创建 $name（已存在则跳过）"
    Write-Host "  3) git push https://github.com/$Repo.git $Branch      推送"
    Write-Host "  4) GET  https://api.github.com/repos/$Repo             校验远端最新提交"
    exit 0
}

if (-not $Token) {
    throw '缺少 token：用 -Token <PAT> 传入，或设置环境变量 GITHUB_TOKEN'
}

$apiBase = 'https://api.github.com'
$headers = @{
    Authorization          = "Bearer $Token"
    Accept                 = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
    'User-Agent'           = 'url-extractor-pro-push'
}

# ---------- 1. 校验 token ----------
Write-Step '校验 token'
$me = Invoke-RestMethod -Uri "$apiBase/user" -Headers $headers -Method Get
Write-Host "    已认证为: $($me.login)"

if ($owner -ne $me.login) {
    Write-Warning "仓库 owner ($owner) 与 token 账号 ($($me.login)) 不同，将尝试创建到组织下"
}

# ---------- 2. 创建仓库 ----------
Write-Step "创建仓库 $Repo"
$payload = @{
    name        = $name
    description = $Description
    private     = [bool]$Private
    has_issues  = $true
    has_wiki    = $false
    auto_init   = $false
} | ConvertTo-Json

$created = $false
try {
    $body = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $r = Invoke-RestMethod -Uri "$apiBase/user/repos" -Headers $headers -Method Post -Body $body -ContentType 'application/json'
    Write-Host "    已创建: $($r.html_url)"
    $created = $true
} catch {
    $code = $null
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    if ($code -eq 422) {
        Write-Host '    仓库已存在，直接推送'
    } elseif ($code -eq 404) {
        throw "token 无权在该 owner 下建仓（404）。请确认 token 有 repo 权限，或先在网页上建好空仓库再重跑本脚本。"
    } else {
        throw
    }
}

if (-not $created) {
    # 已存在：确认它不是空的其他项目，避免误覆盖
    try {
        $exist = Invoke-RestMethod -Uri "$apiBase/repos/$Repo" -Headers $headers -Method Get
        if (-not $exist.size -and -not $exist.default_branch) {
            Write-Host '    远端为空仓库'
        } else {
            Write-Host "    远端已有内容（default_branch=$($exist.default_branch)），将尝试快进推送"
        }
    } catch {
        Write-Warning "    读取远端信息失败，继续尝试推送"
    }
}

# ---------- 3. 推送 ----------
Write-Step "推送到 $Branch"
$b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("x-access-token:$Token"))
$pushUrl = "https://github.com/$Repo.git"

git -C $gitRoot remote remove origin 2>$null
git -C $gitRoot remote add origin $pushUrl

# token 走 extraheader，不落盘
$pushOut = git -C $gitRoot `
    -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $b64" `
    push -u origin $Branch 2>&1
$pushCode = $LASTEXITCODE
$pushOut | ForEach-Object { Write-Host "    $_" }
if ($pushCode -ne 0) {
    throw "git push 失败（exit $pushCode）。若是 workflow 权限问题，给 token 加上 workflow scope 后重试。"
}

# ---------- 4. 校验 ----------
Write-Step '校验远端状态'
Start-Sleep -Seconds 2
$localHead = (git -C $gitRoot rev-parse HEAD).Trim()
$remote = Invoke-RestMethod -Uri "$apiBase/repos/$Repo/commits/$Branch" -Headers $headers -Method Get
Write-Host "    本地 HEAD : $localHead"
Write-Host "    远端 HEAD : $($remote.sha)"
if ($remote.sha -ne $localHead) {
    throw '远端最新提交与本地不一致，请检查推送结果'
}

Write-Host ''
Write-Host "完成：https://github.com/$Repo" -ForegroundColor Green
Write-Host "Actions : https://github.com/$Repo/actions"
Write-Host "克隆    : git clone https://github.com/$Repo.git"
