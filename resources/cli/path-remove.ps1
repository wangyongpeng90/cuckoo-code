param([Parameter(Mandatory=$true)][string]$Dir)
$key = 'HKCU:\Environment'
$cur = (Get-ItemProperty -Path $key -Name Path -ErrorAction SilentlyContinue).Path
if (-not $cur) { Write-Output 'absent'; exit 0 }
$parts = @($cur -split ';' | Where-Object { $_ -ne '' })
$target = $Dir.TrimEnd('\\')
$keep = @($parts | Where-Object { $_.TrimEnd('\\') -ne $target })
if ($keep.Count -eq $parts.Count) { Write-Output 'absent'; exit 0 }
$next = ($keep -join ';')
New-ItemProperty -Path $key -Name Path -Value $next -PropertyType ExpandString -Force | Out-Null
Write-Output 'removed'
