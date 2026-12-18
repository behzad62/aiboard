# Opt-in Windows V4 acceptance. Only a disposable foreground window is captured.
# Clipboard content is never printed; this fixture never intentionally replaces user data.
param([int]$TimeoutSeconds=45)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class EfficiencyFixture {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
 [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
}
'@
[void][EfficiencyFixture]::SetProcessDpiAwarenessContext([IntPtr](-4))
if([EfficiencyFixture]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero){throw 'Fixture DPI setup failed'}
$helper=(Resolve-Path (Join-Path $PSScriptRoot '..\src\desktop-windows.ps1')).Path
$form=New-Object Windows.Forms.Form
$form.Text='AIBoard V4 disposable snapshot fixture'
$form.Width=680;$form.Height=360;$form.TopMost=$true
$editor=New-Object Windows.Forms.TextBox
$editor.Location=[Drawing.Point]::new(40,45);$editor.Size=[Drawing.Size]::new(320,100)
$editor.Multiline=$true;$editor.Text='Disposable fixture text'
$button=New-Object Windows.Forms.Button
$button.Text='Fixture button';$button.Location=[Drawing.Point]::new(390,180);$button.Size=[Drawing.Size]::new(150,42)
$form.Controls.Add($editor);$form.Controls.Add($button)
$script:phase=0;$script:proc=$null;$script:failed=$false;$script:clipSequence=$null
$script:outcomes=New-Object 'Collections.Generic.List[string]'
$script:start=[DateTime]::UtcNow
$timer=New-Object Windows.Forms.Timer
$timer.Interval=200
function Start-Helper($request) {
 $pi=New-Object Diagnostics.ProcessStartInfo
 $pi.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
 $pi.Arguments='-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "'+$helper+'"'
 $pi.UseShellExecute=$false;$pi.CreateNoWindow=$true
 $pi.RedirectStandardInput=$true;$pi.RedirectStandardOutput=$true;$pi.RedirectStandardError=$true
 $pi.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
 $script:proc=[Diagnostics.Process]::Start($pi)
 $script:stdoutTask=$script:proc.StandardOutput.ReadToEndAsync()
 $script:stderrTask=$script:proc.StandardError.ReadToEndAsync()
 $json=ConvertTo-Json $request -Compress -Depth 7
 $requestBytes=[Text.Encoding]::ASCII.GetBytes(([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))+"`n")
 $inputStream=$script:proc.StandardInput.BaseStream
 $inputStream.Write($requestBytes,0,$requestBytes.Length);$inputStream.Flush();$inputStream.Close()
}
$timer.Add_Tick({
 try {
  if(([DateTime]::UtcNow-$script:start).TotalSeconds -gt $TimeoutSeconds){throw 'Fixture timed out'}
  if($null -eq $script:proc){
   if($script:phase -le 1 -and [EfficiencyFixture]::GetForegroundWindow() -ne $form.Handle){return}
   $target=@{windowId=$form.Handle.ToInt64().ToString();processId=$PID}
   switch($script:phase){
    0 {$request=@{operation='snapshot';target=$target;view='raw';maxDepth=4;maxElements=30;annotated=$true}}
    1 {$form.WindowState=[Windows.Forms.FormWindowState]::Maximized;$request=@{operation='snapshot';target=$target;view='control';maxDepth=4;maxElements=30;annotated=$false}}
    2 {$request=@{operation='clipboard_get'}}
    3 {
     $script:clipSequence=[EfficiencyFixture]::GetClipboardSequenceNumber()
     $stale=[uint32]($script:clipSequence -bxor [uint32]::MaxValue)
     $request=@{operation='clipboard_set';expectedSequence=$stale;text='AIBoard stale fixture; must never be written'}
    }
   }
   Start-Helper $request
   return
  }
  if(-not $script:proc.HasExited){return}
  $stdout=$script:stdoutTask.GetAwaiter().GetResult();$stderr=$script:stderrTask.GetAwaiter().GetResult()
  $exitCode=$script:proc.ExitCode;$script:proc.Dispose();$script:proc=$null
  if($script:phase -le 1 -and [EfficiencyFixture]::GetForegroundWindow() -ne $form.Handle){throw 'Fixture lost foreground'}
  if($script:phase -eq 3){
   if($exitCode -eq 0){throw 'Stale clipboard replacement was accepted'}
   if([EfficiencyFixture]::GetClipboardSequenceNumber() -ne $script:clipSequence){throw 'Clipboard changed externally during stale-write test; result inconclusive'}
   if($stderr -notmatch 'Clipboard changed|Previous clipboard recovery'){throw 'Clipboard refusal was not the expected sequence/recovery guard'}
   $script:outcomes.Add('Stale clipboard replacement rejected; sequence unchanged')
  }else{
   if($exitCode -ne 0){throw "Helper failed in phase $($script:phase): $stderr"}
   $r=$stdout | ConvertFrom-Json
   if($script:phase -le 1){
    if($r.operation -ne 'snapshot' -or $r.image.mimeType -ne 'image/jpeg' -or $r.elements.Count -lt 2){throw 'Snapshot metadata incomplete'}
    $data=[Convert]::FromBase64String($r.image.data)
    if($data.Length -gt 110000){throw 'Snapshot exceeded bounded byte limit'}
    $stream=New-Object IO.MemoryStream(,$data)
    $im=$null
    try{
     $im=[Drawing.Image]::FromStream($stream)
     if($im.Width -ne $r.image.width -or $im.Height -ne $r.image.height){throw 'Image dimensions mismatch'}
    }finally{if($im){$im.Dispose()};$stream.Dispose()}
    if($script:phase -eq 0){
     if(-not $r.image.annotated -or $r.image.markers.Count -lt 1){throw 'Annotated snapshot has no markers'}
     foreach($index in $r.image.markers){
      $el=@($r.elements | Where-Object {$_.index -eq $index -and $_.elementId})
      if($el.Count -ne 1){throw 'Marker does not identify a unique accessibility element'}
     }
    }elseif($r.image.annotated -or $r.image.markers.Count -ne 0){throw 'Plain snapshot unexpectedly annotated'}
    $visible=[Windows.Forms.SystemInformation]::VirtualScreen
    $source=$r.image.source
    if($source.x -lt $visible.Left -or $source.y -lt $visible.Top -or ($source.x+$source.width) -gt $visible.Right -or ($source.y+$source.height) -gt $visible.Bottom){throw "Capture source extends outside the visible desktop"}
    $script:outcomes.Add("Snapshot annotated=$($r.image.annotated); JPEG $($r.image.width)x$($r.image.height); elements=$($r.elements.Count); markers=$($r.image.markers.Count); bytes=$($data.Length)")
   }else{
    if($r.operation -ne 'clipboard_get' -or $r.format -notin @('text','empty','unsupported')){throw 'Clipboard observation malformed'}
    if(($r.format -eq 'text') -ne ($null -ne $r.text)){throw 'Clipboard format/text mismatch'}
    $script:outcomes.Add("Clipboard observation passed (format=$($r.format); contents not logged)")
   }
  }
  $script:phase++
  if($script:phase -gt 3){$timer.Stop();$form.Close()}
 }catch{
  $script:failed=$true;$script:outcomes.Add($_.Exception.Message);$timer.Stop();$form.Close()
 }
})
$form.Add_Shown({$editor.Focus();$timer.Start()})
try{[void]$form.ShowDialog()}finally{
 $timer.Stop();$timer.Dispose()
 if($null -ne $script:proc){if(-not $script:proc.HasExited){$script:proc.Kill();$script:proc.WaitForExit()};$script:proc.Dispose()}
 $form.Dispose()
}
$script:outcomes | Write-Output
if($script:failed -or $script:phase -le 3){exit 1}
