# Opt-in test for a disposable Windows Sandbox, with a fresh Chromium profile.
param([switch]$IsolatedSandbox)
$ErrorActionPreference='Stop'
if(-not $IsolatedSandbox){throw 'Run this test only in a disposable Windows Sandbox with -IsolatedSandbox'}
$browser=@("$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe", "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object {Test-Path $_} | Select-Object -First 1
if(-not $browser){'SKIP: Chromium/Edge is not installed in this sandbox';exit 2}
$dir=Join-Path $env:TEMP ('aiboard-v5-chromium-'+[Guid]::NewGuid().ToString('N'));[void](New-Item -ItemType Directory $dir)
$title='AIBoard V5 isolated Chromium fixture'
$html='<html><head><title>'+ $title +'</title></head><body><form>'
for($i=0;$i -lt 9;$i++){
 for($j=0;$j -lt 5;$j++){$html+='<button type="button">Sibling '+$i+' '+$j+'</button>'}
 $html+='<section role="group" aria-label="Nested level '+$i+'">'
}
$html+='<textarea autofocus aria-label="Disposable editor" rows="4" cols="60"></textarea>'
for($i=0;$i -lt 9;$i++){$html+='</section>'}
$html+='</form></body></html>'
$page=Join-Path $dir 'fixture.html';[IO.File]::WriteAllText($page,$html)
$helper=(Resolve-Path (Join-Path $PSScriptRoot '..\src\desktop-windows.ps1')).Path
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class BrowserFixture {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
function Invoke-Helper($request){
 $pi=New-Object Diagnostics.ProcessStartInfo
 $pi.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
 $pi.Arguments='-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "'+$helper+'"'
 $pi.UseShellExecute=$false;$pi.CreateNoWindow=$true
 $pi.RedirectStandardInput=$true;$pi.RedirectStandardOutput=$true;$pi.RedirectStandardError=$true
 $pi.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
 $p=[Diagnostics.Process]::Start($pi)
 try{
  $o=$p.StandardOutput.ReadToEndAsync();$e=$p.StandardError.ReadToEndAsync()
  $payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $request -Compress -Depth 8)))
  $requestBytes=[Text.Encoding]::ASCII.GetBytes(($payload)+"`n")
 $inputStream=$p.StandardInput.BaseStream
 $inputStream.Write($requestBytes,0,$requestBytes.Length);$inputStream.Flush();$inputStream.Close()
  if(-not $p.WaitForExit(30000)){$p.Kill();throw 'Helper timed out'}
  if($p.ExitCode -ne 0){throw ($request.operation+': '+$e.GetAwaiter().GetResult())}
  return ($o.GetAwaiter().GetResult() | ConvertFrom-Json)
 }finally{$p.Dispose()}
}
$p=Start-Process -FilePath $browser -ArgumentList ('--user-data-dir="'+$dir+'\profile" --no-first-run --disable-features=msEdgeFirstRunExperience --force-renderer-accessibility --start-maximized --app="'+([Uri]$page).AbsoluteUri+'"') -PassThru
try{
 $target=$null
 for($i=0;$i -lt 100;$i++){
  Start-Sleep -Milliseconds 200
  $p.Refresh()
  if($p.HasExited){throw 'Fresh Chromium browser exited before showing its window'}
  if($p.MainWindowHandle -ne [IntPtr]::Zero -and $p.MainWindowTitle -like "*$title*" -and [BrowserFixture]::GetForegroundWindow() -eq $p.MainWindowHandle){
   $target=@{windowId=$p.MainWindowHandle.ToInt64().ToString();processId=$p.Id};break
  }
 }
 if(-not $target){throw 'Fixture did not become the foreground window'}
 $r=Invoke-Helper @{operation='inspect';target=$target;view='raw';maxDepth=24;maxElements=30}
 $edit=@($r.elements | Where-Object {$_.exactFocus -and $_.capabilities.editable -and $_.elementId})
 if($edit.Count -ne 1){throw 'Focused deep Chromium editor was not found in the bounded tree'}
 'PASS: deep Chromium focused editor found with a 30-element budget'
 $shot=Invoke-Helper @{operation='snapshot';target=$target;view='control';maxDepth=4;maxElements=30;annotated=$false}
 if($shot.operation -ne 'snapshot' -or $shot.image.mimeType -ne 'image/jpeg'){throw 'Chromium snapshot did not return a JPEG'}
 'PASS: Chromium maximized snapshot'
}finally{
 if(-not $p.HasExited){[void]$p.CloseMainWindow();if(-not $p.WaitForExit(10000)){$p.Kill()}}
 $p.Dispose()
}
