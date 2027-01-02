# Makes an account with no administrator right on this test machine and runs other-account.mjs with it.
param([string]$Scripts, [string]$Base)
$ErrorActionPreference = 'Stop'
$bytes = [byte[]]::new(18); [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$word = 'Aa1!' + [Convert]::ToBase64String($bytes)
New-LocalUser -Name probeuser -Password (ConvertTo-SecureString $word -AsPlainText -Force) | Out-Null
Add-LocalGroupMember -SID 'S-1-5-32-545' -Member probeuser -ErrorAction SilentlyContinue
$work = 'C:\probe'
New-Item -ItemType Directory $work -Force | Out-Null
secedit /export /cfg $work\sec.inf /areas USER_RIGHTS > $null
$sid = (Get-LocalUser probeuser).SID.Value
$text = Get-Content $work\sec.inf
if ($text -match '^SeBatchLogonRight') { $text = $text -replace '^(SeBatchLogonRight.*)$', "`$1,*$sid" } else { $text = $text -replace '^\[Privilege Rights\]$', "[Privilege Rights]`r`nSeBatchLogonRight = *$sid" }
Set-Content $work\sec.inf $text -Encoding Unicode
secedit /configure /db $work\sec.sdb /cfg $work\sec.inf /areas USER_RIGHTS > $null
icacls $work /grant "*${sid}:(OI)(CI)M" /q > $null
Copy-Item $Scripts\other-account.mjs,$Scripts\other-rights.mjs $work\
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute $node -Argument "$work\other-account.mjs $Base $work\out.txt $([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)" -WorkingDirectory $work
$rights = New-ScheduledTaskAction -Execute $node -Argument "$work\other-rights.mjs C:\cases $work\out.txt" -WorkingDirectory $work
Register-ScheduledTask -TaskName probe -Action $action,$rights -User "$env:COMPUTERNAME\probeuser" -Password $word | Out-Null
Start-ScheduledTask -TaskName probe
foreach ($i in 1..30) { Start-Sleep 2; if ((Test-Path $work\out.txt) -and (Select-String -Quiet -Path $work\out.txt -Pattern '^all')) { break } }
if (Test-Path $work\out.txt) { Get-Content $work\out.txt } else { "CASE other account: the task wrote nothing, result $((Get-ScheduledTaskInfo probe).LastTaskResult)" }
