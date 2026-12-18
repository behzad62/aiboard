# Windows-only, opt-in live desktop test. Uses a disposable WinForms editor;
# aborts before input unless that exact fixture is foreground.
param([int]$TimeoutSeconds=90)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DesktopFixture {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
 [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(uint pid);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h,uint msg,IntPtr w,IntPtr l);
 public static int FirstLine(IntPtr h){return SendMessage(h,0x00CE,IntPtr.Zero,IntPtr.Zero).ToInt32();}
 [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
}
'@
$script:helper=(Resolve-Path (Join-Path $PSScriptRoot '..\src\desktop-windows.ps1')).Path
[void][DesktopFixture]::SetProcessDpiAwarenessContext([IntPtr](-4))
if([DesktopFixture]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero){throw "Fixture DPI setup failed"}
$script:form=New-Object Windows.Forms.Form
$form.Text='AIBoard disposable desktop test (no production app input)'
$form.Width=700; $form.Height=400; $form.TopMost=$true; $form.KeyPreview=$true
$script:editor=New-Object Windows.Forms.TextBox
$editor.Multiline=$true; $editor.AcceptsReturn=$true; $editor.AcceptsTab=$true; $editor.Dock='Fill'
$editor.ScrollBars='Vertical'
$form.Controls.Add($editor)
$script:sample='First line'+[Environment]::NewLine+[char]9+'{ second line }'+[Environment]::NewLine+[char]0x0633+[char]0x0644+[char]0x0627+[char]0x0645
$script:pasteSkipped=$false; $script:submissions=0; $script:shortcutCount=0; $script:phase=0; $script:proc=$null; $script:failed=$false
$script:outcomes=New-Object 'Collections.Generic.List[string]'
$form.Add_KeyDown({param($sender,$e) if($e.KeyCode -eq [Windows.Forms.Keys]::Enter -and $e.Modifiers -eq [Windows.Forms.Keys]::None){$script:submissions++; $e.SuppressKeyPress=$true}; if($e.KeyCode -eq [Windows.Forms.Keys]::A -and $e.Control){$script:shortcutCount++;$script:editor.SelectAll();$e.SuppressKeyPress=$true}})
$script:timer=New-Object Windows.Forms.Timer
$timer.Interval=250
$script:start=[DateTime]::UtcNow
$script:initialSequence=[uint32]0
$script:priorText=$null
$script:priorHadText=$false
$script:scrollBefore=0
$script:otherForm=$null
$script:elementId=$null;$script:passwordBox=$null;$script:passwordCanary="AIBoard-private-fixture-only"
function Assert-FixtureForeground {
 if([DesktopFixture]::GetForegroundWindow() -ne $script:form.Handle){throw 'Fixture is not foreground; no further input sent'}
}
function Start-Helper($request) {
 $json=ConvertTo-Json $request -Compress -Depth 6
 $payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
 $pi=New-Object Diagnostics.ProcessStartInfo
 $pi.FileName="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
 $pi.Arguments='-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "'+$script:helper+'"'
 $pi.UseShellExecute=$false; $pi.CreateNoWindow=$true
 $pi.RedirectStandardInput=$true; $pi.RedirectStandardOutput=$true; $pi.RedirectStandardError=$true
 $pi.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
 $script:proc=[Diagnostics.Process]::Start($pi)
 if($script:phase -in @(1,6)){
  # Explicit test-only foreground permission from the fixture's current foreground window.
  if(-not [DesktopFixture]::AllowSetForegroundWindow([uint32]$script:proc.Id)){
   $script:outcomes.Add('OS did not grant foreground permission; exercising ordinary focus behavior')
  }
 }
 $requestBytes=[Text.Encoding]::ASCII.GetBytes(($payload)+"`n")
 $inputStream=$script:proc.StandardInput.BaseStream
 $inputStream.Write($requestBytes,0,$requestBytes.Length);$inputStream.Flush();$inputStream.Close()
}
$timer.Add_Tick({
 try {
  if(([DateTime]::UtcNow-$script:start).TotalSeconds -gt $TimeoutSeconds){throw 'Fixture timeout'}
  if($null -eq $script:proc){
   # Respect the foreground lock. Do not force input to the user's current application.
   if([DesktopFixture]::GetForegroundWindow() -ne $script:form.Handle){return}
   $script:editor.Focus()
   if($script:phase -eq 0){
    $script:initialSequence=[DesktopFixture]::GetClipboardSequenceNumber()
    $script:priorHadText=[Windows.Forms.Clipboard]::ContainsText()
    if($script:priorHadText){$script:priorText=[Windows.Forms.Clipboard]::GetText()}
   }
   if($script:phase -eq 0){
    $clip=[Windows.Forms.Clipboard]::GetDataObject()
    $formats=if($null -eq $clip){@()}else{@($clip.GetFormats($false))}
    if(@($formats | Where-Object {$_ -notin @('UnicodeText','Text','OEMText','Locale')}).Count -gt 0){
     $script:outcomes.Add('Paste skipped: existing clipboard has non-plain-text formats; preserved without modification')
     $script:pasteSkipped=$true
     $script:phase=2
     $script:editor.Text=$script:sample
    }
   }
   $target=@{windowId=$script:form.Handle.ToInt64().ToString();processId=$PID}
   switch($script:phase){
    0 {$script:editor.Clear();$request=@{operation='paste_text';target=$target;text=$script:sample;submit=$false}}
    1 {
     $script:editor.Clear()
     $script:otherForm=New-Object Windows.Forms.Form
     $script:otherForm.Text='AIBoard disposable atomic-paste focus distractor'
     $script:otherForm.Width=300;$script:otherForm.Height=180;$script:otherForm.TopMost=$true
     $script:otherForm.Show();$script:otherForm.Activate()
     [void][DesktopFixture]::SetForegroundWindow($script:otherForm.Handle)
     if([DesktopFixture]::GetForegroundWindow() -ne $script:otherForm.Handle){throw 'Atomic paste focus fixture did not become foreground'}
     $request=@{operation='paste_text';target=$target;text=$script:sample;focus=$true;submit=$true}
    }
    2 {$request=@{operation='keypress';target=$target;key='A';modifiers=@('Control')}}
    3 {
      $point=$script:editor.PointToScreen([Drawing.Point]::new(20,20))
      $request=@{operation='click';target=$target;x=$point.X;y=$point.Y;button='left';count=1}
    }
    4 {
      $script:editor.Text=((1..150 | ForEach-Object {"Fixture line $_"}) -join [Environment]::NewLine)
      $script:editor.SelectionStart=0
      $script:editor.ScrollToCaret()
      $script:scrollBefore=[DesktopFixture]::FirstLine($script:editor.Handle)
      $point=$script:editor.PointToScreen([Drawing.Point]::new(20,20))
      $request=@{operation='scroll';target=$target;x=$point.X;y=$point.Y;axis='vertical';steps=-1}
    }
    5 {$request=@{operation='window_resize';target=$target;mode='bounds';x=$script:form.Left;y=$script:form.Top;width=720;height=420}}
    6 {
      $script:otherForm=New-Object Windows.Forms.Form
      $script:otherForm.Text='AIBoard disposable second focus fixture'
      $script:otherForm.Width=300;$script:otherForm.Height=180;$script:otherForm.TopMost=$true
      $script:otherForm.Show();$script:otherForm.Activate()
      [void][DesktopFixture]::SetForegroundWindow($script:otherForm.Handle)
      if([DesktopFixture]::GetForegroundWindow() -ne $script:otherForm.Handle){throw 'Second fixture did not become foreground'}
      $request=@{operation='window_focus';target=$target}
    }
    7 {$request=@{operation='inspect';target=$target;view='control';maxDepth=4;maxElements=50}}
    8 {$request=@{operation='inspect';target=$target;view='raw';maxDepth=4;maxElements=1}}
    9 {$request=@{operation='inspect';target=$target;view='raw';maxDepth=4;maxElements=50}}
    10 {$script:editor.SelectAll();$request=@{operation='click';target=$target;elementId=$script:elementId;button='left';count=1}}
    11 {$script:editor.SelectAll();$request=@{operation='click';target=$target;elementId=('raw:'+'0'*64);button='left';count=1}}
    12 {$script:editor.Enabled=$false;$request=@{operation='click';target=$target;elementId=$script:elementId;button='left';count=1}}
    13 {
      $script:editor.Enabled=$true
      $script:passwordBox=New-Object Windows.Forms.TextBox
      $script:passwordBox.UseSystemPasswordChar=$true
      $script:passwordBox.Text=$script:passwordCanary
      $script:passwordBox.Dock='Top'
      $script:form.Controls.Add($script:passwordBox)
      $script:passwordBox.BringToFront();$script:passwordBox.Focus()
      $request=@{operation='inspect';target=$target;view='raw';maxDepth=4;maxElements=50}
    }
   }
   Start-Helper $request
   return
  }
  if(-not $script:proc.HasExited){return}
  $stdout=$script:proc.StandardOutput.ReadToEnd();$stderr=$script:proc.StandardError.ReadToEnd()
  if($script:phase -in @(11,12)){
    Assert-FixtureForeground
    if($script:proc.ExitCode -eq 0){throw 'Stale or disabled element click did not fail closed'}
    if($script:phase -eq 11 -and $script:editor.SelectionLength -ne $script:editor.TextLength){throw 'Unknown identity changed selection'}
    $script:outcomes.Add("unknown/disabled element identity rejected: phase=$($script:phase)")
    $script:proc.Dispose();$script:proc=$null;$script:phase++;return
  }
  if($script:proc.ExitCode -ne 0){throw ('Helper failed: '+$stderr)}
  $result=$stdout | ConvertFrom-Json
  Assert-FixtureForeground
  if($script:phase -le 1){
   $exact=$script:editor.Text -ceq $script:sample
   $countCorrect=$script:submissions -eq $script:phase
   $clipboardCorrect=([Windows.Forms.Clipboard]::ContainsText() -eq $script:priorHadText)
   if($script:priorHadText){$clipboardCorrect=$clipboardCorrect -and ([Windows.Forms.Clipboard]::GetText() -ceq $script:priorText)}
   $script:outcomes.Add("paste submit=$($script:phase -eq 1); exactText=$exact; submissionCount=$script:submissions; clipboardRestored=$clipboardCorrect; reported=$($result.clipboard)")
   if(-not $exact -or -not $countCorrect -or -not $clipboardCorrect -or $result.clipboard -ne 'restored' -or $result.submitted -ne ($script:phase -eq 1)){throw 'Paste assertion failed'}
   if($script:phase -eq 1){$script:otherForm.Close();$script:otherForm.Dispose();$script:otherForm=$null;$script:outcomes.Add('Atomic paste restored target focus from second fixture')}
  } elseif($script:phase -eq 2){
   $selected=($script:editor.SelectionLength -eq $script:editor.TextLength) -and ($script:shortcutCount -eq 1)
   $script:outcomes.Add("keypress Control+A selected all=$selected")
   if(-not $selected){throw 'Keypress assertion failed'}
  } elseif($script:phase -eq 3){
   $selected=$script:editor.SelectionLength -eq 0
   $script:outcomes.Add("click cleared selection=$selected")
   if(-not $selected){throw 'Click assertion failed'}
  } elseif($script:phase -eq 4){
   $after=[DesktopFixture]::FirstLine($script:editor.Handle)
   $script:outcomes.Add("scroll dispatched=$($result.dispatched); firstVisibleLine before=$script:scrollBefore after=$after")
   if(-not $result.dispatched -or $after -le $script:scrollBefore){throw 'Scroll did not change visible content'}
  } elseif($script:phase -eq 5){
   $script:outcomes.Add("resize actual=$($result.bounds.width)x$($result.bounds.height)")
   if($result.bounds.width -ne 720 -or $result.bounds.height -ne 420){throw 'Resize assertion failed'}
  } elseif($script:phase -eq 6){
   $script:outcomes.Add("focus activated from second fixture=$($result.focused)")
   if($null -ne $script:otherForm){$script:otherForm.Close();$script:otherForm.Dispose();$script:otherForm=$null}
   if(-not $result.focused){throw 'Focus assertion failed'}
  } elseif($script:phase -in @(7,9)){
   $ed=@($result.elements | Where-Object {$_.nativeEditKind -eq 'editable' -and $_.nativeFocused -and $_.exactFocus -and $_.capabilities.editable -and $_.elementId})
   if($result.nativeFocus.editKind -ne 'editable' -or $ed.Count -ne 1){throw 'Native fallback or exact focus assertion failed'}
   if($ed[0].name -ne "[edit control]"){throw "Edit content must not be returned as Name"};if($script:phase -eq 9){$script:elementId=$ed[0].elementId}
   $script:outcomes.Add("inspect view=$($result.view); editable=true; exactFocus=true")
  } elseif($script:phase -eq 8){
   if($result.view -ne 'raw' -or -not $result.truncated -or $result.elements.Count -ne 1){throw 'Bounded raw view assertion failed'}
   $script:outcomes.Add('raw tree maxElements=1 correctly reports truncation')
  } elseif($script:phase -eq 10){
   if(-not $result.dispatched -or $script:editor.SelectionLength -ne 0){throw 'Element click assertion failed'}
   $script:outcomes.Add('element click resolved the observed raw identity and cleared selection')
  } elseif($script:phase -eq 13){
   if($result.nativeFocus.editKind -ne 'password' -or $stdout.Contains($script:passwordCanary)){throw 'Password classification or redaction failed'}
   $password=@($result.elements | Where-Object {$_.nativeEditKind -eq 'password' -and $_.nativeFocused -and $_.name -eq '[password field]' -and -not $_.capabilities.editable})
   if($password.Count -ne 1){throw 'Password element metadata was not redacted'}
   $script:outcomes.Add('password metadata redacted; no password contents returned')
  }
  $script:proc.Dispose();$script:proc=$null;$script:phase++
  if($script:phase -eq 14){$script:timer.Stop();$script:form.Close()}
 } catch {
  $script:outcomes.Add($_.Exception.Message);$script:failed=$true
  $script:timer.Stop();$script:form.Close()
 }
})
$form.Add_Shown({
 $script:form.Activate()
 [void][DesktopFixture]::SetForegroundWindow($script:form.Handle)
 $script:editor.Focus()
 $script:timer.Start()
})
[void]$form.ShowDialog()
$timer.Dispose();if($null -ne $script:otherForm){$script:otherForm.Close();$script:otherForm.Dispose()};$form.Dispose()
if($script:phase -lt 14){$script:failed=$true}
$script:outcomes | Write-Output
if($script:failed){exit 1}
if($script:pasteSkipped){exit 2} # Incomplete, not a passing acceptance run.
