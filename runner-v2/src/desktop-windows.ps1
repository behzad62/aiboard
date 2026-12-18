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
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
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
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out Rect rect, int size);
    public static bool GetVisibleWindowRect(IntPtr hwnd, out Rect rect) {
        // Extended frame bounds exclude invisible resize borders and use physical pixels.
        if (DwmGetWindowAttribute(hwnd, 9, out rect, Marshal.SizeOf(typeof(Rect))) == 0 &&
            rect.Right > rect.Left && rect.Bottom > rect.Top) return true;
        return GetWindowRect(hwnd, out rect);
    }
    public static Rect IntersectRect(Rect a, Rect b) {
        return new Rect { Left = Math.Max(a.Left,b.Left), Top = Math.Max(a.Top,b.Top),
            Right = Math.Min(a.Right,b.Right), Bottom = Math.Min(a.Bottom,b.Bottom) };
    }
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
        uint extended = ((vk >= 0x21 && vk <= 0x28) || vk == 0x2C || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x6F || vk == 0x90) ? 1u : 0u;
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
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    private static int AbsoluteAxis(int relative, int size) {
        // Pick an integer in the normalized interval that decodes to the validated pixel.
        // Round the interval boundaries up before choosing its center.
        if(size<1 || size>65536 || relative<0 || relative>=size)throw new ArgumentOutOfRangeException("relative");
        long lo=((long)relative*65536+size-1)/size;
        long hi=(((long)relative+1)*65536+size-1)/size-1;
        int encoded=(int)((lo+hi)/2);
        if(encoded<0 || encoded>65535 || ((long)encoded*size)/65536!=relative)
            throw new InvalidOperationException("Drag point is not exactly representable.");
        return encoded;
    }
    private static Input AbsoluteMove(int x, int y, int left, int top, int width, int height) {
        int ax=AbsoluteAxis(x-left,width);
        int ay=AbsoluteAxis(y-top,height);
        return new Input { type=0, data=new InputData { mouse=new MouseInput {
            dx=ax,dy=ay,flags=0x8000u|0x4000u|0x2000u|1u } } };
    }
    private static bool InRoot(IntPtr root, int x, int y) {
        IntPtr hit=WindowFromPoint(new Point { X=x,Y=y });
        return hit!=IntPtr.Zero && GetAncestor(hit,2)==root;
    }
    // Single SendInput batch contains down, bounded path and up. There is no remotely held drag state.
    // 0 = refused before dispatch; 1 = accepted; -1 = partial/unknown, release attempted.
    public static int Drag(IntPtr root, uint expectedPid, int x0, int y0, int x1, int y1) {
        double distance=Math.Sqrt((double)(x1-x0)*(x1-x0)+(double)(y1-y0)*(y1-y0));
        if(distance<8 || distance>2000)return 0;
        int left=GetSystemMetrics(76), top=GetSystemMetrics(77), width=GetSystemMetrics(78), height=GetSystemMetrics(79);
        if(width<=0 || height<=0 || width>65536 || height>65536)return 0;
        if(x0<left || x0>=left+width || x1<left || x1>=left+width || y0<top || y0>=top+height || y1<top || y1>=top+height)return 0;
        int samples=Math.Max(Math.Abs(x1-x0),Math.Abs(y1-y0));
        // Validate every raster step, not merely the two endpoints. Refuse covered/outside paths.
        for(int i=0;i<=samples;i++) {
            int x=x0+(int)Math.Round((double)(x1-x0)*i/samples);
            int y=y0+(int)Math.Round((double)(y1-y0)*i/samples);
            if(!InRoot(root,x,y))return 0;
        }
        var packets=new System.Collections.Generic.List<Input>();
        packets.Add(MousePacket(2,0));
        int steps=Math.Max(2,(int)Math.Ceiling(distance/4.0));
        for(int i=1;i<=steps;i++) {
            int x=x0+(int)Math.Round((double)(x1-x0)*i/steps);
            int y=y0+(int)Math.Round((double)(y1-y0)*i/steps);
            // Packet interpolation can round differently from the raster check above.
            // Validate each exact coordinate that will actually be dispatched as well.
            if(!InRoot(root,x,y))return 0;
            packets.Add(AbsoluteMove(x,y,left,top,width,height));
        }
        packets.Add(MousePacket(4,0));
        Point actual;uint pid;
        if(!IsWindow(root)||!IsWindowVisible(root)||GetWindowThreadProcessId(root,out pid)==0||pid!=expectedPid||
           GetForegroundWindow()!=root||AnyModifierHeld()||!GetCursorPos(out actual)||actual.X!=x0||actual.Y!=y0||
           !InRoot(root,x0,y0)||!InRoot(root,x1,y1))return 0;
        uint sent=SendInput((uint)packets.Count,packets.ToArray(),Marshal.SizeOf(typeof(Input)));
        if(sent==packets.Count)return 1;
        // Windows can accept only a prefix. Release our button immediately on that exceptional path;
        // failure remains an unknown effect, not a successful drag and not a retryable operation.
        if(sent>0) {
            for(int i=0;i<3;i++){if(Mouse(4,0))break;}
            return -1;
        }
        return 0;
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
    public static string WindowClass(IntPtr hwnd) {
        if(hwnd==IntPtr.Zero || !IsWindow(hwnd))return null;
        var name=new StringBuilder(256);
        return GetClassName(hwnd,name,name.Capacity)>0 ? name.ToString() : null;
    }
    public static string NativeRole(IntPtr hwnd) {
        string cls=WindowClass(hwnd);
        if(cls==null)return null;
        if(cls.StartsWith("WindowsForms10.",StringComparison.OrdinalIgnoreCase)) {
            string[] parts=cls.Split('.');
            if(parts.Length<3)return null;
            cls=parts[1];
        }
        switch(cls.ToLowerInvariant()) {
            case "edit": return "edit";
            case "button":
                switch(GetWindowLong(hwnd,-16)&0xf) {
                    case 2: case 3: case 5: case 6: return "checkbox";
                    case 4: case 9: return "radio";
                    case 7: return "group";
                    default: return "button";
                }
            case "static": return "label";
            case "combobox": case "comboboxex32": return "combobox";
            case "listbox": case "syslistview32": return "list";
            case "systreeview32": return "tree";
            case "systabcontrol32": return "tab";
            case "scrollbar": return "scrollbar";
            default: return null;
        }
    }
    public static string NativeEditKind(IntPtr hwnd) {
        string cls=WindowClass(hwnd);
        if(cls==null || (!String.Equals(cls,"Edit",StringComparison.OrdinalIgnoreCase) &&
           !cls.StartsWith("WindowsForms10.EDIT.",StringComparison.OrdinalIgnoreCase)))return null;
        int style=GetWindowLong(hwnd,-16);
        if((style & 0x20)!=0)return "password";
        if((style & 0x08000000)!=0 || !IsWindowEnabled(hwnd))return "disabled";
        if((style & 0x800)!=0)return "readonly";
        return "editable";
    }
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
        public sealed class ClipboardObservation {
            public uint Sequence;
            public string Format;
            public string Text;
        }
        // Explicit clipboard reads are bounded and never synthesize or expose binary formats.
        public static ClipboardObservation ObserveText() {
            using(var lease=new ClipboardLease()) {
                lease.Open();
                try {
                    var formats=CheckedFormats();
                    var result=new ClipboardObservation { Format="unsupported", Text=null };
                    if(formats.Count==0) result.Format="empty";
                    else if(formats.TrueForAll(IsSafeTextFormat) && formats.Contains(13)) {
                        byte[] bytes=ReadFormat(13,131072);
                        int len=0;
                        while(len+1<bytes.Length && (bytes[len]!=0 || bytes[len+1]!=0))len+=2;
                        if(len+1>=bytes.Length || len>32768)throw new InvalidOperationException("Clipboard text exceeds the bounded read limit.");
                        result.Text=Encoding.Unicode.GetString(bytes,0,len);
                        result.Format="text";
                    }
                    result.Sequence=GetClipboardSequenceNumber();
                    return result;
                } finally {CloseClipboard();}
            }
        }
        // Deliberate persistent replacement, not a temporary paste lease. The caller supplies
        // an observed sequence; compare inside the same lock that guards snapshot and write.
        public static uint ReplaceText(uint expectedSequence,string text) {
            if(String.IsNullOrEmpty(text)||text.Length>16384||text.IndexOf('\0')>=0)
                throw new InvalidOperationException("Clipboard replacement text is invalid.");
            if(System.IO.File.Exists(JournalPath()))
                throw new InvalidOperationException("Previous clipboard recovery is unresolved; replacement refused.");
            using(var lease=new ClipboardLease()) {
                lease.Open();
                try {
                    if(GetClipboardSequenceNumber()!=expectedSequence)
                        throw new InvalidOperationException("Clipboard changed; observe again before replacement.");
                    lease.Snapshot();
                    if(GetClipboardSequenceNumber()!=expectedSequence)
                        throw new InvalidOperationException("Clipboard sequence changed during snapshot; replacement refused.");
                    var replacement=new System.Collections.Generic.Dictionary<uint,byte[]>();
                    byte[] replacementText=Encoding.Unicode.GetBytes(text+"\0");
                    replacement.Add(13,replacementText);
                    // Preserve an encrypted backup before a persistent replacement. There is no lease
                    // marker in the final clipboard. Interrupted writes remain uncertain rather than
                    // causing a blind restoration of data that the user may since have replaced.
                    lease.WriteJournal(replacementText);
                    lease.MarkRestoring();
                    try { Replace(replacement); }
                    catch {
                        if(GetClipboardOwner()==lease.owner.Handle) {
                            try { lease.RestoreOriginal();lease.DeleteJournal(); }
                            catch { throw new InvalidOperationException("Clipboard replacement failed and rollback could not be confirmed."); }
                        }
                        else if(lease.OriginalMatches())lease.DeleteJournal();
                        throw;
                    }
                    lease.DeleteJournal();
                } finally {CloseClipboard();}
                // Windows can synthesize text formats on CloseClipboard and advance the sequence.
                uint sequence=GetClipboardSequenceNumber();
                if(GetClipboardOwner()!=lease.owner.Handle || GetClipboardSequenceNumber()!=sequence)
                    throw new InvalidOperationException("Clipboard changed immediately after replacement; observe again.");
                return sequence;
            }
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

    function Focus-Target($target) {
        Request-Permit
        Assert-Desktop
        $h=Get-Target $target
        if ([AIBoardDesktop]::IsIconic($h)) { [void][AIBoardDesktop]::ShowWindowAsync($h,9) }
        if ([AIBoardDesktop]::GetForegroundWindow() -ne $h) { [void][AIBoardDesktop]::SetForegroundWindow($h) }
        for ($i=0; $i -lt 10 -and [AIBoardDesktop]::GetForegroundWindow() -ne $h; $i++) { Start-Sleep -Milliseconds 50 }
        Assert-Foreground $target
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
    function Get-UiaWalker([string]$view) {
        if($view -ceq 'raw'){return [Windows.Automation.TreeWalker]::RawViewWalker}
        if($view -ceq 'control'){return [Windows.Automation.TreeWalker]::ControlViewWalker}
        Fail 'Unknown accessibility view.'
    }
    function Get-UiaRuntimeId($node) {
        if($null -eq $node){return $null}
        try { $id=$node.GetRuntimeId(); if($null -eq $id -or $id.Length -eq 0){return $null}; return ($id -join ',') } catch {return $null}
    }
    function Is-PasswordNode($node) {
        if($node.Current.IsPassword){return $true}
        $hwnd=[IntPtr]([long]$node.Current.NativeWindowHandle)
        return ([AIBoardDesktop]::NativeEditKind($hwnd) -eq 'password')
    }
    function Is-PrivateAncestry($node,[string]$rootId) {
        # ControlView may omit raw ancestors. Treat unprovable ancestry as private too.
        if(-not $rootId){return $true}
        $walker=[Windows.Automation.TreeWalker]::RawViewWalker
        try {
            for($depth=0;$depth -le 32 -and $null -ne $node;$depth++){
                if(Is-PasswordNode $node){return $true}
                if((Get-UiaRuntimeId $node) -ceq $rootId){return $false}
                $node=$walker.GetParent($node)
            }
        } catch {return $true}
        return $true
    }
    function Assert-ElementFresh {
        if($Governed -and ($null -eq $request.elementExpiresAt -or [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge [long]$request.elementExpiresAt)){
            Fail 'Accessibility observation expired; inspect again.'
        }
    }
    function Get-ElementSnapshot($node,[IntPtr]$root,[string]$rootId) {
        # Read identity and displayed metadata once. The fingerprint below uses only this capture,
        # never a later provider read that might refer to a relabelled or rebuilt control.
        $current=$node.Current
        $runtimeId=Get-UiaRuntimeId $node
        $nativeHandle=[IntPtr]([long]$current.NativeWindowHandle)
        $native=Get-NativeMetadata $root $nativeHandle
        $private=Is-PrivateAncestry $node $rootId
        $controlType=[string]$current.ControlType.ProgrammaticName
        $enabled=[bool]$current.IsEnabled
        $offscreen=[bool]$current.IsOffscreen
        $rect=$current.BoundingRectangle
        $bounds=$null
        if(-not $rect.IsEmpty -and -not [double]::IsInfinity($rect.X) -and -not [double]::IsInfinity($rect.Y) -and -not [double]::IsInfinity($rect.Width) -and -not [double]::IsInfinity($rect.Height)){
            $bounds=@{x=[int][Math]::Round($rect.X);y=[int][Math]::Round($rect.Y);width=[int][Math]::Round($rect.Width);height=[int][Math]::Round($rect.Height)}
        }
        $name=if($private){'[password field]'}elseif($native.role -eq 'edit' -or $controlType -eq 'ControlType.Edit'){'[edit control]'}else{[string]$current.Name}
        $automationId=if($private){''}else{[string]$current.AutomationId}
        $className=[string]$current.ClassName
        $processId=[int]$current.ProcessId
        $focused=[bool]$current.HasKeyboardFocus
        if(Is-PrivateAncestry $node $rootId){$private=$true;$name='[password field]';$automationId=''}
        return @{runtimeId=$runtimeId;nativeHandle=$nativeHandle;native=$native;private=$private;
            controlType=$controlType;enabled=$enabled;offscreen=$offscreen;bounds=$bounds;rectKey=[string]$rect;
            name=$name;automationId=$automationId;className=$className;processId=$processId;focused=$focused}
    }
    function Get-ElementId($snapshot,[string]$view) {
        if($snapshot.private -or -not $snapshot.runtimeId -or $snapshot.name.Length -gt 512 -or $snapshot.automationId.Length -gt 512){return $null}
        $identity=ConvertTo-Json @($snapshot.runtimeId,$snapshot.processId,$snapshot.nativeHandle.ToInt64(),
            $snapshot.controlType,$snapshot.automationId,$snapshot.name,$snapshot.className,$snapshot.enabled,
            $snapshot.offscreen,$snapshot.rectKey,$snapshot.native.editKind,$snapshot.native.className,$snapshot.native.role) -Compress
        $sha=[Security.Cryptography.SHA256]::Create()
        try {$hash=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity))).Replace('-','').ToLowerInvariant()} finally {$sha.Dispose()}
        return ($view+':'+$hash)
    }
    function Get-NativeMetadata([IntPtr]$root,[IntPtr]$hwnd) {
        if($hwnd -eq [IntPtr]::Zero -or -not [AIBoardDesktop]::IsWindow($hwnd) -or [AIBoardDesktop]::GetAncestor($hwnd,2) -ne $root){return $null}
        $class=[AIBoardDesktop]::WindowClass($hwnd)
        if(-not $class){return $null}
        $rect=New-Object AIBoardDesktop+Rect
        $bounds=$null
        if([AIBoardDesktop]::GetWindowRect($hwnd,[ref]$rect)){
            $bounds=@{x=$rect.Left;y=$rect.Top;width=[Math]::Max(0,$rect.Right-$rect.Left);height=[Math]::Max(0,$rect.Bottom-$rect.Top)}
        }
        return @{windowId=$hwnd.ToInt64().ToString();className=$class;role=[AIBoardDesktop]::NativeRole($hwnd);editKind=[AIBoardDesktop]::NativeEditKind($hwnd);bounds=$bounds}
    }
    function Get-ElementCapabilities($node,$current,$native,[bool]$nativeFocused) {
        $caps=@{editable=$false;focusable=([bool]$current.IsKeyboardFocusable -or $nativeFocused);clickable=$false;invoke=$false;select=$false;scroll=$false;scrollIntoView=$false;toggle=$false;expandCollapse=$false}
        # A provider-reported clickable point is only a hint, never permission or hit-test proof.
        try {
            $clickPoint=New-Object Windows.Point
            $caps.clickable=($current.IsEnabled -and -not $current.IsOffscreen -and $node.TryGetClickablePoint([ref]$clickPoint))
        } catch {$caps.clickable=$false}
        $patternIds=@($node.GetSupportedPatterns() | ForEach-Object {$_.Id})
        $caps.invoke=$patternIds -contains [Windows.Automation.InvokePattern]::Pattern.Id
        $caps.select=$patternIds -contains [Windows.Automation.SelectionItemPattern]::Pattern.Id
        $caps.scroll=$patternIds -contains [Windows.Automation.ScrollPattern]::Pattern.Id
        $caps.scrollIntoView=$patternIds -contains [Windows.Automation.ScrollItemPattern]::Pattern.Id
        $caps.toggle=$patternIds -contains [Windows.Automation.TogglePattern]::Pattern.Id
        $caps.expandCollapse=$patternIds -contains [Windows.Automation.ExpandCollapsePattern]::Pattern.Id
        if($current.IsEnabled -and -not $current.IsPassword -and ($null -eq $native -or $native.editKind -ne 'password')){
            if($null -ne $native -and $native.editKind){$caps.editable=$native.editKind -eq 'editable'}
            else {
                try {
                    $pattern=$null
                    if($node.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)){$caps.editable=-not $pattern.Current.IsReadOnly}
                    else {
                        $pattern=$null
                        if($node.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$pattern)){
                            $readOnly=$pattern.DocumentRange.GetAttributeValue([Windows.Automation.TextPattern]::IsReadOnlyAttribute)
                            $caps.editable=($readOnly -is [bool] -and -not $readOnly)
                        }
                    }
                } catch {$caps.editable=$false}
            }
        }
        return $caps
    }
    function Assert-ElementPoint($target,[string]$elementId,[int]$x,[int]$y) {
        Assert-Point $target $x $y
        $view=$elementId.Split(':')[0]
        $walker=Get-UiaWalker $view
        $hit=[Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($x,$y))
        if($null -eq $hit){Fail 'No accessibility element at the selected point.'}
        $h=Get-Target $target
        $rootId=Get-UiaRuntimeId ([Windows.Automation.AutomationElement]::FromHandle($h))
        if(Is-PrivateAncestry $hit $rootId){Fail 'Accessibility hit is inside a private or unconfirmed subtree.'}
        if($view -ceq 'control'){$hit=$walker.Normalize($hit)}
        if($null -eq $hit){Fail 'No exact accessibility hit.'}
        $snapshot=Get-ElementSnapshot $hit $h $rootId
        if($snapshot.private -or (Get-ElementId $snapshot $view) -cne $elementId -or -not $snapshot.enabled -or $snapshot.offscreen){
            Fail 'Accessibility target changed, is covered, disabled, or is not an exact hit.'
        }
        Assert-Point $target $x $y
        Assert-ElementFresh
    }
    function Resolve-ElementPoint($target,[string]$elementId) {
        if($elementId -cnotmatch '^(control|raw):[a-f0-9]{64}$'){Fail 'Invalid accessibility element identity.'}
        Assert-Foreground $target
        $h=Get-Target $target
        $view=$elementId.Split(':')[0]
        $walker=Get-UiaWalker $view
        Assert-ElementFresh
        $root=[Windows.Automation.AutomationElement]::FromHandle($h)
        $rootId=Get-UiaRuntimeId $root
        $queue=New-Object 'Collections.Generic.Queue[object]'
        $queue.Enqueue(@{node=$root;depth=0})
        $visited=0;$match=$null
        while($queue.Count -gt 0 -and $visited -lt 300){
            Assert-Foreground $target
            $item=$queue.Dequeue();$visited++;$node=$item.node
            $snapshot=Get-ElementSnapshot $node $h $rootId
            if($snapshot.private){continue}
            if((Get-ElementId $snapshot $view) -ceq $elementId){
                if($null -ne $match){Fail 'Accessibility identity is ambiguous.'}
                $match=$node
            }
            if($item.depth -ge 8){continue}
            $child=$walker.GetFirstChild($node)
            while($null -ne $child -and ($visited+$queue.Count) -lt 300){
                $queue.Enqueue(@{node=$child;depth=$item.depth+1})
                $child=$walker.GetNextSibling($child)
            }
        }
        if($null -eq $match -or -not $match.Current.IsEnabled -or $match.Current.IsOffscreen){Fail 'Accessibility identity is no longer visible and enabled; inspect again.'}
        $point=New-Object Windows.Point
        if(-not $match.TryGetClickablePoint([ref]$point)){
            $r=$match.Current.BoundingRectangle
            if($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0){Fail 'Accessibility element has no clickable point.'}
            $point=[Windows.Point]::new($r.X+$r.Width/2,$r.Y+$r.Height/2)
        }
        if([double]::IsNaN($point.X) -or [double]::IsNaN($point.Y) -or [Math]::Abs($point.X) -gt 100000 -or [Math]::Abs($point.Y) -gt 100000){Fail 'Accessibility point is outside supported coordinates.'}
        $x=[int][Math]::Round($point.X);$y=[int][Math]::Round($point.Y)
        Assert-ElementPoint $target $elementId $x $y
        return @{x=$x;y=$y}
    }
    function Get-ActionPoint($request) {
        $id=[string]$request.elementId
        if($id){
            if($null -ne $request.x -or $null -ne $request.y){Fail 'Element and coordinate targets are mutually exclusive.'}
            Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
            $point=Resolve-ElementPoint $request.target $id
            return @{x=$point.x;y=$point.y;elementId=$id}
        }
        if($null -eq $request.x -or $null -eq $request.y){Fail 'Both coordinates are required.'}
        return @{x=[int]$request.x;y=[int]$request.y;elementId=''}
    }
    function Test-WaitCondition($request,$clock,[int]$timeoutMs) {
        Assert-Desktop
        $h=Get-Target $request.target
        if([AIBoardDesktop]::GetForegroundWindow() -ne $h){return @{matched=$false;limited=$false}}
        if($request.condition -ceq 'active_window'){return @{matched=$true;limited=$false}}
        $walker=Get-UiaWalker ([string]$request.view)
        $root=[Windows.Automation.AutomationElement]::FromHandle($h)
        $rootId=Get-UiaRuntimeId $root
        $focusedId=if($request.condition -ceq 'focused_element'){Get-UiaRuntimeId ([Windows.Automation.AutomationElement]::FocusedElement)}else{$null}
        $queue=New-Object 'Collections.Generic.Queue[object]'
        $queue.Enqueue(@{node=$root;depth=0});$visited=0;$limited=$false
        while($queue.Count -gt 0 -and $visited -lt 200){
            if($clock.ElapsedMilliseconds -ge $timeoutMs){return @{matched=$false;limited=$true}}
            Request-Permit
            if($clock.ElapsedMilliseconds -ge $timeoutMs){return @{matched=$false;limited=$true}}
            Assert-Desktop
            if([AIBoardDesktop]::GetForegroundWindow() -ne $h){return @{matched=$false;limited=$true}}
            $item=$queue.Dequeue();$visited++
            $snapshot=Get-ElementSnapshot $item.node $h $rootId
            if($snapshot.private){continue}
            $matches=($null -eq $request.selector.name -or $snapshot.name -ceq [string]$request.selector.name) -and
                ($null -eq $request.selector.controlType -or $snapshot.controlType -ceq [string]$request.selector.controlType)
            if($matches -and -not $snapshot.offscreen){
                if($request.condition -ceq 'element_enabled'){$matches=$snapshot.enabled}
                if($request.condition -ceq 'focused_element'){$matches=[bool]$focusedId -and $snapshot.runtimeId -ceq $focusedId}
                if($matches -and $clock.ElapsedMilliseconds -lt $timeoutMs){
                    Assert-Desktop
                    [void](Get-Target $request.target)
                    if([AIBoardDesktop]::GetForegroundWindow() -ne $h){return @{matched=$false;limited=$true}}
                    if($request.condition -ceq 'focused_element' -and (Get-UiaRuntimeId ([Windows.Automation.AutomationElement]::FocusedElement)) -cne $focusedId){return @{matched=$false;limited=$true}}
                    return @{matched=$true;limited=$limited}
                }
            }
            if($clock.ElapsedMilliseconds -ge $timeoutMs){return @{matched=$false;limited=$true}}
            Request-Permit
            if($clock.ElapsedMilliseconds -ge $timeoutMs){return @{matched=$false;limited=$true}}
            if([AIBoardDesktop]::GetForegroundWindow() -ne $h){return @{matched=$false;limited=$true}}
            $child=$walker.GetFirstChild($item.node)
            if($item.depth -ge 8){if($null -ne $child){$limited=$true};continue}
            while($null -ne $child){
                if($visited+$queue.Count -ge 200){$limited=$true;break}
                $queue.Enqueue(@{node=$child;depth=$item.depth+1})
                if($clock.ElapsedMilliseconds -ge $timeoutMs){return @{matched=$false;limited=$true}}
                Request-Permit
                if($clock.ElapsedMilliseconds -ge $timeoutMs){return @{matched=$false;limited=$true}}
                if([AIBoardDesktop]::GetForegroundWindow() -ne $h){return @{matched=$false;limited=$true}}
                $child=$walker.GetNextSibling($child)
            }
        }
        return @{matched=$false;limited=($limited -or $queue.Count -gt 0)}
    }
    function Get-SnapshotBounds([IntPtr]$h) {
        $r=New-Object AIBoardDesktop+Rect
        if(-not [AIBoardDesktop]::GetVisibleWindowRect($h,[ref]$r)){Fail 'Could not read snapshot bounds.'}
        # Per-monitor DPI awareness keeps DWM and virtual screen coordinates in physical pixels.
        $screen=[Windows.Forms.SystemInformation]::VirtualScreen
        $desktop=New-Object AIBoardDesktop+Rect
        $desktop.Left=$screen.Left;$desktop.Top=$screen.Top;$desktop.Right=$screen.Right;$desktop.Bottom=$screen.Bottom
        $r=[AIBoardDesktop]::IntersectRect($r,$desktop)
        $w=([long]$r.Right)-$r.Left;$height=([long]$r.Bottom)-$r.Top
        if($w -lt 1 -or $height -lt 1 -or $w -gt 8192 -or $height -gt 8192 -or ($w*$height) -gt 16000000){
            Fail 'Snapshot has no capturable visible area or exceeds the bounded capture size.'
        }
        return @{x=$r.Left;y=$r.Top;width=$w;height=$height}
    }
    function Assert-SnapshotIdentity($target,$expectedBounds,$nativeFocusHandle,[string]$focusedId) {
        Assert-Desktop
        $h=Get-Target $target
        if([AIBoardDesktop]::GetForegroundWindow() -ne $h -or [AIBoardDesktop]::FocusedControl($h) -ne $nativeFocusHandle -or
            (Get-UiaRuntimeId ([Windows.Automation.AutomationElement]::FocusedElement)) -cne $focusedId){
            Fail 'Window or focus changed during snapshot.'
        }
        $current=Get-SnapshotBounds $h
        foreach($k in @('x','y','width','height')){if($current[$k] -ne $expectedBounds[$k]){Fail 'Window bounds changed during snapshot.'}}
    }
    function Capture-AccessibilityImage($target,$source,$elements,[bool]$annotated,$nativeFocusHandle,[string]$focusedId) {
        Add-Type -AssemblyName System.Drawing
        Request-Permit
        Assert-SnapshotIdentity $target $source $nativeFocusHandle $focusedId
        $bitmap=$null;$rawGraphics=$null
        try {
            $bitmap=New-Object Drawing.Bitmap([int]$source.width,[int]$source.height,[Drawing.Imaging.PixelFormat]::Format24bppRgb)
            $rawGraphics=[Drawing.Graphics]::FromImage($bitmap)
            $rawGraphics.CopyFromScreen([int]$source.x,[int]$source.y,0,0,$bitmap.Size,[Drawing.CopyPixelOperation]::SourceCopy)
            $rawGraphics.Dispose();$rawGraphics=$null
            Assert-SnapshotIdentity $target $source $nativeFocusHandle $focusedId
            $jpeg=[Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg' | Select-Object -First 1
            if($null -eq $jpeg){Fail 'JPEG encoder unavailable.'}
            $counts=@{}
            foreach($el in $elements){if($el.elementId){$counts[$el.elementId]=1+[int]$counts[$el.elementId]}}
            foreach($limit in @(960,720,540)){
                $scale=[Math]::Min(1.0,$limit/[double][Math]::Max($source.width,$source.height))
                $w=[Math]::Max(1,[int][Math]::Floor($source.width*$scale));$h=[Math]::Max(1,[int][Math]::Floor($source.height*$scale))
                $image=$null;$g=$null;$stream=$null;$font=$null;$enc=$null;$parameter=$null
                try {
                    $image=New-Object Drawing.Bitmap($w,$h,[Drawing.Imaging.PixelFormat]::Format24bppRgb)
                    $g=[Drawing.Graphics]::FromImage($image)
                    $g.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                    $g.DrawImage($bitmap,0,0,$w,$h)
                    $markers=New-Object 'Collections.Generic.List[int]'
                    $occupied=New-Object 'Collections.Generic.List[Drawing.Rectangle]'
                    if($annotated -and $w -ge 30 -and $h -ge 20){
                        $font=New-Object Drawing.Font('Segoe UI',10,[Drawing.FontStyle]::Bold,[Drawing.GraphicsUnit]::Pixel)
                        foreach($el in $elements){
                            if(-not $el.elementId -or $counts[$el.elementId] -ne 1 -or $el.offscreen -or -not $el.enabled -or $null -eq $el.bounds -or $el.bounds.width -le 0 -or $el.bounds.height -le 0){continue}
                            $bounds=$el.bounds
                            if($bounds.x -lt $source.x -or $bounds.y -lt $source.y -or ($bounds.x+$bounds.width) -gt ($source.x+$source.width) -or ($bounds.y+$bounds.height) -gt ($source.y+$source.height)){continue}
                            $sx=$w/[double]$source.width;$sy=$h/[double]$source.height
                            $x=[int][Math]::Floor(($bounds.x-$source.x)*$sx)
                            $y=[int][Math]::Floor(($bounds.y-$source.y)*$sy)
                            $right=[Math]::Min($w-1,[int][Math]::Ceiling(($bounds.x+$bounds.width-$source.x)*$sx))
                            $bottom=[Math]::Min($h-1,[int][Math]::Ceiling(($bounds.y+$bounds.height-$source.y)*$sy))
                            $tag=New-Object Drawing.Rectangle([Math]::Min($x,$w-26),[Math]::Min($y,$h-16),26,16)
                            $overlap=$false
                            foreach($used in $occupied){if($used.IntersectsWith($tag)){$overlap=$true;break}}
                            if($overlap){continue}
                            if($right -gt $x -and $bottom -gt $y){$g.DrawRectangle([Drawing.Pens]::Cyan,$x,$y,($right-$x),($bottom-$y))}
                            $g.FillRectangle([Drawing.Brushes]::DarkBlue,$tag)
                            $g.DrawString([string]$el.index,$font,[Drawing.Brushes]::White,[single]($tag.X+2),[single]($tag.Y+1))
                            $occupied.Add($tag);$markers.Add([int]$el.index)
                        }
                    }
                    $stream=New-Object IO.MemoryStream
                    $enc=New-Object Drawing.Imaging.EncoderParameters(1)
                    $parameter=New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality,[long]72)
                    $enc.Param[0]=$parameter
                    $image.Save($stream,$jpeg,$enc)
                    if($stream.Length -le 110000){
                        Assert-SnapshotIdentity $target $source $nativeFocusHandle $focusedId
                        return @{data=[Convert]::ToBase64String($stream.ToArray());mimeType='image/jpeg';width=$w;height=$h;source=$source;annotated=$annotated;markers=@($markers.ToArray())}
                    }
                } finally {
                    if($enc){$enc.Dispose()}elseif($parameter){$parameter.Dispose()}
                    if($font){$font.Dispose()};if($stream){$stream.Dispose()};if($g){$g.Dispose()};if($image){$image.Dispose()}
                }
            }
            Fail 'Snapshot exceeds the bounded image result size.'
        } finally {if($rawGraphics){$rawGraphics.Dispose()};if($bitmap){$bitmap.Dispose()}}
    }
    function Move-Point($target, [int]$x, [int]$y, [string]$elementId="") {
        Assert-Point $target $x $y
        Request-Permit
        Assert-Point $target $x $y
        if ($elementId) { Assert-ElementPoint $target $elementId $x $y }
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
                Focus-Target $request.target
                $result = @{operation='window_focus'; focused=$true}
            }
            'click' {
                $elementId=[string]$request.elementId
                if($elementId){
                    if($null -ne $request.x -or $null -ne $request.y){Fail 'Element and coordinate targets are mutually exclusive.'}
                    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
                    $point=Resolve-ElementPoint $request.target $elementId
                    $x=$point.x;$y=$point.y
                } else {if($null -eq $request.x -or $null -eq $request.y){Fail "Both click coordinates are required."}; $x=[int]$request.x; $y=[int]$request.y}
                Move-Point $request.target $x $y $elementId
                switch ($request.button) {
                    'left' { $down=2; $up=4 }
                    'right' { $down=8; $up=16 }
                    'middle' { $down=32; $up=64 }
                    default { Fail 'Unknown mouse button.' }
                }
                for ($i=0; $i -lt [int]$request.count; $i++) {
                    Request-Permit
                    Assert-Point $request.target $x $y
                    if($elementId){Assert-ElementPoint $request.target $elementId $x $y}
                    $actual=New-Object AIBoardDesktop+Point
                    if (-not [AIBoardDesktop]::GetCursorPos([ref]$actual) -or $actual.X -ne $x -or $actual.Y -ne $y) { Fail 'Cursor moved before click.' }
                    if (-not [AIBoardDesktop]::Click($down,$up)) { Fail 'Windows did not accept the complete click.' }
                    if ($i+1 -lt [int]$request.count) { Start-Sleep -Milliseconds 60 }
                }
                $result=@{operation='click';dispatched=$true;count=[int]$request.count}
            }
            'move' {
                $point=Get-ActionPoint $request
                Move-Point $request.target $point.x $point.y $point.elementId
                $result=@{operation='move';dispatched=$true;x=$point.x;y=$point.y}
            }
            'drag' {
                $x0=[int]$request.from.x;$y0=[int]$request.from.y
                $x1=[int]$request.to.x;$y1=[int]$request.to.y
                $distance=[Math]::Sqrt([Math]::Pow($x1-$x0,2)+[Math]::Pow($y1-$y0,2))
                if($distance -lt 8 -or $distance -gt 2000){Fail 'Drag must be between 8 and 2000 physical pixels.'}
                Assert-Point $request.target $x0 $y0
                Assert-Point $request.target $x1 $y1
                Move-Point $request.target $x0 $y0
                Request-Permit
                Assert-Point $request.target $x0 $y0
                Assert-Point $request.target $x1 $y1
                $h=Get-Target $request.target
                $dispatched=[AIBoardDesktop]::Drag($h,[uint32]$request.target.processId,$x0,$y0,$x1,$y1)
                if($dispatched -ne 1){Fail 'Drag refused or partially dispatched; do not retry without inspection.'}
                $result=@{operation='drag';dispatched=$true}
            }
            'wait_for' {
                $timeoutMs=[int]$request.timeoutMs
                if($timeoutMs -lt 100 -or $timeoutMs -gt 4000){Fail 'Wait timeout must be 100 to 4000 milliseconds.'}
                if([string]$request.condition -cnotin @('active_window','text_exists','element_exists','element_enabled','focused_element')){Fail 'Unknown wait condition.'}
                if($request.condition -ceq 'active_window'){
                    if($null -ne $request.selector){Fail 'Active-window wait does not accept a selector.'}
                }else{
                    if($null -eq $request.selector -or (-not $request.selector.name -and -not $request.selector.controlType) -or ($request.condition -ceq 'text_exists' -and -not $request.selector.name)){Fail 'Exact accessibility selector required.'}
                    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
                }
                $clock=[Diagnostics.Stopwatch]::StartNew();$matched=$false;$limited=$false
                while($clock.ElapsedMilliseconds -lt $timeoutMs){
                    Request-Permit
                    if($clock.ElapsedMilliseconds -ge $timeoutMs){break}
                    $observation=Test-WaitCondition $request $clock $timeoutMs
                    $limited=$limited -or $observation.limited
                    if($observation.matched -and $clock.ElapsedMilliseconds -lt $timeoutMs){$matched=$true;break}
                    $remaining=$timeoutMs-$clock.ElapsedMilliseconds
                    if($remaining -gt 0){Start-Sleep -Milliseconds ([int][Math]::Min(100,$remaining))}
                }
                $result=@{operation='wait_for';matched=$matched;timedOut=(-not $matched);elapsedMs=[int]$clock.ElapsedMilliseconds;scanLimited=$limited}
            }
            'scroll' {
                $point=Get-ActionPoint $request
                $x=$point.x;$y=$point.y;$elementId=$point.elementId
                Move-Point $request.target $x $y $elementId
                $flag=if($request.axis -eq 'horizontal'){0x1000}else{0x0800}
                Request-Permit
                Assert-Point $request.target $x $y
                if($elementId){Assert-ElementPoint $request.target $elementId $x $y}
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
                    Up=0x26; Down=0x28; Space=0x20; Win=0x5B; Insert=0x2D; Apps=0x5D; PrintScreen=0x2C;
                    Pause=0x13; CapsLock=0x14; NumLock=0x90; ScrollLock=0x91;
                    Multiply=0x6A; Add=0x6B; Subtract=0x6D; Decimal=0x6E; Divide=0x6F}
                if ($mapping.ContainsKey($key)) {$vk=[int]$mapping[$key]}
                elseif($key -cmatch '^F([1-9]|1[0-9]|2[0-4])$'){$vk=0x70+[int]$key.Substring(1)-1}
                elseif($key -cmatch '^Numpad[0-9]$'){$vk=0x60+[int]$key.Substring(6)}
                elseif($key -cmatch '^[A-Z0-9]$'){$vk=[int][char]$key}
                else {Fail 'Unsupported key.'}
                $mods=New-Object 'Collections.Generic.List[int]'
                foreach($modifier in $request.modifiers){
                    switch($modifier){'Control'{$mods.Add(0x11)} 'Alt'{$mods.Add(0x12)} 'Shift'{$mods.Add(0x10)} 'Win'{$mods.Add(0x5B)} default{Fail 'Unknown modifier.'}}
                }
                Assert-Foreground $request.target
                Request-Permit
                Assert-Foreground $request.target
                if($mods.Contains($vk)){Fail 'Key cannot also be a modifier.'}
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
            'clipboard_get' {
                Request-Permit
                Assert-Desktop
                $observation=[AIBoardDesktop+ClipboardLease]::ObserveText()
                $result=@{operation='clipboard_get';sequence=$observation.Sequence;format=$observation.Format;text=$observation.Text}
            }
            'clipboard_set' {
                Request-Permit
                Assert-Desktop
                try {
                    $sequence=[AIBoardDesktop+ClipboardLease]::ReplaceText([uint32]$request.expectedSequence,[string]$request.text)
                } catch {
                    # PowerShell wraps native method exceptions. Expose only fixed, non-sensitive refusal reasons.
                    $cause=$_.Exception.InnerException
                    if($cause -is [InvalidOperationException]){
                        if($cause.Message -eq 'Clipboard changed; observe again before replacement.' -or
                           $cause.Message -eq 'Clipboard sequence changed during snapshot; replacement refused.'){Fail 'Clipboard changed; observe again before replacement.'}
                        if($cause.Message -eq 'Previous clipboard recovery is unresolved; replacement refused.'){Fail 'Previous clipboard recovery is unresolved; replacement refused.'}
                        if($cause.Message -eq 'Clipboard contains non-plain-text data; refusing to replace it.'){Fail 'Clipboard contains non-plain-text data; replacement refused.'}
                    }
                    Fail 'Clipboard replacement was refused or could not be confirmed.'
                }
                $result=@{operation='clipboard_set';sequence=$sequence;written=$true}
            }
            {$_ -in @('inspect','snapshot')} {
                Request-Permit
                $h=Get-Target $request.target
                if ([AIBoardDesktop]::GetForegroundWindow() -ne $h) { Fail 'Target must be foreground for inspection.' }
                Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
                $root=[Windows.Automation.AutomationElement]::FromHandle($h)
                $view=if($request.view){[string]$request.view}else{'control'}
                $walker=Get-UiaWalker $view
                $nativeFocusHandle=[AIBoardDesktop]::FocusedControl($h)
                $nativeFocus=Get-NativeMetadata $h $nativeFocusHandle
                $focusedId=Get-UiaRuntimeId ([Windows.Automation.AutomationElement]::FocusedElement)
                $rootId=Get-UiaRuntimeId $root
                # In deep Chromium/Electron trees, ordinary breadth-first traversal can exhaust
                # its element budget before the focused editor is visited. Prioritize only the
                # verified ancestry within the requested view and the observed window root.
                $focusPath=@{}
                try {
                    $node=$walker.Normalize([Windows.Automation.AutomationElement]::FocusedElement)
                    $candidate=@{}
                    for($depth=0;$null -ne $node -and $depth -le [int]$request.maxDepth;$depth++){
                        $id=Get-UiaRuntimeId $node
                        if(-not $id){break}
                        if($id -ceq $rootId){$focusPath=$candidate;break}
                        $parent=$walker.GetParent($node)
                        $parentId=Get-UiaRuntimeId $parent
                        if(-not $parentId -or $candidate.ContainsKey($parentId)){break}
                        $candidate[$parentId]=@{node=$node;id=$id}
                        $node=$parent
                    }
                }catch{$focusPath=@{}}
                $sourceBounds=$null
                if($request.operation -eq 'snapshot'){
                    if([int]$request.maxElements -lt 1 -or [int]$request.maxElements -gt 50){Fail 'Snapshot accessibility limit is 1 to 50 elements.'}
                    $sourceBounds=Get-SnapshotBounds $h
                }
                $elements=New-Object 'Collections.Generic.List[object]'
                $queue=New-Object 'Collections.Generic.Queue[object]'
                $priority=New-Object 'Collections.Generic.Queue[object]'
                $priority.Enqueue(@{node=$root;parent=$null;depth=0})
                $truncated=$false
                while(($priority.Count -gt 0 -or $queue.Count -gt 0) -and $elements.Count -lt [int]$request.maxElements) {
                    if([AIBoardDesktop]::GetForegroundWindow() -ne $h){Fail 'Foreground changed during inspection.'}
                    $item=if($priority.Count -gt 0){$priority.Dequeue()}else{$queue.Dequeue()}
                    $node=$item.node
                    $snapshot=Get-ElementSnapshot $node $h $rootId
                    $native=$snapshot.native
                    $nativeFocused=($null -ne $native -and $snapshot.nativeHandle -eq $nativeFocusHandle)
                    $private=$snapshot.private
                    $caps=if($private){@{editable=$false;focusable=$false;clickable=$false;invoke=$false;select=$false;scroll=$false;scrollIntoView=$false;toggle=$false;expandCollapse=$false}}else{Get-ElementCapabilities $node $node.Current $native $nativeFocused}
                    # A privacy transition during capability queries invalidates the whole captured label.
                    if(Is-PrivateAncestry $node $rootId){
                        $private=$true;$snapshot.private=$true;$snapshot.name='[password field]'
                        $caps=@{editable=$false;focusable=$false;clickable=$false;invoke=$false;select=$false;scroll=$false;scrollIntoView=$false;toggle=$false;expandCollapse=$false}
                    }
                    $name=$snapshot.name
                    if($name.Length -gt 512){$name=$name.Substring(0,512);$truncated=$true}
                    $index=$elements.Count
                    $elements.Add(@{index=$index;parent=$item.parent;depth=$item.depth;name=$name;
                        controlType=$snapshot.controlType;enabled=$snapshot.enabled;
                        focused=$snapshot.focused;offscreen=$snapshot.offscreen;bounds=$snapshot.bounds;
                        elementId=(Get-ElementId $snapshot $view);nativeClass=if($native){$native.className}else{$null};
                        nativeRole=if($native){$native.role}else{$null};nativeEditKind=if($native){$native.editKind}else{$null};
                        nativeFocused=$nativeFocused;exactFocus=([bool]$focusedId -and $snapshot.runtimeId -ceq $focusedId);
                        capabilities=$caps})
                    if($private){$truncated=$true;continue}
                    $child=$walker.GetFirstChild($node)
                    if($item.depth -ge [int]$request.maxDepth){
                        if($null -ne $child){$truncated=$true}
                        continue
                    }
                    $priorityChild=$null
                    if($snapshot.runtimeId -and $focusPath.ContainsKey($snapshot.runtimeId)){
                        $priorityChild=$focusPath[$snapshot.runtimeId]
                        $priority.Enqueue(@{node=$priorityChild.node;parent=$index;depth=$item.depth+1})
                    }
                    while($null -ne $child){
                        if($priorityChild -and (Get-UiaRuntimeId $child) -ceq $priorityChild.id){$child=$walker.GetNextSibling($child);continue}
                        if($elements.Count+$queue.Count+$priority.Count -ge [int]$request.maxElements){$truncated=$true;break}
                        $queue.Enqueue(@{node=$child;parent=$index;depth=$item.depth+1})
                        $child=$walker.GetNextSibling($child)
                    }
                }
                if($queue.Count -gt 0 -or $priority.Count -gt 0){$truncated=$true}
                if([AIBoardDesktop]::GetForegroundWindow() -ne $h){Fail 'Foreground changed during inspection.'}
                if([AIBoardDesktop]::FocusedControl($h) -ne $nativeFocusHandle -or (Get-UiaRuntimeId ([Windows.Automation.AutomationElement]::FocusedElement)) -cne $focusedId){Fail 'Focus changed during inspection; inspect again.'}
                $result=@{operation=[string]$request.operation;view=$view;nativeFocus=$nativeFocus;truncated=$truncated;elements=@($elements.ToArray())}
                if($request.operation -eq 'snapshot'){
                    $result.image=Capture-AccessibilityImage $request.target $sourceBounds $result.elements ([bool]$request.annotated) $nativeFocusHandle $focusedId
                }
            }
            'paste_text' {
                # The optional focus is part of this same governed operation and mutex.
                # Never refocus after paste or blindly send input to recover.
                if($request.focus -eq $true){Focus-Target $request.target}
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
