# 探测并修复 github.com 的 DNS 解析（写入 hosts）。
#
# 背景：部分网络环境下，系统 DNS 返回的 github.com IP 存在丢包或 TLS 重置，
# 表现为 `git push` 卡 21 秒后报 "Could not connect to server" 或 "Connection was reset"，
# 而 api.github.com / raw.githubusercontent.com 等域名却正常。
#
# 用法：
#   pwsh -File .\scripts\fix-github-hosts.ps1              # 探测并写入最优 IP
#   pwsh -File .\scripts\fix-github-hosts.ps1 -DryRun      # 只探测，不写 hosts
#   pwsh -File .\scripts\fix-github-hosts.ps1 -Restore     # 从备份还原 hosts
#
# 需要管理员权限（写 hosts）。

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Restore,
    [int]$TopN = 3,
    [int]$TimeoutMs = 2500
)

$ErrorActionPreference = 'Stop'
$hostsPath = Join-Path $env:WINDIR 'System32\drivers\etc\hosts'
$marker = '# === GitHub 访问修复'
$backup = "$hostsPath.bak-ghfix"

function Assert-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw '需要管理员权限：请用管理员 PowerShell 运行本脚本。'
    }
}

function Get-CandidateIps {
    # 用多个公共 DNS 解析，收集候选 IP；再并上已知的 GitHub 边缘 IP。
    $candidates = New-Object System.Collections.Generic.HashSet[string]
    $dnsServers = @('223.5.5.5', '119.29.29.29', '8.8.8.8', '1.1.1.1', '9.9.9.9')
    foreach ($srv in $dnsServers) {
        try {
            $r = Resolve-DnsName github.com -Type A -Server $srv -DnsOnly -QuickTimeout -ErrorAction Stop
            foreach ($ip in ($r | Where-Object { $_.IPAddress -and $_.IPAddress -notmatch ':' }).IPAddress) {
                [void]$candidates.Add($ip)
            }
        } catch { }
    }
    # 已知的 GitHub 边缘地址段
    $known = @(
        '20.205.243.166', '20.27.177.113', '20.200.245.247', '20.201.28.151',
        '20.207.73.82', '20.233.83.145', '20.29.134.23', '20.199.39.232',
        '20.248.137.48', '20.175.192.147', '20.26.156.215', '20.6.7.17',
        '140.82.112.3', '140.82.113.3', '140.82.114.3', '140.82.116.3',
        '140.82.121.3', '140.82.121.4', '57.155.223.240', '4.237.22.34'
    )
    foreach ($ip in $known) { [void]$candidates.Add($ip) }
    return @($candidates)
}

function Test-GitHubIp {
    param([string]$Ip, [int]$TimeoutMs = 2500)

    $tcp = New-Object System.Net.Sockets.TcpClient
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $iar = $tcp.BeginConnect($Ip, 443, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne($TimeoutMs)) { throw 'tcp timeout' }
        $tcp.EndConnect($iar)
        $tcpMs = $sw.ElapsedMilliseconds

        $ssl = New-Object System.Net.Security.SslStream(
            $tcp.GetStream(), $false,
            [System.Net.Security.RemoteCertificateValidationCallback] { param($a, $b, $c, $d) $true })
        $ssl.AuthenticateAsClient('github.com', $null,
            [System.Security.Authentication.SslProtocols]::Tls12, $false)

        $req = "HEAD / HTTP/1.1`r`nHost: github.com`r`nUser-Agent: ghfix`r`nConnection: close`r`n`r`n"
        $buf = [System.Text.Encoding]::ASCII.GetBytes($req)
        $ssl.Write($buf, 0, $buf.Length); $ssl.Flush()
        $sr = New-Object System.IO.StreamReader($ssl)
        $line = $sr.ReadLine()
        $sw.Stop()
        $ssl.Dispose()

        $ok = $line -match 'HTTP/1\.[01] (200|301|302)'
        return [pscustomobject]@{
            Ip = $Ip; Ok = $ok; Ms = [int]$sw.ElapsedMilliseconds
            Detail = if ($ok) { 'HTTP OK' } else { "$line" }
        }
    } catch {
        $sw.Stop()
        return [pscustomobject]@{
            Ip = $Ip; Ok = $false; Ms = [int]$sw.ElapsedMilliseconds
            Detail = ($_.Exception.Message -split "`n")[0]
        }
    } finally {
        try { $tcp.Close() } catch { }
    }
}

# ---------- Restore ----------
if ($Restore) {
    Assert-Admin
    if (-not (Test-Path $backup)) { throw "没有找到备份：$backup" }
    Copy-Item $backup $hostsPath -Force
    ipconfig /flushdns | Out-Null
    Write-Host "已从备份还原 hosts：$backup" -ForegroundColor Green
    exit 0
}

# ---------- Probe ----------
Assert-Admin

Write-Host '==> 收集候选 IP' -ForegroundColor Cyan
$ips = Get-CandidateIps
Write-Host "    共 $($ips.Count) 个"

Write-Host '==> 逐个探测 TCP + TLS + HTTP' -ForegroundColor Cyan
$results = @()
foreach ($ip in $ips) {
    $r = Test-GitHubIp -Ip $ip -TimeoutMs $TimeoutMs
    $color = if ($r.Ok) { 'Green' } else { 'DarkGray' }
    Write-Host ("    {0,-18} {1,-6} {2,5}ms  {3}" -f $r.Ip, $(if ($r.Ok) { 'OK' } else { 'FAIL' }), $r.Ms, $r.Detail) -ForegroundColor $color
    $results += $r
}

$good = $results | Where-Object Ok | Sort-Object Ms
if (-not $good) {
    throw '所有候选 IP 都不可用。可能是网络整体中断，或需要走代理。'
}

Write-Host ''
Write-Host "==> 可用 $($good.Count)/$($results.Count)，最快的是：" -ForegroundColor Cyan
$good | Select-Object -First $TopN | ForEach-Object { Write-Host "    $($_.Ip)  $($_.Ms)ms" }

if ($DryRun) {
    Write-Host ''
    Write-Host 'DryRun：未修改 hosts。' -ForegroundColor Yellow
    exit 0
}

# ---------- Write hosts ----------
$best = $good[0].Ip

if (-not (Test-Path $backup)) {
    Copy-Item $hostsPath $backup -Force
    Write-Host "==> 已备份原 hosts -> $backup" -ForegroundColor Cyan
}

$content = Get-Content -LiteralPath $hostsPath -Raw
$content = ($content -replace "(?s)\r?\n?# === GitHub 访问修复.*$", '').TrimEnd()

$block = @"

# === GitHub 访问修复 $(Get-Date -Format 'yyyy-MM-dd HH:mm') ===
# 由 scripts/fix-github-hosts.ps1 探测写入；IP 会漂移，失效时重跑本脚本。
$best  github.com
$best  www.github.com
"@

Set-Content -LiteralPath $hostsPath -Value ($content + $block) -Encoding UTF8 -NoNewline
ipconfig /flushdns | Out-Null

Write-Host ''
Write-Host "==> 已写入 hosts：$best -> github.com" -ForegroundColor Green
Write-Host ''
Write-Host '验证：'
Write-Host '  Resolve-DnsName github.com -Type A'
Write-Host '  git ls-remote origin'
Write-Host ''
Write-Host "还原：pwsh -File $PSCommandPath -Restore" -ForegroundColor DarkGray
