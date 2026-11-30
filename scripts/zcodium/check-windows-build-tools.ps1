param(
  [Parameter(Mandatory)]
  [ValidateSet('x64', 'arm64')]
  [string] $Architecture
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows) {
  throw 'The Windows desktop toolchain must be checked on Windows.'
}

$missing = @()
# 和上游 runtime host 脚本使用相同的 CMAKE 或 PATH 查找规则。
$cmakeName = if ($env:CMAKE) { $env:CMAKE } else { 'cmake' }
$cmake = Get-Command -Name $cmakeName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$cmake) {
  $missing += 'CMake (on PATH or set via CMAKE)'
} else {
  $generators = & $cmake.Source --help 2>$null
  if ($LASTEXITCODE -ne 0 -or !($generators -match 'Visual Studio 17 2022')) {
    $missing += 'CMake with the Visual Studio 17 2022 generator'
  }
}

# 只接受同一套 VS 2022 实例中的必需组件，避免将 VS 2026 或另一套安装误判为可构建。
$components = @(
  'Microsoft.Component.MSBuild',
  'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
  'Microsoft.VisualStudio.Component.Windows11SDK.26100'
)
if ($Architecture -eq 'arm64') {
  $components += 'Microsoft.VisualStudio.Component.VC.Tools.ARM64'
}
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$version = $null
if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
  $version = & $vswhere -latest -products '*' -version '[17.0,18.0)' -requires @components -property installationVersion 2>$null
  if ($LASTEXITCODE -ne 0) { $version = $null }
}
if ($version -notmatch '^17\.\d+(\.\d+){1,2}$') {
  $missing += "Visual Studio 2022 with MSBuild, MSVC v143 ($Architecture), and Windows SDK 10.0.26100"
}

if ($missing.Count) {
  throw ('Windows toolchain incomplete: ' + ($missing -join '; '))
}
Write-Output "Windows toolchain ready for $Architecture (Visual Studio $version). Native build verification is still required."
