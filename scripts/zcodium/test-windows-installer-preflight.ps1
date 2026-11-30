# 请用独立的 pwsh -NoProfile -File 进程调用，不要在交互会话中 dot-source。
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $MyInvocation.InvocationName -eq '.') {
  throw 'Run the Windows installer preflight in a separate PowerShell process.'
}

$root = Get-Item -LiteralPath (Join-Path $PSScriptRoot '../..')
for ($parent = $root; $null -ne $parent; $parent = $parent.Parent) {
  if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Windows installer preflight requires an unlinked worktree path.'
  }
}

Push-Location -LiteralPath $root.FullName
try {
  & (Join-Path $PSScriptRoot 'check-windows-build-tools.ps1') -Architecture x64
  $pin = (Select-String -LiteralPath 'mise.toml' -Pattern '^node = "([0-9]+\.[0-9]+\.[0-9]+)"$').Matches
  if ($pin.Count -ne 1) { throw 'Missing pinned Node version in mise.toml.' }
  $expectedNode = 'x64 ' + $pin[0].Groups[1].Value
  $actualNode = & node -p 'process.arch + " " + process.versions.node'
  if ($LASTEXITCODE -ne 0 -or $actualNode -cne $expectedNode) {
    throw "Windows installer preflight requires pinned Node $expectedNode."
  }

  $tmpRoot = Join-Path $root.FullName '.tmp'
  if (!(Test-Path -LiteralPath $tmpRoot)) { New-Item -ItemType Directory -Path $tmpRoot | Out-Null }
  $tmp = Get-Item -Force -LiteralPath $tmpRoot
  if (!$tmp.PSIsContainer -or ($tmp.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Windows installer preflight requires a real worktree .tmp directory.'
  }
  $scratch = Join-Path $tmp.FullName ('windows-installer-preflight-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $scratch | Out-Null
  $env:TEMP = $scratch
  $env:TMP = $scratch
  $env:TMPDIR = $scratch
  $env:NODE_DISABLE_COMPILE_CACHE = '1'
  $env:MSBUILDDISABLENODEREUSE = '1'

  # 启用了 SeDebugPrivilege 的管理员 runner 可绕过夹具进程 DACL，导致误报。
  # 仅移除此测试进程的权限；Node 及原生夹具继承受限令牌，安装器本身不变。
  Add-Type -Path (Join-Path $PSScriptRoot 'windows-installer-test-token.cs')
  [WindowsInstallerTestToken]::RemoveDebugPrivilege()
  & node --test scripts/test/installer-process-helper.test.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Windows installer native preflight tests failed.' }
} finally {
  Pop-Location
}
