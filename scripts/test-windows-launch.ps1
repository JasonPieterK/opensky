# Use on a clean release runner with no existing Glint session.
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $Root 'Glint.exe'
$expected = Join-Path $Root 'resources\app.asar.unpacked\node_modules\@koromix\koffi-win32-x64\win32_x64\koffi.node'
if (Get-Process -Name Glint -ErrorAction SilentlyContinue) {
  throw 'An existing Glint instance would intercept this startup test.'
}

function Check-LaunchEvents([datetime]$Since) {
  $log = 'Microsoft-Windows-CodeIntegrity/Operational'
  if (!(Get-WinEvent -ListLog $log -ErrorAction Stop).IsEnabled) {
    throw 'Cannot verify launch events. Code Integrity logging is unavailable.'
  }
  try {
    $events = Get-WinEvent -FilterHashtable @{
      LogName = $log
      Id = @(3033, 3077)
      StartTime = $Since
    } -ErrorAction Stop
  } catch {
    if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound,*') { return }
    throw
  }
  foreach ($event in $events) {
    $text = @($event.Message) + @($event.Properties.Value) -join ' '
    if ($text -match 'Glint|koffi\.node|dxcompiler\.dll|vk_swiftshader\.dll') {
      throw "Code Integrity recorded event $($event.Id) for an Glint component during launch."
    }
  }
}

$profileDir = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid().ToString())
$digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash
Write-Host "Glint.exe SHA-256 $digest"
$proc = $null
$started = Get-Date
try {
  $proc = Start-Process -FilePath $exe -ArgumentList "--user-data-dir=""$profileDir""" -PassThru
  # An Electron startup error can leave a process sitting in a modal dialog.
  # Require the native module from this package, not just a live process.
  $loaded = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    $proc.Refresh()
    if ($proc.HasExited) { throw "Glint exited on launch ($($proc.ExitCode))" }
    if ($proc.MainWindowHandle -ne [IntPtr]::Zero -and $proc.MainWindowTitle -eq 'Glint' -and
        $expected -in @($proc.Modules | ForEach-Object { $_.FileName })) {
      $loaded = $true
      break
    }
  }
  if (!$loaded) { throw "Glint did not show setup and load $expected" }
  Start-Sleep -Seconds 3
  $proc.Refresh()
  if ($proc.HasExited) { throw "Glint exited after loading Koffi" }
  if ($proc.MainWindowTitle -ne 'Glint') { throw 'Glint setup closed on launch.' }
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash -ne $digest) {
    throw 'Glint.exe changed on launch.'
  }
  Write-Host "Glint showed setup and loaded $expected"
} finally {
  try {
    if ($proc) {
      if (!$proc.HasExited) { $proc.Kill($true) }
      if (!$proc.WaitForExit(10000)) { throw 'Glint did not exit after verification.' }
    }
    # WaitForExit covers the parent. A Chromium helper can still hold a profile file.
    for ($attempt = 0; (Test-Path -LiteralPath $profileDir); $attempt++) {
      try {
        Remove-Item -LiteralPath $profileDir -Recurse -Force
        break
      } catch [IO.IOException] {
        # Allow up to five seconds for a Windows sharing or lock violation.
        $code = $_.Exception.GetBaseException().HResult -band 0xffff
        if ($code -notin 32, 33 -or $attempt -ge 20) { throw }
        Start-Sleep -Milliseconds 250
      }
    }
  } finally {
    # Preserve evidence of enforcement even if Start-Process itself failed.
    Check-LaunchEvents $started
  }
}
