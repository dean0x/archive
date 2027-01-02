# Opens a file with a share mode of Windows, says ready, and waits.
param([string]$File, [string]$Share, [int]$Ms)
$f = [IO.File]::Open($File, 'Open', 'Read', $Share)
[Console]::Out.WriteLine('ready')
Start-Sleep -Milliseconds $Ms
$f.Close()
