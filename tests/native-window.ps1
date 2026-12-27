param([int]$ApplicationProcess,[string]$SavePath,[switch]$CloseWindow,[switch]$Isolate,[switch]$CheckIcons,
      [ValidateSet('Inspect','Maximize','Restore','CaptionHit','DoubleClickCaption')][string]$WindowAction,
      [int]$ClientX,[int]$ClientY)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TestWindow {
    private delegate bool EnumProc(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,EnumProc proc,IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd,out Rect rect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd,ref Point point);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder buf,int len);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd,uint msg,IntPtr arg,string text);
    [DllImport("user32.dll",EntryPoint="SendMessageW")] static extern IntPtr WindowMessage(IntPtr hwnd,uint msg,IntPtr arg,IntPtr data);
    public static bool HasBothIcons(IntPtr hwnd) {
        return WindowMessage(hwnd,0x007F,IntPtr.Zero,IntPtr.Zero)!=IntPtr.Zero &&
               WindowMessage(hwnd,0x007F,new IntPtr(1),IntPtr.Zero)!=IntPtr.Zero;
    }
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd,uint msg,IntPtr arg,IntPtr data);
    public static bool SystemCommand(IntPtr hwnd,int command) {
        return PostMessage(hwnd,0x0112,new IntPtr(command),IntPtr.Zero);
    }
    public static bool CaptionAt(IntPtr root,int x,int y,bool doubleClick) {
        // Use physical client coordinates so hit-testing also works on a scaled monitor.
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        var point=new Point{X=x,Y=y};
        if(!ClientToScreen(root,ref point))throw new InvalidOperationException("Cannot map caption coordinates");
        var xy=new IntPtr((point.X & 65535) | ((point.Y & 65535) << 16));
        var caption=IntPtr.Zero;
        EnumChildWindows(root,(hwnd,unused)=>{
            Rect r;
            if(!IsWindowVisible(hwnd) || !GetWindowRect(hwnd,out r) ||
               point.X<r.Left || point.X>=r.Right || point.Y<r.Top || point.Y>=r.Bottom)return true;
            if(WindowMessage(hwnd,0x0084,IntPtr.Zero,xy).ToInt32()!=2)return true; // WM_NCHITTEST, HTCAPTION
            caption=hwnd;return false;
        },IntPtr.Zero);
        return caption!=IntPtr.Zero && (!doubleClick || PostMessage(caption,0x00A3,new IntPtr(2),xy));
    }
    static string ClassName(IntPtr hwnd) {
        var buf=new StringBuilder(100);GetClassName(hwnd,buf,buf.Capacity);return buf.ToString();
    }
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd,IntPtr order,int x,int y,int width,int height,uint flags);
    public static IntPtr MainWindow(int process) {
        var window=IntPtr.Zero;
        EnumWindows((hwnd,data)=>{
            uint pid;GetWindowThreadProcessId(hwnd,out pid);
            if(pid!=(uint)process || ClassName(hwnd)!="Tauri Window")return true;
            window=hwnd;return false;
        },IntPtr.Zero);
        return window;
    }
    public static bool Isolate(int process) {
        var window=MainWindow(process);
        return window!=IntPtr.Zero && SetWindowPos(window,IntPtr.Zero,-20000,-20000,0,0,0x0015);
    }
    public static bool Close(int process) {
        var sent=false;
        EnumWindows((hwnd,data)=>{
            uint pid;GetWindowThreadProcessId(hwnd,out pid);
            if(pid!=(uint)process || ClassName(hwnd)!="Tauri Window")return true;
            sent=PostMessage(hwnd,0x0010,IntPtr.Zero,IntPtr.Zero);return !sent;
        },IntPtr.Zero);
        return sent;
    }
    public static bool Save(int process,string path) {
        var done=false;
        EnumWindows((dialog,data)=>{
            uint pid;GetWindowThreadProcessId(dialog,out pid);
            if(pid!=(uint)process || ClassName(dialog)!="#32770" || !IsWindowVisible(dialog))return true;
            var edit=IntPtr.Zero;var button=IntPtr.Zero;
            EnumChildWindows(dialog,(child,unused)=>{
                if(!IsWindowVisible(child))return true;
                var id=GetDlgCtrlID(child);var type=ClassName(child);
                if((id==1001 || id==1148) && type=="Edit")edit=child;
                if(id==1 && type=="Button")button=child;
                return true;
            },IntPtr.Zero);
            if(edit==IntPtr.Zero || button==IntPtr.Zero)return true;
            if(SendMessage(edit,0x000c,IntPtr.Zero,path)==IntPtr.Zero || !IsWindowEnabled(button))return true;
            done=PostMessage(dialog,0x0111,new IntPtr(1),button);
            return !done;
        },IntPtr.Zero);
        return done;
    }
}
'@
if ($WindowAction) {
    $window=[TestWindow]::MainWindow($ApplicationProcess)
    if ($window -eq [IntPtr]::Zero) {throw "Test window not found for $ApplicationProcess"}
    if ($WindowAction -in 'CaptionHit','DoubleClickCaption') {
        [TestWindow]::CaptionAt($window,$ClientX,$ClientY,($WindowAction -eq 'DoubleClickCaption')) | ConvertTo-Json
    } elseif ($WindowAction -eq 'Inspect') {
        $bounds=New-Object TestWindow+Rect
        $origin=New-Object TestWindow+Point
        if (![TestWindow]::GetWindowRect($window,[ref]$bounds) -or
            ![TestWindow]::ClientToScreen($window,[ref]$origin)) {throw 'Cannot inspect window frame'}
        [pscustomobject]@{
            maximized=[TestWindow]::IsZoomed($window); minimized=[TestWindow]::IsIconic($window)
            width=$bounds.Right-$bounds.Left; height=$bounds.Bottom-$bounds.Top
            topInset=$origin.Y-$bounds.Top; leftInset=$origin.X-$bounds.Left
        } | ConvertTo-Json -Compress
    } else {
        $command=if ($WindowAction -eq 'Maximize') {0xF030} else {0xF120}
        if (![TestWindow]::SystemCommand($window,$command)) {throw "Cannot $WindowAction the test window"}
    }
    exit 0
}
if ($CheckIcons) {
    $window=[TestWindow]::MainWindow($ApplicationProcess)
    if ($window -ne [IntPtr]::Zero -and [TestWindow]::HasBothIcons($window)) {exit 0}
    throw "Expected explicit small and large window icons for $ApplicationProcess"
}
if ($Isolate) {
    if ([TestWindow]::Isolate($ApplicationProcess)) {exit 0}
    throw "Test window not found for $ApplicationProcess"
}
if ($CloseWindow) {
    if ([TestWindow]::Close($ApplicationProcess)) {exit 0}
    throw "Main application window not found for $ApplicationProcess"
}
$expires = [DateTime]::UtcNow.AddSeconds(25)
do {
    if ([TestWindow]::Save($ApplicationProcess,$SavePath)) { exit 0 }
    Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $expires)
throw "File dialog not found for application process $ApplicationProcess"
