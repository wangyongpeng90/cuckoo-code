param([Parameter(Mandatory=$true)][string]$Dir)
$key = 'HKCU:\Environment'
$cur = (Get-ItemProperty -Path $key -Name Path -ErrorAction SilentlyContinue).Path
if (-not $cur) { $cur = '' }
$parts = @($cur -split ';' | Where-Object { $_ -ne '' })
$target = $Dir.TrimEnd('\\')
$norm = @($parts | ForEach-Object { $_.TrimEnd('\\') })
if ($norm -contains $target) { Write-Output 'exists'; exit 0 }
$next = (($parts + $Dir) -join ';')
New-ItemProperty -Path $key -Name Path -Value $next -PropertyType ExpandString -Force | Out-Null
$sig = '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
try {
  $t = Add-Type -MemberDefinition $sig -Name 'EnvBroadcast' -Namespace 'CuckooCli' -PassThru
  $r = [UIntPtr]::Zero
  $t::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r) | Out-Null
} catch { }
Write-Output 'added'
