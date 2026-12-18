# Non-interactive regression using the exact native helper implementation.
$ErrorActionPreference='Stop'
$path=Join-Path $PSScriptRoot '..\src\desktop-windows.ps1'
$tokens=$null;$errors=$null
[void][System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)
if($errors.Count){throw ($errors | Out-String)}
$code=[regex]::Match([IO.File]::ReadAllText($path),"(?s)Add-Type -ReferencedAssemblies [^\r\n]* @'\r?\n(.*?)\r?\n'@")
if(-not $code.Success){throw 'Native helper source missing'}
Add-Type -ReferencedAssemblies 'System.Windows.Forms.dll','System.Security.dll' -TypeDefinition $code.Groups[1].Value
function Rect($l,$t,$r,$b){
 $x=New-Object 'AIBoardDesktop+Rect';$x.Left=$l;$x.Top=$t;$x.Right=$r;$x.Bottom=$b;return $x
}
function Check($a,$b,$expected){
 $r=[AIBoardDesktop]::IntersectRect($a,$b)
 $got="$($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"
 if($got -ne $expected){throw "Expected $expected but got $got"}
}
Check (Rect -11 -11 3851 2111) (Rect 0 0 3840 2100) '0,0,3840,2100'
Check (Rect -1930 -10 -10 1090) (Rect -1920 0 3840 2160) '-1920,0,-10,1090'
Check (Rect 3700 2050 4100 2300) (Rect -1920 0 3840 2160) '3700,2050,3840,2160'
$r=[AIBoardDesktop]::IntersectRect((Rect 4000 0 4100 100),(Rect 0 0 3840 2160))
if($r.Right -gt $r.Left -and $r.Bottom -gt $r.Top){throw 'Disjoint rectangle unexpectedly visible'}
'PASS: helper compiles, 4K maximized, negative monitor origin, partially visible, disjoint bounds'
