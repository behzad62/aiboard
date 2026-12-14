# Opt-in crash recovery exercise; uses the real user's plain-text clipboard only.
# No keyboard or mouse events. Never prints clipboard contents.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
$helper=(Resolve-Path (Join-Path $PSScriptRoot '..\src\desktop-windows.ps1')).Path
$prior=[Windows.Forms.Clipboard]::GetDataObject()
$formats=if($null -eq $prior){@()}else{@($prior.GetFormats($false))}
if(@($formats | Where-Object {$_ -notin @('UnicodeText','Text','OEMText','Locale')}).Count -gt 0){
 Write-Output 'SKIP: existing clipboard is not plain text'; exit 2
}
$hadText=[Windows.Forms.Clipboard]::ContainsText()
$priorText=if($hadText){[Windows.Forms.Clipboard]::GetText()}else{''}
$source=[IO.File]::ReadAllText($helper)
$match=[regex]::Match($source,"(?s)Add-Type -ReferencedAssemblies 'System.Windows.Forms.dll','System.Security.dll' @'\\r?\\n(.*?)\\r?\\n'@".Replace('\\','\'))
if(-not $match.Success){throw 'Cannot locate native clipboard implementation'}
# Fault-inject a separate helper copy; do not modify production code or the journal.
$faultScript=Join-Path ([IO.Path]::GetTempPath()) ('aiboard-clipboard-fault-'+[Guid]::NewGuid().ToString('N')+'.ps1')
$readAnchor='            IntPtr data=GetClipboardData(format);'
if(-not $source.Contains($readAnchor)){throw 'Fault injection anchor missing'}
$faultSource=$source.Replace($readAnchor,'            if(format==LeaseFormat)throw new InvalidOperationException("Fixture marker read failure.");'+[Environment]::NewLine+$readAnchor)
[IO.File]::WriteAllText($faultScript,$faultSource,[Text.UTF8Encoding]::new($false))
$restoreFaultScript=Join-Path ([IO.Path]::GetTempPath()) ('aiboard-clipboard-restore-fault-'+[Guid]::NewGuid().ToString('N')+'.ps1')
$restoreAnchor='lease.RestoreOriginal();lease.DeleteJournal();return "restored";'
if(-not $source.Contains($restoreAnchor)){throw 'Restore fault anchor missing'}
[IO.File]::WriteAllText($restoreFaultScript,$source.Replace($restoreAnchor,'lease.RestoreOriginal();throw new InvalidOperationException("Fixture interruption before journal deletion.");'),[Text.UTF8Encoding]::new($false))
$journal=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ('AIBoard\DesktopRecovery\session-'+(Get-Process -Id $PID).SessionId+'.bin')
$childScript=Join-Path ([IO.Path]::GetTempPath()) ('aiboard-clipboard-fixture-'+[Guid]::NewGuid().ToString('N')+'.ps1')
$childCode=@'
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies 'System.Windows.Forms.dll','System.Security.dll' @"
'@+[Environment]::NewLine+$match.Groups[1].Value+[Environment]::NewLine+@'
"@
$mutex=New-Object Threading.Mutex($false,'Local\AIBoardRunnerDesktopControl-v1')
try{
 if(-not $mutex.WaitOne(5000)){throw 'Test mutex unavailable'}
 $lease=[AIBoardDesktop+ClipboardLease]::Begin('AIBoard disposable recovery fixture')
 [Console]::WriteLine('LEASE_READY')
 [Console]::Out.Flush()
 Start-Sleep -Seconds 30
}finally{if($null -ne $lease){$lease.Dispose()};$mutex.Dispose()}
'@
# The embedded C# has literal dollar-free code; use single-quoted here-string delimiters.
$childCode=$childCode.Replace('@"'+[Environment]::NewLine,"@'"+[Environment]::NewLine).Replace([Environment]::NewLine+'"@',[Environment]::NewLine+"'@")
[IO.File]::WriteAllText($childScript,$childCode,[Text.UTF8Encoding]::new($false))
$proc=$null
try{
 $pi=New-Object Diagnostics.ProcessStartInfo
 $pi.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
 $pi.Arguments='-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "'+$childScript+'"'
 $pi.UseShellExecute=$false;$pi.CreateNoWindow=$true
 $pi.RedirectStandardOutput=$true;$pi.RedirectStandardError=$true
 $proc=[Diagnostics.Process]::Start($pi)
 $ready=$proc.StandardOutput.ReadLineAsync()
 if(-not $ready.Wait(15000) -or $ready.Result -cne 'LEASE_READY'){throw 'Clipboard fixture did not acquire a lease'}
 $proc.Kill()
 if(-not $proc.WaitForExit(5000)){throw 'Fixture termination was not confirmed'}
 $previousPreference=$ErrorActionPreference
 try{
  $ErrorActionPreference='Continue'
  $fault=@(powershell.exe -NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File $faultScript -RecoverClipboard 2>&1)
  $faultExit=$LASTEXITCODE
 }finally{$ErrorActionPreference=$previousPreference}
 if($faultExit -eq 0 -or -not (Test-Path -LiteralPath $journal)){throw 'Unreadable marker must not discard the recovery journal'}
 Write-Output 'Injected marker read failure: encrypted recovery journal retained'
 try{
  $ErrorActionPreference='Continue'
  $restoreFault=@(powershell.exe -NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File $restoreFaultScript -RecoverClipboard 2>&1)
  $restoreFaultExit=$LASTEXITCODE
 }finally{$ErrorActionPreference=$previousPreference}
 if($restoreFaultExit -eq 0 -or -not (Test-Path -LiteralPath $journal)){throw 'Interrupted journal deletion must retain the recovery record'}
 Write-Output 'Interrupted restoration bookkeeping: encrypted recovery journal retained'
 $recovery=@(powershell.exe -NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File $helper -RecoverClipboard)
 if($LASTEXITCODE -ne 0 -or ($recovery -join '') -cne 'restored'){throw 'Independent clipboard recovery was not confirmed'}
 $correct=([Windows.Forms.Clipboard]::ContainsText() -eq $hadText)
 if($hadText){$correct=$correct -and ([Windows.Forms.Clipboard]::GetText() -ceq $priorText)}
 if(-not $correct){throw 'Recovered clipboard does not match original text'}
 Write-Output 'Forced helper termination: original clipboard restored by independent recovery process'
}finally{
 if($null -ne $proc){if(-not $proc.HasExited){$proc.Kill();[void]$proc.WaitForExit(5000)};$proc.Dispose()}
 # The recovery command is idempotent and never overwrites an unmarked clipboard.
 $null=powershell.exe -NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File $helper -RecoverClipboard
 Remove-Item -LiteralPath $childScript,$faultScript,$restoreFaultScript -Force -ErrorAction SilentlyContinue
}
