param([switch]$Once)

$ErrorActionPreference = 'Stop'
$dataDirectory = Join-Path (Split-Path -Parent $PSScriptRoot) 'data'
[IO.Directory]::CreateDirectory($dataDirectory) | Out-Null
$sampleFile = Join-Path $dataDirectory 'windows-device.json'
$tempFile = Join-Path $dataDirectory "windows-device-$PID.tmp"

$cpuName = (Get-ItemProperty 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0').ProcessorNameString.Trim()
$cpuCounter = [Diagnostics.PerformanceCounter]::new('Processor', '% Processor Time', '_Total', $true)
$thermalCounter = $null
try {
    $thermalZone = '\_TZ.THRM'
    if ([Diagnostics.PerformanceCounterCategory]::InstanceExists($thermalZone, 'Thermal Zone Information')) {
        $thermalCounter = [Diagnostics.PerformanceCounter]::new('Thermal Zone Information', 'High Precision Temperature', $thermalZone, $true)
    }
} catch {
    $thermalCounter = $null
}

try {
    $null = $cpuCounter.NextValue()
    do {
        Start-Sleep -Seconds 2
        $cpuLoad = [math]::Round([math]::Min(100, [math]::Max(0, $cpuCounter.NextValue())))
        $temperature = $null
        if ($thermalCounter) {
            try {
                $celsius = ($thermalCounter.NextValue() / 10) - 273.15
                if ($celsius -ge -20 -and $celsius -le 120) {
                    $temperature = [math]::Round($celsius)
                }
            } catch {}
        }
        $sample = @{
            name = $cpuName
            utilization = $cpuLoad
            thermalZoneC = $temperature
            sampledAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        } | ConvertTo-Json -Compress
        [IO.File]::WriteAllText($tempFile, $sample)
        if ([IO.File]::Exists($sampleFile)) {
            [IO.File]::Replace($tempFile, $sampleFile, [NullString]::Value)
        } else {
            [IO.File]::Move($tempFile, $sampleFile)
        }
    } until ($Once)
} finally {
    $cpuCounter.Dispose()
    if ($thermalCounter) { $thermalCounter.Dispose() }
    [IO.File]::Delete($tempFile)
}
