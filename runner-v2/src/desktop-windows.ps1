param([switch]$Governed, [switch]$RecoverClipboard)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)

try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -ReferencedAssemblies 'System.Windows.Forms.dll','System.Security.dll' @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class AIBoardDesktop {
    public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr param);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr param);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int max);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int length, out int needed);
    public static bool IsCurrentDesktop(IntPtr input) {
        var current = new StringBuilder(256);
        var target = new StringBuilder(256);
        int needed;
        return GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, current, current.Capacity * 2, out needed)
            && GetUserObjectInformation(input, 2, target, target.Capacity * 2, out needed)
            && String.Equals(current.ToString(), target.ToString(), StringComparison.OrdinalIgnoreCase);
    }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hwnd, int x, int y, int w, int h, bool repaint);
    [StructLayout(LayoutKind.Sequential)] public struct MouseInput {
        public int dx, dy; public uint data, flags, time; public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Sequential)] public struct KeyboardInput {
        public ushort vk, scan; public uint flags, time; public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Explicit)] public struct InputData {
        [FieldOffset(0)] public MouseInput mouse;
        [FieldOffset(0)] public KeyboardInput keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] public struct Input { public uint type; public InputData data; }
    private static Input MousePacket(uint flags, int data) {
        return new Input { type=0, data=new InputData { mouse=new MouseInput { flags=flags, data=unchecked((uint)data) } } };
    }
    private static Input KeyPacket(int vk, bool up) {
        uint extended = (vk >= 0x21 && vk <= 0x28) || vk == 0x2E ? 1u : 0u;
        return new Input { type=1, data=new InputData { keyboard=new KeyboardInput {
            vk=(ushort)vk, flags=extended | (up ? 2u : 0u)
        } } };
    }
    public static bool KeyChord(int vk, int[] modifiers) {
        var packets = new System.Collections.Generic.List<Input>();
        foreach (int modifier in modifiers) packets.Add(KeyPacket(modifier,false));
        packets.Add(KeyPacket(vk,false));
        packets.Add(KeyPacket(vk,true));
        for (int i=modifiers.Length-1;i>=0;i--) packets.Add(KeyPacket(modifiers[i],true));
        uint sent=SendInput((uint)packets.Count,packets.ToArray(),Marshal.SizeOf(typeof(Input)));
        if (sent == packets.Count) return true;
        // Best-effort release only keys whose down packet was accepted but whose up was not.
        var held = new System.Collections.Generic.List<int>();
        for (int i=0;i<sent;i++) {
            var key=packets[i].data.keyboard;
            if ((key.flags & 2u)==0) held.Add(key.vk);
            else held.Remove(key.vk);
        }
        held.Reverse();
        if (held.Count>0) {
            var release=held.ConvertAll(key => KeyPacket(key,true)).ToArray();
            SendInput((uint)release.Length,release,Marshal.SizeOf(typeof(Input)));
        }
        return false;
    }
    [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, Input[] inputs, int size);
    public static bool Mouse(uint flag, int data) {
        var inputs = new Input[] { MousePacket(flag,data) };
        return SendInput(1, inputs, Marshal.SizeOf(typeof(Input))) == 1;
    }
    public static bool Click(uint down, uint up) {
        var inputs = new Input[] {
            MousePacket(down,0),
            MousePacket(up,0),
        };
        uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(Input)));
        if (sent == 1) Mouse(up, 0);
        return sent == 2;
    }
    [StructLayout(LayoutKind.Sequential)] public struct GuiThreadInfo {
        public uint size, flags;
        public IntPtr active, focus, capture, menuOwner, moveSize, caret;
        public Rect caretRect;
    }
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    public static IntPtr FocusedControl(IntPtr target) {
        uint pid;
        uint thread=GetWindowThreadProcessId(target,out pid);
        var info=new GuiThreadInfo { size=(uint)Marshal.SizeOf(typeof(GuiThreadInfo)) };
        if (thread==0 || !GetGUIThreadInfo(thread,ref info) || info.focus==IntPtr.Zero ||
            GetAncestor(info.focus,2)!=target) return IntPtr.Zero;
        return info.focus;
    }
    [DllImport("user32.dll",SetLastError=true)] private static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll",SetLastError=true)] private static extern bool CloseClipboard();
    [DllImport("user32.dll")] private static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll",SetLastError=true)] private static extern bool EmptyClipboard();
    [DllImport("user32.dll",SetLastError=true)] private static extern uint EnumClipboardFormats(uint format);
    [DllImport("user32.dll",SetLastError=true)] private static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll",SetLastError=true)] private static extern IntPtr SetClipboardData(uint format,IntPtr data);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern IntPtr GlobalAlloc(uint flags,UIntPtr bytes);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern IntPtr GlobalFree(IntPtr data);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern IntPtr GlobalLock(IntPtr data);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GlobalUnlock(IntPtr data);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern UIntPtr GlobalSize(IntPtr data);
    [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd,StringBuilder name,int max);
    [DllImport("user32.dll",EntryPoint="GetWindowLongW")] private static extern int GetWindowLong(IntPtr hwnd,int index);
    [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hwnd,uint msg,UIntPtr wParam,StringBuilder lParam,uint flags,uint timeout,out UIntPtr result);
    // Narrow native fallback only for standard, enabled, non-password, writable edit controls.
    public static string ReadNativeEdit(IntPtr hwnd) {
        if(hwnd==IntPtr.Zero || !IsWindow(hwnd) || !IsWindowVisible(hwnd))return null;
        var name=new StringBuilder(256);
        if(GetClassName(hwnd,name,name.Capacity)==0)return null;
        string cls=name.ToString();
        if(!String.Equals(cls,"Edit",StringComparison.OrdinalIgnoreCase) &&
           !cls.StartsWith("WindowsForms10.EDIT.",StringComparison.OrdinalIgnoreCase))return null;
        int style=GetWindowLong(hwnd,-16);
        if((style & (0x20|0x800|0x08000000))!=0)return null; // ES_PASSWORD, ES_READONLY, WS_DISABLED
        var text=new StringBuilder(262146);
        UIntPtr result;
        if(SendMessageTimeout(hwnd,0x000D,new UIntPtr((uint)text.Capacity),text,0x2,250,out result)==IntPtr.Zero ||
           result.ToUInt64()>262144)return null;
        return text.ToString();
    }
    private static bool IsSafeTextFormat(uint id) { return id==1 || id==7 || id==13 || id==16; }
    private const int ClipboardByteLimit=8*1024*1024;
    private static readonly uint LeaseFormat=RegisterClipboardFormat("AIBoard.Desktop.ClipboardLease.v1");
    [DllImport("kernel32.dll")] private static extern uint GetCurrentProcessId();
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool ProcessIdToSessionId(uint processId,out uint sessionId);
    public static uint CurrentSessionId() {
        uint sessionId;
        if(!ProcessIdToSessionId(GetCurrentProcessId(),out sessionId))
            throw new InvalidOperationException("Cannot determine the current Windows session.");
        return sessionId;
    }
    private static string JournalPath() {
        string root=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if(String.IsNullOrEmpty(root)) throw new InvalidOperationException("Local clipboard recovery storage unavailable.");
        return System.IO.Path.Combine(root,"AIBoard","DesktopRecovery","session-"+CurrentSessionId()+".bin");
    }
    // Only ordinary HGLOBAL text formats can be safely restored by this helper.
    public sealed class ClipboardLease : IDisposable {
        private readonly System.Windows.Forms.NativeWindow owner=new System.Windows.Forms.NativeWindow();
        private readonly System.Collections.Generic.Dictionary<uint,byte[]> original =
            new System.Collections.Generic.Dictionary<uint,byte[]>();
        private byte[] token;
        private byte[] expectedTextDigest;
        private bool journalWritten;
        private bool active;
        private ClipboardLease() { owner.CreateHandle(new System.Windows.Forms.CreateParams()); }
        private void Open() {
            for (int i=0;i<10;i++) {
                if (OpenClipboard(owner.Handle)) return;
                System.Threading.Thread.Sleep(20);
            }
            throw new InvalidOperationException("Clipboard is busy; no replacement attempted.");
        }
        private static IntPtr Allocate(byte[] bytes) {
            IntPtr memory=GlobalAlloc(0x42,new UIntPtr((uint)bytes.Length));
            if (memory==IntPtr.Zero) throw new InvalidOperationException("Clipboard memory allocation failed.");
            IntPtr pointer=GlobalLock(memory);
            if(pointer==IntPtr.Zero) { GlobalFree(memory); throw new InvalidOperationException("Clipboard memory lock failed."); }
            try { Marshal.Copy(bytes,0,pointer,bytes.Length); }
            finally { GlobalUnlock(memory); }
            return memory;
        }
        // Must be called while the clipboard is locked. An enumeration failure
        // is not evidence that a format is absent.
        private static System.Collections.Generic.List<uint> CheckedFormats() {
            var formats=new System.Collections.Generic.List<uint>();
            uint format=0;
            while((format=EnumClipboardFormats(format))!=0){
                if(formats.Count>=4096)throw new InvalidOperationException("Clipboard format enumeration exceeded its safe limit.");
                formats.Add(format);
            }
            if(Marshal.GetLastWin32Error()!=0)throw new InvalidOperationException("Clipboard format enumeration failed.");
            return formats;
        }
        private static byte[] ReadFormat(uint format,int max) {
            IntPtr data=GetClipboardData(format);
            if(data==IntPtr.Zero) throw new InvalidOperationException("Clipboard format could not be read.");
            ulong size=GlobalSize(data).ToUInt64();
            if(size==0 || size>(ulong)max) throw new InvalidOperationException("Clipboard format exceeds safe limit.");
            IntPtr ptr=GlobalLock(data);
            if(ptr==IntPtr.Zero) throw new InvalidOperationException("Clipboard data could not be locked.");
            byte[] bytes=new byte[(int)size];
            try { Marshal.Copy(ptr,bytes,0,bytes.Length); }
            finally { GlobalUnlock(data); }
            return bytes;
        }
        private static bool SameBytes(byte[] a,byte[] b) {
            if(a==null || b==null || a.Length!=b.Length) return false;
            for(int i=0;i<a.Length;i++) if(a[i]!=b[i]) return false;
            return true;
        }
        private bool MarkerMatches() {
            if(!CheckedFormats().Contains(LeaseFormat))return false;
            byte[] actual=ReadFormat(LeaseFormat,128);
            if(token==null || actual.Length<token.Length)throw new InvalidOperationException("Clipboard lease marker is malformed.");
            for(int i=0;i<token.Length;i++) if(actual[i]!=token[i]) return false;
            return true;
        }
        private bool ReplacementMatches() {
            if(!MarkerMatches())return false;
            uint format=0;bool hasText=false;
            while((format=EnumClipboardFormats(format))!=0){
                if(format==LeaseFormat)continue;
                if(!IsSafeTextFormat(format))return false;
                if(format==13)hasText=true;
            }
            if(Marshal.GetLastWin32Error()!=0)return false;
            // Marker-only is possible if the owner died between the marker and text writes.
            if(!hasText)return EnumClipboardFormats(0)==LeaseFormat && EnumClipboardFormats(LeaseFormat)==0;
            byte[] actual=ReadFormat(13,ClipboardByteLimit);
            if(actual==null)return false;
            int len=0;
            while(len+1<actual.Length && (actual[len]!=0 || actual[len+1]!=0))len+=2;
            if(len+1>=actual.Length)return false;
            using(var sha=System.Security.Cryptography.SHA256.Create())
                return SameBytes(sha.ComputeHash(actual,0,len+2),expectedTextDigest);
        }
        private void WriteJournal(byte[] replacementText) {
            if(LeaseFormat==0) throw new InvalidOperationException("Clipboard lease format unavailable.");
            token=Guid.NewGuid().ToByteArray();
            using(var sha=System.Security.Cryptography.SHA256.Create())expectedTextDigest=sha.ComputeHash(replacementText);
            byte[] clear;
            using(var mem=new System.IO.MemoryStream()) {
                using(var writer=new System.IO.BinaryWriter(mem,Encoding.UTF8,true)) {
                    writer.Write(2);writer.Write(token);writer.Write(expectedTextDigest);writer.Write(original.Count);
                    foreach(var item in original){writer.Write(item.Key);writer.Write(item.Value.Length);writer.Write(item.Value);}
                }
                clear=mem.ToArray();
            }
            try {
                byte[] cipher=System.Security.Cryptography.ProtectedData.Protect(clear,null,System.Security.Cryptography.DataProtectionScope.CurrentUser);
                string path=JournalPath();
                System.IO.Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path));
                // Publish the encrypted journal atomically before touching the clipboard.
                // A crash during file creation leaves only an encrypted temp file, not a corrupt active lease.
                string temporary=path+"."+Guid.NewGuid().ToString("N")+".tmp";
                try {
                using(var f=new System.IO.FileStream(temporary,System.IO.FileMode.CreateNew,System.IO.FileAccess.Write,System.IO.FileShare.None)){
                    f.Write(cipher,0,cipher.Length);f.Flush(true);
                }
                System.IO.File.Move(temporary,path);
                journalWritten=true;
                }finally{if(System.IO.File.Exists(temporary))System.IO.File.Delete(temporary);}
            } finally {Array.Clear(clear,0,clear.Length);}
        }
        private void ReadJournal() {
            string path=JournalPath();
            var info=new System.IO.FileInfo(path);
            if(info.Length<=0 || info.Length>ClipboardByteLimit+65536) throw new InvalidOperationException("Clipboard recovery record is invalid.");
            byte[] clear=System.Security.Cryptography.ProtectedData.Unprotect(System.IO.File.ReadAllBytes(path),null,System.Security.Cryptography.DataProtectionScope.CurrentUser);
            try {
                using(var mem=new System.IO.MemoryStream(clear))
                using(var reader=new System.IO.BinaryReader(mem)) {
                                        if(reader.ReadInt32()!=2)throw new InvalidOperationException("Unsupported clipboard recovery record.");
                    token=reader.ReadBytes(16);expectedTextDigest=reader.ReadBytes(32);
                    int count=reader.ReadInt32(),total=0;
                    if(token.Length!=16 || expectedTextDigest.Length!=32 || count<0 || count>4)throw new InvalidOperationException("Invalid clipboard recovery record.");
                    for(int i=0;i<count;i++){
                        uint id=reader.ReadUInt32();int length=reader.ReadInt32();
                        if(!IsSafeTextFormat(id)||length<=0||length>ClipboardByteLimit-total)
                            throw new InvalidOperationException("Invalid clipboard recovery format.");
                        var bytes=reader.ReadBytes(length);
                        if(bytes.Length!=length)throw new InvalidOperationException("Incomplete clipboard recovery record.");
                        original.Add(id,bytes);total+=length;
                    }
                    if(mem.Position!=mem.Length)throw new InvalidOperationException("Unexpected clipboard recovery data.");
                }
                journalWritten=true;
            } finally {Array.Clear(clear,0,clear.Length);}
        }
        private static string RestoreFlagPath(){return JournalPath()+".restoring";}
        private void MarkRestoring() {
            // Persist the exact lease identity before the destructive restore begins.
            if(System.IO.File.Exists(RestoreFlagPath())){
                if(!SameBytes(System.IO.File.ReadAllBytes(RestoreFlagPath()),token))
                    throw new InvalidOperationException("Clipboard recovery state is inconsistent.");
                return;
            }
            using(var file=new System.IO.FileStream(RestoreFlagPath(),System.IO.FileMode.CreateNew,System.IO.FileAccess.Write,System.IO.FileShare.None)){
                file.Write(token,0,token.Length);file.Flush(true);
            }
        }
        private bool OriginalMatches() {
            uint format=0;int found=0;
            while((format=EnumClipboardFormats(format))!=0){
                if(!IsSafeTextFormat(format))return false;
                byte[] expected;
                if(original.TryGetValue(format,out expected)){
                    if(!SameBytes(expected,ReadFormat(format,ClipboardByteLimit)))return false;
                    found++;
                }
            }
            return Marshal.GetLastWin32Error()==0 && found==original.Count &&
                (original.Count!=0 || EnumClipboardFormats(0)==0);
        }
        private void RestoreOriginal() {
            MarkRestoring();
            Replace(original);
            // If replacement throws, retain both the encrypted snapshot and the restore flag.
        }
        private void DeleteJournal() {
                        if(journalWritten){
                System.IO.File.Delete(JournalPath());journalWritten=false;
                if(System.IO.File.Exists(RestoreFlagPath()))System.IO.File.Delete(RestoreFlagPath());
            }
        }
        // Recover only our uniquely marked clipboard, never overwrite unrelated user clipboard data.
        // If a crash occurs between EmptyClipboard and publishing the marker, retain the encrypted
        // journal and report uncertainty rather than guessing that an empty clipboard is ours.
        public static string Recover() {
                        if(!System.IO.File.Exists(JournalPath())){
                if(System.IO.File.Exists(RestoreFlagPath()))System.IO.File.Delete(RestoreFlagPath());
                return "no_journal";
            }
            using(var lease=new ClipboardLease()) {
                lease.ReadJournal();
                lease.Open();
                try {
                    if(lease.ReplacementMatches()){
                        lease.RestoreOriginal();lease.DeleteJournal();return "restored";
                    }
                    if(lease.MarkerMatches())return "recovery_uncertain";
                    if(System.IO.File.Exists(RestoreFlagPath())){
                        // Never discard the backup after an interrupted restore unless
                        // every saved format is demonstrably present and unchanged.
                        if(lease.OriginalMatches()){lease.DeleteJournal();return "restored";}
                        return "recovery_uncertain";
                    }
                    if(CheckedFormats().Count==0 && lease.original.Count>0) return "recovery_uncertain";
                    // A matching original or an unrelated replacement needs no restoration.
                    lease.DeleteJournal();return "changed_externally";
                } finally {CloseClipboard();}
            }
        }
        private void Snapshot() {
            var formats=new System.Collections.Generic.List<uint>();
            uint format=0;
            while ((format=EnumClipboardFormats(format))!=0) {
                if(!IsSafeTextFormat(format))
                    throw new InvalidOperationException("Clipboard contains non-plain-text data; refusing to replace it.");
                formats.Add(format);
            }
            if (Marshal.GetLastWin32Error()!=0)
                throw new InvalidOperationException("Could not enumerate clipboard formats safely.");
            if(formats.Count>0 && !formats.Contains(13) && !formats.Contains(1) && !formats.Contains(7))
                throw new InvalidOperationException("Clipboard does not contain ordinary text; refusing to replace it.");
            int total=0;
            foreach(uint item in formats) {
                IntPtr data=GetClipboardData(item);
                if(data==IntPtr.Zero) throw new InvalidOperationException("Existing clipboard data cannot be read safely.");
                ulong size=GlobalSize(data).ToUInt64();
                if(size==0 || size>(ulong)(ClipboardByteLimit-total))
                    throw new InvalidOperationException("Existing clipboard exceeds the safe snapshot limit.");
                IntPtr ptr=GlobalLock(data);
                if(ptr==IntPtr.Zero) throw new InvalidOperationException("Existing clipboard data could not be locked.");
                byte[] bytes=new byte[(int)size];
                try { Marshal.Copy(ptr,bytes,0,bytes.Length); }
                finally { GlobalUnlock(data); }
                original.Add(item,bytes);
                total+=bytes.Length;
            }
        }
        private static void Replace(System.Collections.Generic.Dictionary<uint,byte[]> formats) {
            var buffers=new System.Collections.Generic.Dictionary<uint,IntPtr>();
            try {
                // Allocate everything before clearing the current clipboard.
                foreach(var item in formats) buffers.Add(item.Key,Allocate(item.Value));
                if(!EmptyClipboard()) throw new InvalidOperationException("Windows refused to clear the clipboard.");
                                var keys=new System.Collections.Generic.List<uint>(buffers.Keys);
                if(keys.Remove(LeaseFormat))keys.Insert(0,LeaseFormat);
                foreach(uint format in keys) {
                    IntPtr memory=buffers[format];
                    if(SetClipboardData(format,memory)==IntPtr.Zero)
                        throw new InvalidOperationException("Windows refused a clipboard format.");
                    buffers.Remove(format); // Windows owns the successful allocation.
                }
            } finally { foreach(IntPtr memory in buffers.Values) GlobalFree(memory); }
        }
        public static ClipboardLease Begin(string text) {
            string recovered=Recover();
            if(recovered=="recovery_uncertain")throw new InvalidOperationException("Previous clipboard recovery is unresolved; paste refused.");
            var lease=new ClipboardLease();
            try {
                lease.Open();
                try {
                    lease.Snapshot();
                    var replacement=new System.Collections.Generic.Dictionary<uint,byte[]>();
                    byte[] replacementText=Encoding.Unicode.GetBytes(text+"\0");
                    lease.WriteJournal(replacementText);
                    replacement.Add(LeaseFormat,lease.token);
                    replacement.Add(13,replacementText);
                    try { Replace(replacement); }
                    catch {
                        // If our clear succeeded, try to restore the snapshot while still holding the lock.
                                                if(GetClipboardOwner()==lease.owner.Handle) {lease.RestoreOriginal();lease.DeleteJournal();}
                        throw;
                    }
                    lease.active=true;
                    // The marker is stable across Windows synthesized text-format sequence changes.
                } finally { CloseClipboard(); }
                return lease;
            } catch { lease.Dispose(); throw; }
        }
        public bool IsOwned() {
            if(!active || GetClipboardOwner()!=owner.Handle) return false;
            Open();
            try {return GetClipboardOwner()==owner.Handle && ReplacementMatches();}
            finally {CloseClipboard();}
        }
        public string Restore() {
            if(!active) return "restore_failed";
            try {
                Open();
                try {
                    // The sequence/owner comparison and replacement are inside one Win32 clipboard lock.
                                        if(!ReplacementMatches()){
                        if(MarkerMatches())return "restore_failed";
                        DeleteJournal();return "changed_externally";
                    }
                    RestoreOriginal();
                    DeleteJournal();
                    return "restored";
                } finally { CloseClipboard(); }
            } catch { return "restore_failed"; }
            finally { active=false; }
        }
        public void Dispose() {
            if(active) Restore();
            owner.DestroyHandle();
        }
    }
    public static bool AnyModifierHeld() {
        foreach (int key in new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, 0x01, 0x02, 0x04 }) {
            if ((GetAsyncKeyState(key) & 0x8000) != 0) return true;
        }
        return false;
    }
}
'@
    function Fail([string]$message) { throw [InvalidOperationException]::new($message) }
    function Request-Permit {
        if ($Governed) {
            [Console]::WriteLine('AIBOARD_EFFECT')
            [Console]::Out.Flush()
            if ([Console]::ReadLine() -cne 'ALLOW') { Fail 'Desktop effect authorization was withdrawn.' }
        }
    }
    function Read-FocusedEdit([IntPtr]$nativeFocus) {
        $native=[AIBoardDesktop]::ReadNativeEdit($nativeFocus)
        if($null -ne $native){return @{id=('native:'+ $nativeFocus.ToInt64());value=$native}}
        # Read only the focused edit's value, never return it to the caller or logs.
        try {
            $element=[Windows.Automation.AutomationElement]::FocusedElement
            if ($null -eq $element -or $element.Current.IsPassword -or -not $element.Current.IsEnabled -or
                $element.Current.ControlType -ne [Windows.Automation.ControlType]::Edit) { return $null }
            $pattern=$null
            if($element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)){
                if($pattern.Current.IsReadOnly){return $null}
                $value=[string]$pattern.Current.Value
            } else {
                $pattern=$null
                if(-not $element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$pattern)){return $null}
                # TextPattern does not guarantee editability. Require explicit read-only attribute false.
                $readOnly=$pattern.DocumentRange.GetAttributeValue([Windows.Automation.TextPattern]::IsReadOnlyAttribute)
                if($readOnly -isnot [bool] -or $readOnly){return $null}
                $value=[string]$pattern.DocumentRange.GetText(262145)
            }
            if($value.Length -gt 262144){return $null}
            $id=$element.GetRuntimeId()
            if($null -eq $id -or $id.Length -eq 0){return $null}
            return @{id=($id -join ',');value=$value}
        } catch {return $null}
    }
    function Normalize-EditText([string]$text) { return $text.Replace([string][char]13+[char]10,[string][char]10).Replace([string][char]13,[string][char]10) }
    function Assert-Desktop {
        if (-not [Environment]::UserInteractive -or [AIBoardDesktop]::CurrentSessionId() -eq 0) {
            Fail 'Desktop control requires an interactive Windows session.'
        }
        $desktop = [AIBoardDesktop]::OpenInputDesktop(0, $false, 1)
        if ($desktop -eq [IntPtr]::Zero) { Fail 'The interactive desktop is inaccessible.' }
        try {
            if (-not [AIBoardDesktop]::IsCurrentDesktop($desktop)) { Fail 'The interactive desktop is locked or has changed.' }
        } finally { [void][AIBoardDesktop]::CloseDesktop($desktop) }
    }
    function Get-Target($target) {
        $h = [IntPtr]([long]::Parse([string]$target.windowId, [Globalization.CultureInfo]::InvariantCulture))
        [uint32]$owner = 0
        if (-not [AIBoardDesktop]::IsWindow($h) -or -not [AIBoardDesktop]::IsWindowVisible($h) -or
            [AIBoardDesktop]::GetWindowThreadProcessId($h, [ref]$owner) -eq 0 -or $owner -ne [uint32]$target.processId) {
            Fail 'The target window no longer matches its observed identity.'
        }
        return $h
    }
    function Assert-Foreground($target) {
        Assert-Desktop
        $h = Get-Target $target
        if ([AIBoardDesktop]::GetForegroundWindow() -ne $h) { Fail 'Target is not the foreground window. No further input was sent.' }
        if ([AIBoardDesktop]::AnyModifierHeld()) { Fail 'A keyboard modifier or mouse button is held. No further input was sent.' }
    }

    function Assert-Point($target, [int]$x, [int]$y) {
        Assert-Foreground $target
        $h = Get-Target $target
        $point = New-Object AIBoardDesktop+Point
        $point.X=$x; $point.Y=$y
        $hit=[AIBoardDesktop]::WindowFromPoint($point)
        if ($hit -eq [IntPtr]::Zero -or [AIBoardDesktop]::GetAncestor($hit,2) -ne $h) {
            Fail 'Point is outside the visible target window or covered by another window.'
        }
    }
    function Move-Point($target, [int]$x, [int]$y) {
        Assert-Point $target $x $y
        Request-Permit
        Assert-Point $target $x $y
        if (-not [AIBoardDesktop]::SetCursorPos($x,$y)) { Fail 'Windows refused cursor movement.' }
        $actual=New-Object AIBoardDesktop+Point
        if (-not [AIBoardDesktop]::GetCursorPos([ref]$actual) -or $actual.X -ne $x -or $actual.Y -ne $y) {
            Fail 'Cursor did not reach the requested point.'
        }
        Assert-Point $target $x $y
    }
    Assert-Desktop
    [void][AIBoardDesktop]::SetProcessDpiAwarenessContext([IntPtr](-4))
    if ([AIBoardDesktop]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) {
        Fail 'Windows could not enable native desktop pixel coordinates.'
    }
    # Serialize independent helper processes on the same interactive session.
    $mutex = New-Object Threading.Mutex($false, 'Local\AIBoardRunnerDesktopControl-v1')
    $locked = $false
    try {
        try { $locked = $mutex.WaitOne(5000) }
        catch [Threading.AbandonedMutexException] { $locked = $true }
        if (-not $locked) { Fail 'Another desktop operation is in progress.' }
        Assert-Desktop
        if($RecoverClipboard){
            $recovery=[AIBoardDesktop+ClipboardLease]::Recover()
            [Console]::WriteLine($recovery)
            if($recovery -eq 'recovery_uncertain'){exit 3}
            exit 0
        }
        if ($Governed) { [Console]::WriteLine('AIBOARD_READY'); [Console]::Out.Flush() }
    $encoded = [Console]::ReadLine()
    if ([string]::IsNullOrWhiteSpace($encoded) -or $encoded.Length -gt 2200000) { exit 64 }
    $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
        Assert-Desktop
        switch ($request.operation) {
            'windows_list' {
                Request-Permit
                Assert-Desktop
                $windows = New-Object 'Collections.Generic.List[object]'
                $foreground = [AIBoardDesktop]::GetForegroundWindow()
                $callback = [AIBoardDesktop+EnumWindowsProc]{
                    param([IntPtr]$h, [IntPtr]$unused)
                    if ([AIBoardDesktop]::IsWindowVisible($h)) {
                        $title = New-Object Text.StringBuilder 4096
                        [void][AIBoardDesktop]::GetWindowText($h, $title, $title.Capacity)
                        [uint32]$owner = 0
                        if ($title.Length -gt 0 -and [AIBoardDesktop]::GetWindowThreadProcessId($h, [ref]$owner) -ne 0) {
                            $windows.Add(@{windowId=$h.ToInt64().ToString(); processId=$owner; title=$title.ToString(); foreground=($h -eq $foreground)})
                        }
                    }
                    return $true
                }
                if (-not [AIBoardDesktop]::EnumWindows($callback, [IntPtr]::Zero)) { Fail 'Windows could not enumerate the desktop.' }
                $result = @{operation='windows_list'; windows=@($windows.ToArray())}
            }
            'window_focus' {
                $h = Get-Target $request.target
                Request-Permit
                Assert-Desktop
                $h=Get-Target $request.target
                if ([AIBoardDesktop]::IsIconic($h)) { [void][AIBoardDesktop]::ShowWindowAsync($h, 9) }
                if ([AIBoardDesktop]::GetForegroundWindow() -ne $h) { [void][AIBoardDesktop]::SetForegroundWindow($h) }
                for ($i=0; $i -lt 10 -and [AIBoardDesktop]::GetForegroundWindow() -ne $h; $i++) { Start-Sleep -Milliseconds 50 }
                Assert-Foreground $request.target
                $result = @{operation='window_focus'; focused=$true}
            }
            'click' {
                $x=[int]$request.x; $y=[int]$request.y
                Move-Point $request.target $x $y
                switch ($request.button) {
                    'left' { $down=2; $up=4 }
                    'right' { $down=8; $up=16 }
                    'middle' { $down=32; $up=64 }
                    default { Fail 'Unknown mouse button.' }
                }
                for ($i=0; $i -lt [int]$request.count; $i++) {
                    Request-Permit
                    Assert-Point $request.target $x $y
                    $actual=New-Object AIBoardDesktop+Point
                    if (-not [AIBoardDesktop]::GetCursorPos([ref]$actual) -or $actual.X -ne $x -or $actual.Y -ne $y) { Fail 'Cursor moved before click.' }
                    if (-not [AIBoardDesktop]::Click($down,$up)) { Fail 'Windows did not accept the complete click.' }
                    if ($i+1 -lt [int]$request.count) { Start-Sleep -Milliseconds 60 }
                }
                $result=@{operation='click';dispatched=$true;count=[int]$request.count}
            }
            'scroll' {
                $x=[int]$request.x; $y=[int]$request.y
                Move-Point $request.target $x $y
                $flag=if($request.axis -eq 'horizontal'){0x1000}else{0x0800}
                Request-Permit
                Assert-Point $request.target $x $y
                $actual=New-Object AIBoardDesktop+Point
                if(-not [AIBoardDesktop]::GetCursorPos([ref]$actual) -or $actual.X -ne $x -or $actual.Y -ne $y){Fail 'Cursor moved before scroll.'}
                if (-not [AIBoardDesktop]::Mouse($flag,([int]$request.steps*120))) { Fail 'Windows refused scroll input.' }
                $result=@{operation='scroll';dispatched=$true}
            }
            'keypress' {
                Assert-Foreground $request.target
                $key=[string]$request.key
                $mapping=@{Enter=0x0D; Escape=0x1B; Tab=0x09; Backspace=0x08; Delete=0x2E;
                    Home=0x24; End=0x23; PageUp=0x21; PageDown=0x22; Left=0x25; Right=0x27;
                    Up=0x26; Down=0x28; Space=0x20}
                if ($mapping.ContainsKey($key)) {$vk=[int]$mapping[$key]}
                elseif($key -cmatch '^F([1-9]|1[0-2])$'){$vk=0x70+[int]$key.Substring(1)-1}
                elseif($key -cmatch '^[A-Z0-9]$'){$vk=[int][char]$key}
                else {Fail 'Unsupported key.'}
                $mods=New-Object 'Collections.Generic.List[int]'
                foreach($modifier in $request.modifiers){
                    switch($modifier){'Control'{$mods.Add(0x11)} 'Alt'{$mods.Add(0x12)} 'Shift'{$mods.Add(0x10)} default{Fail 'Unknown modifier.'}}
                }
                Assert-Foreground $request.target
                Request-Permit
                Assert-Foreground $request.target
                if(-not [AIBoardDesktop]::KeyChord($vk,$mods.ToArray())){Fail 'Windows did not accept the complete keyboard chord.'}
                $result=@{operation='keypress';dispatched=$true}
            }
            'window_resize' {
                Request-Permit
                Assert-Foreground $request.target
                $h=Get-Target $request.target
                if ($request.mode -eq 'maximize') {
                    [void][AIBoardDesktop]::ShowWindowAsync($h,3)
                } elseif ($request.mode -eq 'bounds') {
                    if ([AIBoardDesktop]::IsZoomed($h)) { Fail 'Restore a maximized window before requesting explicit bounds.' }
                    if (-not [AIBoardDesktop]::MoveWindow($h,[int]$request.x,[int]$request.y,[int]$request.width,[int]$request.height,$true)) { Fail 'Windows refused the requested bounds.' }
                } else { Fail 'Unknown resize mode.' }
                Start-Sleep -Milliseconds 150
                $h=Get-Target $request.target
                $rect=New-Object AIBoardDesktop+Rect
                if(-not [AIBoardDesktop]::GetWindowRect($h,[ref]$rect)){Fail 'Could not read actual window bounds.'}
                $result=@{operation='window_resize';maximized=[AIBoardDesktop]::IsZoomed($h);bounds=@{
                    x=$rect.Left;y=$rect.Top;width=($rect.Right-$rect.Left);height=($rect.Bottom-$rect.Top)}}
            }
            'inspect' {
                Request-Permit
                $h=Get-Target $request.target
                if ([AIBoardDesktop]::GetForegroundWindow() -ne $h) { Fail 'Target must be foreground for inspection.' }
                Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
                $root=[Windows.Automation.AutomationElement]::FromHandle($h)
                $walker=[Windows.Automation.TreeWalker]::ControlViewWalker
                $elements=New-Object 'Collections.Generic.List[object]'
                $queue=New-Object 'Collections.Generic.Queue[object]'
                $queue.Enqueue(@{node=$root;parent=$null;depth=0})
                $truncated=$false
                while($queue.Count -gt 0 -and $elements.Count -lt [int]$request.maxElements) {
                    if([AIBoardDesktop]::GetForegroundWindow() -ne $h){Fail 'Foreground changed during inspection.'}
                    $item=$queue.Dequeue()
                    $node=$item.node
                    $current=$node.Current
                    $bounds=$null
                    $rect=$current.BoundingRectangle
                    if(-not $rect.IsEmpty -and -not [double]::IsInfinity($rect.X) -and -not [double]::IsInfinity($rect.Y) -and -not [double]::IsInfinity($rect.Width) -and -not [double]::IsInfinity($rect.Height)){
                        $bounds=@{x=[int][Math]::Round($rect.X);y=[int][Math]::Round($rect.Y);width=[int][Math]::Round($rect.Width);height=[int][Math]::Round($rect.Height)}
                    }
                    # Do not query ValuePattern, TextPattern or password values.
                    $name=if($current.IsPassword){'[password field]'}else{[string]$current.Name}
                    if($name.Length -gt 512){$name=$name.Substring(0,512);$truncated=$true}
                    $index=$elements.Count
                    $elements.Add(@{index=$index;parent=$item.parent;depth=$item.depth;name=$name;
                        controlType=[string]$current.ControlType.ProgrammaticName;enabled=[bool]$current.IsEnabled;
                        focused=[bool]$current.HasKeyboardFocus;offscreen=[bool]$current.IsOffscreen;bounds=$bounds})
                    $child=$walker.GetFirstChild($node)
                    if($item.depth -ge [int]$request.maxDepth){
                        if($null -ne $child){$truncated=$true}
                        continue
                    }
                    while($null -ne $child){
                        if($elements.Count+$queue.Count -ge [int]$request.maxElements){$truncated=$true;break}
                        $queue.Enqueue(@{node=$child;parent=$index;depth=$item.depth+1})
                        $child=$walker.GetNextSibling($child)
                    }
                }
                if($queue.Count -gt 0){$truncated=$true}
                if([AIBoardDesktop]::GetForegroundWindow() -ne $h){Fail 'Foreground changed during inspection.'}
                $result=@{operation='inspect';truncated=$truncated;elements=@($elements.ToArray())}
            }
            'paste_text' {
                Assert-Foreground $request.target
                $h=Get-Target $request.target
                $focused=[AIBoardDesktop]::FocusedControl($h)
                if($focused -eq [IntPtr]::Zero){Fail 'The foreground window has no confirmed focused control.'}
                $before=$null
                if($request.submit -eq $true){
                    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
                    $before=$null
                for($attempt=0;$attempt -lt 4;$attempt++){
                    Assert-Foreground $request.target
                    if([AIBoardDesktop]::FocusedControl($h) -ne $focused){Fail 'Focused control changed before verification.'}
                    $before=Read-FocusedEdit $focused
                    if($null -ne $before){break}
                    Start-Sleep -Milliseconds 100
                }
                    if($null -eq $before -or $before.value.Length -ne 0){
                        Fail 'Automatic submission requires an empty editable control with readable content. Paste without submission, verify insertion, then send Enter separately.'
                    }
                }
                $lease=$null
                $clipboardStatus='restore_failed'
                $submitted=$false
                try {
                    Assert-Foreground $request.target
                    Request-Permit
                    Assert-Foreground $request.target
                    if([AIBoardDesktop]::FocusedControl($h) -ne $focused){Fail 'Focused control changed before clipboard replacement.'}
                    $lease=[AIBoardDesktop+ClipboardLease]::Begin([string]$request.text)
                    Assert-Foreground $request.target
                    if([AIBoardDesktop]::FocusedControl($h) -ne $focused){Fail 'Focused control changed before paste.'}
                    if(-not $lease.IsOwned()){Fail 'Clipboard changed before paste.'}
                    Request-Permit
                    Assert-Foreground $request.target
                    if([AIBoardDesktop]::FocusedControl($h) -ne $focused -or -not $lease.IsOwned()){Fail 'Target or clipboard changed before paste.'}
                    if(-not [AIBoardDesktop]::KeyChord(0x56,[int[]]@(0x11))){Fail 'Windows did not accept the complete paste chord.'}
                    # Applications consume asynchronous keyboard events. Only submit on verified readback.
                    Start-Sleep -Milliseconds 250
                    if($request.submit -eq $true){
                        $expected=Normalize-EditText ([string]$request.text)
                        $confirmed=$false
                        for($attempt=0;$attempt -lt 8;$attempt++){
                            Assert-Foreground $request.target
                            if([AIBoardDesktop]::FocusedControl($h) -ne $focused -or -not $lease.IsOwned()){Fail 'Target or clipboard changed; submission withheld.'}
                            $after=Read-FocusedEdit $focused
                            if($null -ne $after -and [string]::Equals($after.id,$before.id,[StringComparison]::Ordinal) -and [string]::Equals((Normalize-EditText $after.value),$expected,[StringComparison]::Ordinal)){$confirmed=$true;break}
                            Start-Sleep -Milliseconds 100
                        }
                        if(-not $confirmed){Fail 'Paste was dispatched but exact insertion could not be verified; submission withheld.'}
                        Request-Permit
                        Assert-Foreground $request.target
                        $after=Read-FocusedEdit $focused
                        if([AIBoardDesktop]::FocusedControl($h) -ne $focused -or -not $lease.IsOwned() -or
                           $null -eq $after -or -not [string]::Equals($after.id,$before.id,[StringComparison]::Ordinal) -or -not [string]::Equals((Normalize-EditText $after.value),$expected,[StringComparison]::Ordinal)){
                            Fail 'Target content changed; submission withheld.'
                        }
                        if(-not [AIBoardDesktop]::KeyChord(0x0D,[int[]]@())){Fail 'Windows did not accept the complete submit key.'}
                        $submitted=$true
                    }
                } finally {
                    if($null -ne $lease){
                        $clipboardStatus=$lease.Restore()
                        $lease.Dispose()
                    }
                }
                $result = @{operation='paste_text'; dispatched=$true; submitted=$submitted; clipboard=$clipboardStatus}
            }
            default { Fail 'Unknown desktop operation.' }
        }
        [Console]::WriteLine(($result | ConvertTo-Json -Depth 6 -Compress))
    } finally {
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
} catch {
    $reason = if ($_.Exception -is [InvalidOperationException]) { $_.Exception.Message } else { 'Desktop helper failed. Any dispatched input may be unknown.' }
    [Console]::Error.WriteLine('AIBOARD_DESKTOP: ' + $reason)
    exit 1
}
