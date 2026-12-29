// icloudpd 进程守护启动器（Windows Job Object）
//
// 职责：Node 后端每次启动 icloudpd 时都通过本程序代启，把真实的 icloudpd 进程树放进
// 一个带 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 的 Job Object 中，并等待父 Node 进程。
//   - 父 Node 进程被强杀（tsx watch 的 TerminateProcess、任务管理器结束进程）→ 本程序收到
//     父进程句柄信号 → TerminateJobObject，整棵 icloudpd 进程树立即退出；
//   - 本程序被强杀 / 异常退出 → 最后一个 Job 句柄关闭 → 内核自动杀掉 Job 内全部进程；
//   - 子进程正常退出 → 透传它的退出码，stdout/stderr 仍直接连到 Node 的管道（不改写字节）。
//
// 编译：server/scripts/build-icloudpd-job-runner.ps1（Windows 自带 .NET Framework csc.exe）。
// 用法：icloudpd-job-runner.exe --parent-pid <nodePid> -- <icloudpd.exe> [icloudpd args...]

using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

internal static class Program
{
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint SYNCHRONIZE = 0x00100000;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint WAIT_OBJECT_0 = 0;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int infoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info,
        uint infoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(
        uint nCount,
        IntPtr[] lpHandles,
        bool bWaitAll,
        uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    private static int Main(string[] args)
    {
        if (args.Length < 4 || args[0] != "--parent-pid" || args[2] != "--")
        {
            Console.Error.WriteLine("icloudpd-job-runner: usage: --parent-pid <pid> -- <exe> [args...]");
            return 125;
        }

        int parentPid;
        if (!int.TryParse(args[1], out parentPid) || parentPid <= 0)
        {
            Console.Error.WriteLine("icloudpd-job-runner: invalid parent pid: " + args[1]);
            return 125;
        }

        string exe = args[3];
        StringBuilder cmd = new StringBuilder();
        cmd.Append(QuoteArg(exe));
        for (int i = 4; i < args.Length; i++)
        {
            cmd.Append(' ');
            cmd.Append(QuoteArg(args[i]));
        }

        IntPtr parentHandle = IntPtr.Zero;
        IntPtr job = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        try
        {
            parentHandle = OpenProcess(SYNCHRONIZE, false, parentPid);
            if (parentHandle == IntPtr.Zero)
            {
                Fail("OpenProcess(parent " + parentPid + ")", Marshal.GetLastWin32Error());
                return 125;
            }

            job = CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero)
            {
                Fail("CreateJobObject", Marshal.GetLastWin32Error());
                return 125;
            }

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    ref info,
                    (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
            {
                Fail("SetInformationJobObject", Marshal.GetLastWin32Error());
                return 125;
            }

            IntPtr hIn = GetStdHandle(STD_INPUT_HANDLE);
            IntPtr hOut = GetStdHandle(STD_OUTPUT_HANDLE);
            IntPtr hErr = GetStdHandle(STD_ERROR_HANDLE);
            MakeInheritable(hIn);
            MakeInheritable(hOut);
            MakeInheritable(hErr);

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = hIn;
            si.hStdOutput = hOut;
            si.hStdError = hErr;

            bool created = CreateProcessW(
                exe,
                cmd,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                IntPtr.Zero,
                null,
                ref si,
                out pi);
            if (!created)
            {
                int err = Marshal.GetLastWin32Error();
                Fail("CreateProcess(" + exe + ")", err);
                return err == 2 || err == 3 ? 127 : 126;
            }

            if (!AssignProcessToJobObject(job, pi.hProcess))
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 1);
                Fail("AssignProcessToJobObject", err);
                return 125;
            }

            if (ResumeThread(pi.hThread) == 0xFFFFFFFF)
            {
                int err = Marshal.GetLastWin32Error();
                TerminateJobObject(job, 1);
                Fail("ResumeThread", err);
                return 125;
            }
            CloseHandle(pi.hThread);
            pi.hThread = IntPtr.Zero;

            IntPtr[] waits = new IntPtr[] { pi.hProcess, parentHandle };
            uint wait = WaitForMultipleObjects(2, waits, false, INFINITE);
            if (wait == WAIT_OBJECT_0)
            {
                uint code;
                if (!GetExitCodeProcess(pi.hProcess, out code))
                {
                    Fail("GetExitCodeProcess", Marshal.GetLastWin32Error());
                    return 1;
                }
                // 关闭 Job 句柄：若还有 PyInstaller 子进程等残留，按 KILL_ON_JOB_CLOSE 一并结束
                CloseHandle(job);
                job = IntPtr.Zero;
                return unchecked((int)code);
            }

            if (wait == WAIT_OBJECT_0 + 1)
            {
                // 父 Node 进程已退出（包括 TerminateProcess）：立即终止整个 Job
                TerminateJobObject(job, 1);
                WaitForSingleObject(pi.hProcess, 5000);
                return 1;
            }

            Fail("WaitForMultipleObjects", Marshal.GetLastWin32Error());
            TerminateJobObject(job, 1);
            WaitForSingleObject(pi.hProcess, 5000);
            return 1;
        }
        finally
        {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (job != IntPtr.Zero) CloseHandle(job);
            if (parentHandle != IntPtr.Zero) CloseHandle(parentHandle);
        }
    }

    private static void MakeInheritable(IntPtr handle)
    {
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return;
        SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    }

    private static void Fail(string what, int code)
    {
        Console.Error.WriteLine(
            "icloudpd-job-runner: " + what + " failed: " + new Win32Exception(code).Message + " (code=" + code + ")");
    }

    // Windows 命令行参数转义（CommandLineToArgvW / MSVCRT 规则）
    private static string QuoteArg(string arg)
    {
        if (arg == null) return "\"\"";
        if (arg.Length == 0) return "\"\"";
        bool needQuote = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == ' ' || c == '\t' || c == '"') { needQuote = true; break; }
        }
        if (!needQuote) return arg;

        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
                continue;
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes);
                backslashes = 0;
            }
            sb.Append(c);
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }
}