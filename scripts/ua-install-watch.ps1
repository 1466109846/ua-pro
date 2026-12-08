param(
    [string]$ConfigDirectory,
    [int]$Minutes = 90,
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$uaPattern = '(?i)(?:opencode-claude-code-ua|github:1466109846/ua-pro)'

function Get-UaEntries($Document) {
    $entries = @()
    foreach ($item in $Document.plugins) {
        $spec = if ($item -is [string]) { $item } else { [string]$item.spec }
        if ($spec -match $uaPattern) {
            $off = if ($item -is [string]) { $false } else { [bool]$item.off }
            $source = if ($spec -match '(?i)github:1466109846/ua-pro') { 'github:1466109846/ua-pro' } else { 'opencode-claude-code-ua' }
            $entries += [pscustomobject]@{source = $source; off = $off}
        }
    }
    return $entries
}

function Get-UaCommand($CommandLine) {
    if (!$CommandLine -or $CommandLine -notmatch $uaPattern) { return $null }
    if ($CommandLine -match '(?i)\b(?:remove|uninstall|rm)\b') { return 'remove' }
    if ($CommandLine -match '(?i)\b(?:add|install|update|upgrade)\b') { return 'install-or-update' }
    return 'other-ua-command'
}

if ($SelfTest) {
    $document = '{"plugins":[{"spec":"opencode-claude-code-ua@latest","options":{"cookie":"PRIVATE-FIXTURE"}},{"spec":"other-plugin","options":{"password":"PRIVATE-FIXTURE"}}]}' | ConvertFrom-Json
    $entries = @(Get-UaEntries $document)
    $classification = Get-UaCommand 'magpie-bun.exe remove --ignore-scripts opencode-claude-code-ua'
    $foreign = Get-UaCommand 'magpie-bun.exe remove other-plugin --token PRIVATE-FIXTURE'
    if ($entries.Count -ne 1 -or $classification -ne 'remove' -or $null -ne $foreign) { throw 'Self-test failed' }
    [pscustomobject]@{ok = $true; uaEntryCount = $entries.Count; removeDetected = ($classification -eq 'remove'); foreignCommandIgnored = ($null -eq $foreign)} | ConvertTo-Json -Compress
    exit 0
}

if (!$ConfigDirectory -or ![IO.Path]::IsPathRooted($ConfigDirectory)) { throw 'Pass the authorized absolute Magpie configuration directory.' }
if ($Minutes -lt 1 -or $Minutes -gt 180) { throw 'Minutes must be between 1 and 180.' }
$folder = Get-Item -LiteralPath $ConfigDirectory
if (!$folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Configuration directory must not be a junction or symbolic link.' }
$project = Split-Path -Parent $PSScriptRoot
$scratch = Join-Path $project 'runtime\scratch'
$null = New-Item -ItemType Directory -Path $scratch -Force
$task = Join-Path $scratch ('ua-install-watch-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $task
$output = Join-Path $task 'events.jsonl'
$encoding = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter($output, $false, $encoding)
$writer.AutoFlush = $true
$source = 'UaInstallWatch-' + [guid]::NewGuid().ToString('N')
$subscribed = $false
$lastEntries = $null
$lastStamp = ''
$seenProcesses = New-Object 'System.Collections.Generic.HashSet[string]'
$until = (Get-Date).AddMinutes($Minutes)
$maxEvents = 2048
$eventCount = 0

function Write-SafeEvent($Event) {
    $line = $Event | ConvertTo-Json -Compress -Depth 6
    $writer.WriteLine($line)
    [Console]::WriteLine($line)
    $script:eventCount++
}

function Read-UaList {
    $path = Join-Path $ConfigDirectory 'plugins.json'
    $file = Get-Item -LiteralPath $path
    if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -gt 8MB) { throw 'Refuse linked or oversized plugin list.' }
    $document = [IO.File]::ReadAllText($path) | ConvertFrom-Json
    [pscustomobject]@{Entries = @(Get-UaEntries $document); Stamp = $file.LastWriteTimeUtc.ToString('o'); Size = $file.Length}
}

try {
    Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'monitor-start'; until = $until.ToString('o'); output = $output; scope = 'UA installation status and classified process events only'})
    try {
        $null = Register-WmiEvent -Query 'SELECT * FROM Win32_ProcessStartTrace' -SourceIdentifier $source
        $subscribed = $true
        Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'process-monitor'; mode = 'WMI-start-events-plus-poll'})
    } catch {
        Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'process-monitor'; mode = 'poll-only'; reason = 'WMI process event subscription unavailable'})
    }
    while ((Get-Date) -lt $until -and $eventCount -lt $maxEvents) {
        try {
            $status = Read-UaList
            $serialized = ConvertTo-Json -InputObject @($status.Entries) -Compress
            if ($serialized -ne $lastEntries) {
                Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = $(if ($null -eq $lastEntries) {'initial-status'} else {'ua-installation-changed'}); entries = @($status.Entries); listModifiedUtc = $status.Stamp})
                $lastEntries = $serialized
            } elseif ($status.Stamp -ne $lastStamp) {
                Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'plugin-list-written-ua-unchanged'; listModifiedUtc = $status.Stamp})
            }
            $lastStamp = $status.Stamp
        } catch {
            if ($lastStamp -ne 'read-error') {
                Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'plugin-list-unreadable'; reason = 'Missing, invalid, linked, busy or oversized list; not treated as plugin removal'})
                $lastStamp = 'read-error'
            }
        }
        $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'magpie-bun.exe' OR Name = 'bun.exe' OR Name = 'magpie.exe' OR Name = 'magpie-windows-amd64.exe' OR Name = 'npm.exe'" -ErrorAction SilentlyContinue)
        foreach ($process in $processes) {
            $kind = Get-UaCommand $process.CommandLine
            if (!$kind) { continue }
            $identity = [string]$process.ProcessId + ':' + [string]$process.CreationDate
            if (!$seenProcesses.Add($identity)) { continue }
            $parent = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $process.ParentProcessId) -ErrorAction SilentlyContinue
            Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'ua-process-command'; pid = $process.ProcessId; parentPid = $process.ParentProcessId; process = $process.Name; parentProcess = $parent.Name; classification = $kind})
        }
        if ($subscribed) {
            foreach ($event in @(Get-Event -SourceIdentifier $source -ErrorAction SilentlyContinue)) {
                $trace = $event.SourceEventArgs.NewEvent
                if ([string]$trace.ProcessName -match '^(?i:magpie-bun|bun|magpie|magpie-windows-amd64|npm)\.exe$') {
                    $process = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $trace.ProcessID) -ErrorAction SilentlyContinue
                    $kind = if ($process) { Get-UaCommand $process.CommandLine } else { $null }
                    if ($kind) {
                        Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'ua-process-start'; pid = [int]$trace.ProcessID; parentPid = [int]$trace.ParentProcessID; process = [string]$trace.ProcessName; classification = $kind})
                    } elseif (!$process) {
                        Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'short-process-start-unclassified'; pid = [int]$trace.ProcessID; parentPid = [int]$trace.ParentProcessID; process = [string]$trace.ProcessName})
                    }
                }
                Remove-Event -EventIdentifier $event.EventIdentifier -ErrorAction SilentlyContinue
            }
        }
        Start-Sleep -Milliseconds 500
    }
    Write-SafeEvent ([ordered]@{time = (Get-Date).ToString('o'); event = 'monitor-ended'; output = $output})
} finally {
    if ($subscribed) {
        Unregister-Event -SourceIdentifier $source -ErrorAction SilentlyContinue
        Get-Event -SourceIdentifier $source -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue
    }
    $writer.Dispose()
}
