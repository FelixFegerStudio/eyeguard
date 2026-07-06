param([string]$action = "show")

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EyeGuardTaskbar {
    [DllImport("user32.dll")]
    public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
    [DllImport("user32.dll")]
    public static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);
    [DllImport("user32.dll")]
    public static extern int ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@

$cmdShow = if ($action -eq "hide") { 0 } else { 5 }  # 0 = SW_HIDE, 5 = SW_SHOW

# Main taskbar
$primary = [EyeGuardTaskbar]::FindWindow("Shell_TrayWnd", $null)
if ($primary -ne [IntPtr]::Zero) {
    [EyeGuardTaskbar]::ShowWindow($primary, $cmdShow) | Out-Null
}

# Taskbars on any additional monitors
$secondary = [EyeGuardTaskbar]::FindWindowEx([IntPtr]::Zero, [IntPtr]::Zero, "Shell_SecondaryTrayWnd", $null)
while ($secondary -ne [IntPtr]::Zero) {
    [EyeGuardTaskbar]::ShowWindow($secondary, $cmdShow) | Out-Null
    $secondary = [EyeGuardTaskbar]::FindWindowEx([IntPtr]::Zero, $secondary, "Shell_SecondaryTrayWnd", $null)
}
