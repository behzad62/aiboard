# Opt-in test: disposable Windows Sandbox with clipboard redirection disabled.
param([switch]$IsolatedSandbox)
$ErrorActionPreference='Stop'
if(-not $IsolatedSandbox -or $env:USERNAME -ne 'WDAGUtilityAccount'){
 throw 'Run only in a disposable Windows Sandbox with -IsolatedSandbox and clipboard redirection disabled.'
}
$helper=(Resolve-Path (Join-Path $PSScriptRoot '..\src\desktop-windows.ps1')).Path
Add-Type -AssemblyName System.Windows.Forms
function Invoke-Helper($req){
 $pi=New-Object Diagnostics.ProcessStartInfo
 $pi.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
 $pi.Arguments='-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "'+$helper+'"'
 $pi.UseShellExecute=$false;$pi.CreateNoWindow=$true
 $pi.RedirectStandardInput=$true;$pi.RedirectStandardOutput=$true;$pi.RedirectStandardError=$true
 $pi.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
 $p=[Diagnostics.Process]::Start($pi)
 try{
  $o=$p.StandardOutput.ReadToEndAsync();$e=$p.StandardError.ReadToEndAsync()
  $encoded=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $req -Compress -Depth 8)))
  $bytes=[Text.Encoding]::ASCII.GetBytes($encoded+[char]10)
  $s=$p.StandardInput.BaseStream;$s.Write($bytes,0,$bytes.Length);$s.Flush();$s.Close()
  if(-not $p.WaitForExit(30000)){$p.Kill();throw 'Helper timeout'}
  if($p.ExitCode -ne 0){throw ($req.operation+': '+$e.GetAwaiter().GetResult())}
  return ($o.GetAwaiter().GetResult()|ConvertFrom-Json)
 }finally{$p.Dispose()}
}
$before=Invoke-Helper @{operation='clipboard_get'}
if($before.format -ne 'empty'){throw 'Refusing to replace a nonempty initial sandbox clipboard'}
$sample='Isolated AIBoard validation '+[char]0x03A9+[char]0x0641
$second='Second isolated clipboard value '+[char]0x03BB
$r=Invoke-Helper @{operation='clipboard_set';expectedSequence=$before.sequence;text=$sample}
$after=Invoke-Helper @{operation='clipboard_get'}
if(-not $r.written -or $after.text -cne $sample -or $after.sequence -ne $r.sequence){
 throw "Clipboard write/readback or sequence differed: reported=$($r.sequence) observed=$($after.sequence)"
}
'PASS: Unicode replacement and matching post-close sequence'
try{
 Invoke-Helper @{operation='clipboard_set';expectedSequence=$before.sequence;text='stale'}|Out-Null
 throw 'Stale set unexpectedly succeeded'
}catch{if($_.Exception.Message -notmatch 'Clipboard changed'){throw}}
$check=Invoke-Helper @{operation='clipboard_get'}
if($check.text -cne $sample -or $check.sequence -ne $after.sequence){throw 'Stale set altered clipboard'}
'PASS: stale sequence refused without mutation'
$r2=Invoke-Helper @{operation='clipboard_set';expectedSequence=$r.sequence;text=$second}
$after2=Invoke-Helper @{operation='clipboard_get'}
if(-not $r2.written -or $after2.text -cne $second -or $after2.sequence -ne $r2.sequence){
 throw 'A second write using the sequence returned by the prior write did not roundtrip'
}
'PASS: subsequent legitimate write with returned sequence'
[Windows.Forms.Clipboard]::Clear()
