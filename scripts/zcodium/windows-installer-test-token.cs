using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class WindowsInstallerTestToken
{
    private const int TokenAdjustPrivileges = 0x20;
    private const uint PrivilegeRemoved = 0x04;
    private const int ErrorNotAllAssigned = 1300;

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenPrivileges
    {
        public uint PrivilegeCount;
        public Luid Luid;
        public uint Attributes;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LookupPrivilegeValue(string system, string name, out Luid luid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(
        IntPtr token, bool disableAll, ref TokenPrivileges state, int bufferLength,
        IntPtr previousState, IntPtr returnLength);

    public static void RemoveDebugPrivilege()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TokenAdjustPrivileges, out token))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            Luid debug;
            if (!LookupPrivilegeValue(null, "SeDebugPrivilege", out debug))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            var state = new TokenPrivileges { PrivilegeCount = 1, Luid = debug, Attributes = PrivilegeRemoved };
            var ok = AdjustTokenPrivileges(token, false, ref state, 0, IntPtr.Zero, IntPtr.Zero);
            int error = Marshal.GetLastWin32Error();
            // 非管理员令牌可能本来就不拥有调试权限；这与移除后的状态等价。
            if (!ok || (error != 0 && error != ErrorNotAllAssigned))
                throw new Win32Exception(error);
        }
        finally
        {
            CloseHandle(token);
        }
    }
}
