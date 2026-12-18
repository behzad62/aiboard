# Opt-in Windows-only acceptance. Input is confined to a disposable foreground WinForms fixture.
param([int]$TimeoutSeconds=75)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class InteractionFixture {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
 [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h,uint msg,IntPtr w,IntPtr l);
 public static int FirstLine(IntPtr h){return SendMessage(h,0x00CE,IntPtr.Zero,IntPtr.Zero).ToInt32();}
}
'@
[void][InteractionFixture]::SetProcessDpiAwarenessContext([IntPtr](-4))
if([InteractionFixture]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero){throw 'Fixture DPI setup failed'}
$helper=(Resolve-Path (Join-Path $PSScriptRoot '..\src\desktop-windows.ps1')).Path
# Regression for normalized coordinates on very large virtual desktops. Compile the exact helper
# encoder, rather than a second implementation of the formula.
$source=[regex]::Match([IO.File]::ReadAllText($helper),"(?s)private static int AbsoluteAxis\(.*?\r?\n    \}").Value
if(-not $source){throw 'Could not locate the native coordinate encoder'}
Add-Type -TypeDefinition ("using System; public static class AxisProof {"+$source+" public static long Verify(){long n=0; foreach(int s in new int[]{1,2,3,1920,3840,32767,32768,32769,40000,65535,65536}) for(int p=0;p<s;p++){int a=AbsoluteAxis(p,s); if(((long)a*s)/65536!=p)throw new Exception(); n++;}return n;} }")
Write-Output "Exact normalized coordinate roundtrips: $([AxisProof]::Verify())"
$form=New-Object Windows.Forms.Form
$form.Text='AIBoard V3 disposable interaction fixture'
$form.Width=720;$form.Height=420;$form.TopMost=$true;$form.KeyPreview=$true
$panel=New-Object Windows.Forms.Panel
$panel.Dock='Right';$panel.Width=280;$panel.BackColor=[Drawing.Color]::LightBlue
$editor=New-Object Windows.Forms.TextBox
$editor.Multiline=$true;$editor.Dock='Fill';$editor.ScrollBars='Vertical'
$editor.Text=(@(1..100 | ForEach-Object {"Fixture line $_"}) -join [Environment]::NewLine)
$form.Controls.Add($editor);$form.Controls.Add($panel)
$script:down=0;$script:up=0;$script:motion=0;$script:keys=0
$panel.Add_MouseDown({param($s,$e) if($e.Button -eq [Windows.Forms.MouseButtons]::Left){$script:down++}})
$panel.Add_MouseUp({param($s,$e) if($e.Button -eq [Windows.Forms.MouseButtons]::Left){$script:up++}})
$panel.Add_MouseMove({param($s,$e) if($e.Button -eq [Windows.Forms.MouseButtons]::Left){$script:motion++}})
$form.Add_KeyDown({param($s,$e) if($e.KeyCode -eq [Windows.Forms.Keys]::F13){$script:keys++;$e.SuppressKeyPress=$true}})
$script:phase=0;$script:proc=$null;$script:failed=$false;$script:elementId=$null
$script:before=0;$script:outcomes=New-Object 'Collections.Generic.List[string]'
$script:start=[DateTime]::UtcNow
$timer=New-Object Windows.Forms.Timer
$timer.Interval=200
function Assert-Fixture {
 if([InteractionFixture]::GetForegroundWindow() -ne $form.Handle){throw 'Disposable fixture is not foreground; no further input sent'}
}
function Start-Helper($request) {
 $pi=New-Object Diagnostics.ProcessStartInfo
 $pi.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
 $pi.Arguments='-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "'+$helper+'"'
 $pi.UseShellExecute=$false;$pi.CreateNoWindow=$true
 $pi.RedirectStandardInput=$true;$pi.RedirectStandardOutput=$true;$pi.RedirectStandardError=$true
 $pi.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
 $script:proc=[Diagnostics.Process]::Start($pi)
 # Read asynchronously to avoid pipe deadlock on an accessibility result.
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
   if([InteractionFixture]::GetForegroundWindow() -ne $form.Handle){return}
   $target=@{windowId=$form.Handle.ToInt64().ToString();processId=$PID}
   $a=$panel.PointToScreen([Drawing.Point]::new(35,60))
   $b=$panel.PointToScreen([Drawing.Point]::new(165,160))
   switch($script:phase){
    0 {$request=@{operation='move';target=$target;x=$a.X;y=$a.Y}}
    1 {$request=@{operation='drag';target=$target;from=@{x=$a.X;y=$a.Y};to=@{x=$b.X;y=$b.Y}}}
    2 {$request=@{operation='wait_for';target=$target;condition='active_window';timeoutMs=3000;view='control'}}
    3 {$request=@{operation='wait_for';target=$target;condition='text_exists';selector=@{name=$form.Text};timeoutMs=4000;view='control'}}
    4 {$editor.Focus();$request=@{operation='wait_for';target=$target;condition='focused_element';selector=@{name='[edit control]'};timeoutMs=4000;view='raw'}}
    5 {$request=@{operation='wait_for';target=$target;condition='element_enabled';selector=@{name=$form.Text};timeoutMs=4000;view='control'}}
    6 {$request=@{operation='wait_for';target=$target;condition='text_exists';selector=@{name='Not present fixture label'};timeoutMs=500;view='raw'}}
    7 {$editor.Focus();$editor.Select(0,0);[void][InteractionFixture]::SendMessage($editor.Handle,0x115,[IntPtr]6,[IntPtr]::Zero);$script:before=[InteractionFixture]::FirstLine($editor.Handle);if($script:before -ne 0){throw "Fixture did not start at first line"};$request=@{operation='inspect';target=$target;view='raw';maxDepth=4;maxElements=30}}
    8 {$request=@{operation='scroll';target=$target;elementId=$script:elementId;axis='vertical';steps=-3}}
    9 {$request=@{operation='inspect';target=$target;view='raw';maxDepth=4;maxElements=30}}
    10 {$request=@{operation='move';target=$target;elementId=$script:elementId}}
    11 {$editor.Focus();$request=@{operation='keypress';target=$target;key='F13';modifiers=@()}}
    12 {$request=@{operation='drag';target=$target;from=@{x=$a.X;y=$a.Y};to=@{x=($form.Right+20);y=$a.Y}}}
   }
   Start-Helper $request
   return
  }
  if(-not $script:proc.HasExited){return}
  $stdout=$script:stdoutTask.GetAwaiter().GetResult();$stderr=$script:stderrTask.GetAwaiter().GetResult()
  $exitCode=$script:proc.ExitCode;$script:proc.Dispose();$script:proc=$null
  Assert-Fixture
  if($script:phase -eq 12){
   if($exitCode -eq 0 -or $script:down -ne 1 -or $script:up -ne 1){throw 'Outside-window drag did not fail closed'}
   $script:outcomes.Add('outside-window drag refused without another mouse down')
  }else{
   if($exitCode -ne 0){throw "Helper failed in phase $($script:phase): $stderr"}
   $r=$stdout | ConvertFrom-Json
   switch($script:phase){
    0 {
     $p=[Windows.Forms.Cursor]::Position;$a=$panel.PointToScreen([Drawing.Point]::new(35,60))
     if(-not $r.dispatched -or $p.X -ne $a.X -or $p.Y -ne $a.Y -or $script:down -ne 0){throw 'Hover did not move without clicking'}
     $script:outcomes.Add('coordinate hover reached target with zero mouse-down events')
    }
    1 {
     if(-not $r.dispatched -or $script:down -ne 1 -or $script:up -ne 1 -or $script:motion -lt 1 -or ([InteractionFixture]::GetAsyncKeyState(1) -band 0x8000)){throw "Drag event mismatch down=$script:down up=$script:up motion=$script:motion"}
     $script:outcomes.Add("drag: one down, $script:motion motion events, one up; button released")
    }
    {$_ -in @(2,3,4,5)} {
     if(-not $r.matched -or $r.timedOut){throw "Wait did not match phase $($script:phase)"}
     $script:outcomes.Add("wait matched phase=$($script:phase) elapsedMs=$($r.elapsedMs)")
    }
    6 {
     if($r.matched -or -not $r.timedOut -or $r.elapsedMs -lt 500){throw 'Missing-label wait did not time out'}
     $script:outcomes.Add("missing accessible name timed out; elapsedMs=$($r.elapsedMs)")
    }
    {$_ -in @(7,9)} {
     $matches=@($r.elements | Where-Object {$_.nativeEditKind -eq 'editable' -and $_.elementId})
     if($matches.Count -ne 1){throw 'Could not obtain unique editor identity'}
     $script:elementId=$matches[0].elementId
    }
    8 {
     $after=[InteractionFixture]::FirstLine($editor.Handle)
     if(-not $r.dispatched -or $after -le $script:before){throw "Element scroll did not advance: $script:before -> $after"}
     $script:outcomes.Add("element scroll: $script:before -> $after")
    }
    10 {
     $p=[Windows.Forms.Cursor]::Position
     if(-not $r.dispatched -or -not $editor.RectangleToScreen($editor.ClientRectangle).Contains($p)){throw 'Element move did not reach editor'}
     $script:outcomes.Add('element hover reached editor')
    }
    11 {
     if(-not $r.dispatched -or $script:keys -ne 1){throw 'F13 not received by fixture'}
     $script:outcomes.Add('F13 keyboard event received exactly once')
    }
   }
  }
  $script:phase++
  if($script:phase -gt 12){$timer.Stop();$form.Close()}
 }catch{
  $script:failed=$true;$script:outcomes.Add($_.Exception.Message);$timer.Stop();$form.Close()
 }
})
$form.Add_Shown({$editor.Focus();$timer.Start()})
try {[void]$form.ShowDialog()} finally {
 $timer.Stop();$timer.Dispose()
 if($null -ne $script:proc){if(-not $script:proc.HasExited){$script:proc.Kill();$script:proc.WaitForExit()};$script:proc.Dispose()}
 $form.Dispose()
}
$script:outcomes | Write-Output
if($script:failed -or $script:phase -le 12){exit 1}
