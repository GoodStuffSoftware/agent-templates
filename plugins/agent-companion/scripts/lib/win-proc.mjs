// win-proc.mjs: the native process sampler for the resource queue (Windows).
//
// What it replaces: a hidden `powershell.exe Get-CimInstance Win32_Process` per sample (0.4 to 1 s of cpu each),
// `netstat -ano` for listening ports and, for the sampler tick, nothing else. One small C# helper (ac-proc)
// reads the same data from one NtQuerySystemInformation(SystemProcessInformation) call, the way psutil and
// Process Explorer do: no per-process handle for cpu, time, memory or I/O, no elevation, about 10 to 20 ms.
//
// The helper is compiled once, with the csc.exe that ships with Windows (.NET Framework 4.x, no SDK, no
// Add-Type, no PowerShell host), into <state dir>/cache/ac-proc-<hash of the source>.exe. Everything here
// spawns with windowsHide: true. Every failure (no csc, AppLocker or WDAC, Defender quarantine, a crash, a
// timeout) returns null, and the callers fall back to the PowerShell and netstat paths they had before. A
// failed compile or a helper that keeps failing is remembered for the process lifetime: no retry per tick.
//
// Shapes. Helper rows are {p, pp, n, e, c, w, k, s, io}: pid, parent pid, image name, exe path, command line,
// working set bytes, pv = private committed bytes (PrivatePageCount), kernel+user time in 100 ns units, creation time in epoch ms, I/O bytes. parseRows() turns
// them into the reaper's table shape; toProcessTable() into the sampler's.
//
// CLI: `node win-proc.mjs --selftest` measures the helper against the old PowerShell path (read-only).

import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';

// C# 5 only: the csc.exe that ships with Windows is the .NET Framework 4 compiler (no ?., no $"", no =>).
export const AC_PROC_SOURCE = String.raw`using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class AcProc
{
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int ret);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, StringBuilder sb, ref int size);
    [DllImport("iphlpapi.dll", SetLastError = true)]
    static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int af, int cls, int reserved);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenJobObjectW(int access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr buf, int len, out int ret);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr buf, int len);

    const int JOB_CPU_RATE_CLASS = 15;
    const int CPU_RATE_ENABLE = 1;
    const int CPU_RATE_WEIGHT_BASED = 2;
    const int CPU_RATE_HARD_CAP = 4;
    const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const int PROCESS_SET_QUOTA = 0x0100;
    const int PROCESS_TERMINATE = 0x0001;
    const int JOB_OBJECT_QUERY = 0x0004;
    const long EPOCH_DIFF_MS = 11644473600000L;

    static void Esc(StringBuilder sb, string s)
    {
        sb.Append('"');
        if (s != null)
        {
            foreach (char c in s)
            {
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
        }
        sb.Append('"');
    }

    static string CommandLine(IntPtr h)
    {
        int size = 4096;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                int ret;
                int st = NtQueryInformationProcess(h, 60, buf, size, out ret);
                if (st == 0)
                {
                    int bytes = Marshal.ReadInt16(buf, 0) & 0xFFFF;
                    IntPtr p = Marshal.ReadIntPtr(buf, IntPtr.Size == 8 ? 8 : 4);
                    if (bytes == 0 || p == IntPtr.Zero) return "";
                    return Marshal.PtrToStringUni(p, bytes / 2);
                }
                if (ret > size) { size = ret + 64; continue; }
                return "";
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        return "";
    }

    static string ExePath(IntPtr h)
    {
        StringBuilder sb = new StringBuilder(1024);
        int size = sb.Capacity;
        return QueryFullProcessImageNameW(h, 0, sb, ref size) ? sb.ToString() : "";
    }

    // A process's command line and exe path never change, so a serve helper reads them once per (pid, creation time).
    static System.Collections.Generic.Dictionary<string, string[]> cache = new System.Collections.Generic.Dictionary<string, string[]>();

    static string Snap()
    {
        System.Collections.Generic.Dictionary<string, string[]> keep = new System.Collections.Generic.Dictionary<string, string[]>();
        int size = 1 << 20;
        IntPtr buf = IntPtr.Zero;
        try
        {
            for (int attempt = 0; attempt < 8; attempt++)
            {
                buf = Marshal.AllocHGlobal(size);
                int ret;
                int st = NtQuerySystemInformation(5, buf, size, out ret);
                if (st == 0) break;
                Marshal.FreeHGlobal(buf); buf = IntPtr.Zero;
                if (st == unchecked((int)0xC0000004)) size = Math.Max(size * 2, ret + (1 << 16));
                else throw new InvalidOperationException("NtQuerySystemInformation " + st.ToString("x"));
            }
            if (buf == IntPtr.Zero) throw new InvalidOperationException("process list kept growing");
            StringBuilder sb = new StringBuilder(1 << 16);
            sb.Append('[');
            int off = 0;
            bool first = true;
            while (true)
            {
                int next = Marshal.ReadInt32(buf, off);
                long create = Marshal.ReadInt64(buf, off + 32);
                long user = Marshal.ReadInt64(buf, off + 40);
                long kernel = Marshal.ReadInt64(buf, off + 48);
                int nameLen = Marshal.ReadInt16(buf, off + 56) & 0xFFFF;
                IntPtr namePtr = Marshal.ReadIntPtr(buf, off + 64);
                long pid = Marshal.ReadIntPtr(buf, off + 80).ToInt64();
                long ppid = Marshal.ReadIntPtr(buf, off + 88).ToInt64();
                long ws = Marshal.ReadIntPtr(buf, off + 144).ToInt64();
                long pv = Marshal.ReadIntPtr(buf, off + 200).ToInt64(); // PrivatePageCount: committed private bytes
                long io = Marshal.ReadInt64(buf, off + 232) + Marshal.ReadInt64(buf, off + 240) + Marshal.ReadInt64(buf, off + 248);
                string name = pid == 0 ? "System Idle Process" : (namePtr == IntPtr.Zero || nameLen == 0 ? "" : Marshal.PtrToStringUni(namePtr, nameLen / 2));
                string cmd = "", exe = "";
                if (pid > 4)
                {
                    string key = pid.ToString() + ":" + create.ToString();
                    string[] hit;
                    if (cache.TryGetValue(key, out hit)) { cmd = hit[0]; exe = hit[1]; }
                    else
                    {
                        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (int)pid);
                        if (h != IntPtr.Zero)
                        {
                            try { cmd = CommandLine(h); exe = ExePath(h); } catch (Exception) { }
                            CloseHandle(h);
                        }
                        hit = new string[] { cmd, exe };
                    }
                    keep[key] = hit;
                }
                if (!first) sb.Append(',');
                first = false;
                sb.Append("{\"p\":").Append(pid).Append(",\"pp\":").Append(ppid).Append(",\"n\":");
                Esc(sb, name);
                sb.Append(",\"e\":"); Esc(sb, exe);
                sb.Append(",\"c\":"); Esc(sb, cmd);
                sb.Append(",\"w\":").Append(ws).Append(",\"pv\":").Append(pv).Append(",\"k\":").Append(user + kernel);
                sb.Append(",\"s\":").Append(create > 0 ? (create / 10000 - EPOCH_DIFF_MS).ToString() : "null");
                sb.Append(",\"io\":").Append(io).Append('}');
                if (next == 0) break;
                off += next;
            }
            sb.Append(']');
            cache = keep;
            return sb.ToString();
        }
        finally { if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf); }
    }

    static int Port(int raw) { return ((raw & 0xFF) << 8) | ((raw >> 8) & 0xFF); }

    static void Listeners(StringBuilder sb, int af, ref bool first)
    {
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, false, af, 3, 0);
        for (int attempt = 0; attempt < 5; attempt++)
        {
            IntPtr buf = Marshal.AllocHGlobal(size + 4096);
            try
            {
                int sz = size + 4096;
                int rc = GetExtendedTcpTable(buf, ref sz, false, af, 3, 0);
                if (rc == 122) { size = sz; continue; }
                if (rc != 0) return;
                int n = Marshal.ReadInt32(buf, 0);
                int rowLen = af == 2 ? 24 : 56;
                for (int i = 0; i < n; i++)
                {
                    int o = 4 + i * rowLen;
                    int port, pid;
                    if (af == 2) { port = Port(Marshal.ReadInt32(buf, o + 8)); pid = Marshal.ReadInt32(buf, o + 20); }
                    else { port = Port(Marshal.ReadInt32(buf, o + 20)); pid = Marshal.ReadInt32(buf, o + 52); }
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append("{\"port\":").Append(port).Append(",\"pid\":").Append(pid).Append('}');
                }
                return;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
    }

    static string Ports()
    {
        StringBuilder sb = new StringBuilder();
        sb.Append('[');
        bool first = true;
        Listeners(sb, 2, ref first);
        Listeners(sb, 23, ref first);
        sb.Append(']');
        return sb.ToString();
    }

    static string Self()
    {
        double ms = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds;
        return "{\"cpuMs\":" + ms.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) + "}";
    }

    // ---- lease job (leg B): one Job Object per wrapper, created with no limits at all (no kill on close, no breakaway
    // flags), holding the wrapper itself, so every process the wrapper starts, detached or orphaned or not, is a member.
    // It nests below the job Node makes for its children, which DOES kill on close: see keepmembers, called at an orderly end.
    static IntPtr job = IntPtr.Zero;

    static string Fail(string what, int err)
    {
        string hint = err == 5 ? " (access denied: the wrapper may sit in a job that does not allow nesting)" : "";
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"ok\":false,\"reason\":");
        Esc(sb, what + " failed, Win32 error " + err + hint);
        sb.Append('}');
        return sb.ToString();
    }

    static string JobQuery(bool wrap)
    {
        if (job == IntPtr.Zero) return "{\"ok\":false,\"reason\":\"no job in this helper\"}";
        return JobQueryOf(job, wrap);
    }

    static string JobQueryOf(IntPtr h, bool wrap)
    {
        IntPtr buf = Marshal.AllocHGlobal(48);
        try
        {
            int ret;
            if (!QueryInformationJobObject(h, 1, buf, 48, out ret)) return Fail("QueryInformationJobObject", Marshal.GetLastWin32Error());
            long user = Marshal.ReadInt64(buf, 0);
            long kernel = Marshal.ReadInt64(buf, 8);
            int total = Marshal.ReadInt32(buf, 36);
            int active = Marshal.ReadInt32(buf, 40);
            string pids = JobPids(h);
            StringBuilder sb = new StringBuilder();
            sb.Append(wrap ? "{\"ok\":true,\"q\":{" : "{\"ok\":true,");
            sb.Append("\"cpuMs\":").Append(((user + kernel) / 10000.0).ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
            sb.Append(",\"total\":").Append(total).Append(",\"active\":").Append(active).Append(",\"pids\":").Append(pids);
            sb.Append(",\"rate\":").Append(JobRateOf(h));
            sb.Append(wrap ? "}}" : "}");
            return sb.ToString();
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    // The job's CPU rate control as {"flags":n,"value":n} (flags 0 = none), "null" when it cannot be read.
    static string JobRateOf(IntPtr h)
    {
        IntPtr buf = Marshal.AllocHGlobal(8);
        try
        {
            int ret;
            if (!QueryInformationJobObject(h, JOB_CPU_RATE_CLASS, buf, 8, out ret)) return "null";
            return "{\"flags\":" + Marshal.ReadInt32(buf, 0) + ",\"value\":" + Marshal.ReadInt32(buf, 4) + "}";
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    // jobrate weight 1..9 | cap 1..10000 (percent x 100 of the whole machine) | off (back to the neutral weight 5).
    static string JobRate(string mode, int value)
    {
        if (job == IntPtr.Zero) return "{\"ok\":false,\"reason\":\"no job in this helper\"}";
        int flags;
        if (mode == "weight") { if (value < 1 || value > 9) return "{\"ok\":false,\"reason\":\"weight must be 1 to 9\"}"; flags = CPU_RATE_ENABLE | CPU_RATE_WEIGHT_BASED; }
        else if (mode == "cap") { if (value < 1 || value > 10000) return "{\"ok\":false,\"reason\":\"cap must be 1 to 10000\"}"; flags = CPU_RATE_ENABLE | CPU_RATE_HARD_CAP; }
        else if (mode == "off") { flags = CPU_RATE_ENABLE | CPU_RATE_WEIGHT_BASED; value = 5; }
        else return "{\"ok\":false,\"reason\":\"unknown rate mode\"}";
        IntPtr buf = Marshal.AllocHGlobal(8);
        try
        {
            Marshal.WriteInt32(buf, 0, flags);
            Marshal.WriteInt32(buf, 4, value);
            if (!SetInformationJobObject(job, JOB_CPU_RATE_CLASS, buf, 8)) return Fail("SetInformationJobObject (cpu rate)", Marshal.GetLastWin32Error());
            return "{\"ok\":true}";
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    // Live members, "null" when the list cannot be read. The buffer grows on ERROR_MORE_DATA (234).
    static string JobPids(IntPtr h)
    {
        int cap = 256;
        for (int attempt = 0; attempt < 5; attempt++)
        {
            int size = 8 + cap * IntPtr.Size;
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                int ret;
                bool ok = QueryInformationJobObject(h, 3, buf, size, out ret);
                int err = ok ? 0 : Marshal.GetLastWin32Error();
                int assigned = Marshal.ReadInt32(buf, 0);
                if (!ok && err == 234) { cap = Math.Max(cap * 2, assigned + 64); continue; }
                if (!ok) return "null";
                int n = Marshal.ReadInt32(buf, 4);
                StringBuilder sb = new StringBuilder();
                sb.Append('[');
                for (int i = 0; i < n; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append(Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64());
                }
                sb.Append(']');
                return sb.ToString();
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        return "null";
    }

    static string JobCreate(string name, int pid)
    {
        if (job != IntPtr.Zero) return "{\"ok\":false,\"reason\":\"this helper already holds a job\"}";
        IntPtr h = CreateJobObjectW(IntPtr.Zero, name);
        int cerr = Marshal.GetLastWin32Error();
        if (h == IntPtr.Zero) return Fail("CreateJobObject", cerr);
        if (cerr == 183) { CloseHandle(h); return Fail("CreateJobObject (the job name is taken)", cerr); }
        IntPtr p = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid);
        if (p == IntPtr.Zero) { int e = Marshal.GetLastWin32Error(); CloseHandle(h); return Fail("OpenProcess on the wrapper", e); }
        bool ok = AssignProcessToJobObject(h, p);
        int aerr = ok ? 0 : Marshal.GetLastWin32Error();
        CloseHandle(p);
        if (!ok) { CloseHandle(h); return Fail("AssignProcessToJobObject", aerr); }
        job = h;
        return JobQuery(true);
    }

    // ---- keepmembers: at an orderly end, take kill-on-close off the job Node (libuv) made for its children. The wrapper
    // sits in that job (it is the first non-detached spawn's job) and the lease job nests below it, so every lease member
    // is also a member of it and would die when the wrapper ends and the job closes. Only a job that has libuv's flags
    // AND holds the wrapper is touched. Reads the wrapper's handle table by value (about 200 handles, 0 to 1 ms).
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DuplicateHandle(IntPtr srcProc, IntPtr src, IntPtr dstProc, out IntPtr dst, int access, bool inherit, int options);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessHandleCount(IntPtr p, out int count);
    const int PROCESS_DUP_HANDLE = 0x0040;
    const int JOB_OBJECT_SET_ATTRIBUTES = 0x0002;
    const int JOB_EXTENDED_LIMIT_CLASS = 9;
    const int EXT_LIMIT_BYTES = 144; // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64
    const int JOB_LIMIT_KILL_ON_CLOSE = 0x2000;
    const int LIBUV_JOB_FLAGS = 0x3000; // kill on close + silent breakaway: the job Node makes for its children
    const int MAX_HANDLE_VALUE = 0x100000;
    static string KeepMembers(int pid)
    {
        IntPtr p = OpenProcess(PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (p == IntPtr.Zero) return Fail("OpenProcess on the wrapper", Marshal.GetLastWin32Error());
        IntPtr buf = Marshal.AllocHGlobal(EXT_LIMIT_BYTES);
        try
        {
            int open, seen = 0, cleared = 0;
            if (!GetProcessHandleCount(p, out open)) return Fail("GetProcessHandleCount", Marshal.GetLastWin32Error());
            for (int v = 4; v < MAX_HANDLE_VALUE && seen < open; v += 4)
            {
                IntPtr h;
                if (!DuplicateHandle(p, new IntPtr(v), new IntPtr(-1), out h, JOB_OBJECT_QUERY | JOB_OBJECT_SET_ATTRIBUTES, false, 0))
                {
                    if (Marshal.GetLastWin32Error() != 6) seen++; // 6 = no handle with this value
                    continue;
                }
                seen++;
                try
                {
                    int ret; bool member;
                    if (!QueryInformationJobObject(h, JOB_EXTENDED_LIMIT_CLASS, buf, EXT_LIMIT_BYTES, out ret)) continue; // not a job
                    int flags = Marshal.ReadInt32(buf, 16); // BasicLimitInformation.LimitFlags
                    if ((flags & LIBUV_JOB_FLAGS) != LIBUV_JOB_FLAGS) continue;
                    if (!IsProcessInJob(p, h, out member) || !member) continue;
                    Marshal.WriteInt32(buf, 16, flags & ~JOB_LIMIT_KILL_ON_CLOSE);
                    if (!SetInformationJobObject(h, JOB_EXTENDED_LIMIT_CLASS, buf, EXT_LIMIT_BYTES)) return Fail("SetInformationJobObject (kill on close)", Marshal.GetLastWin32Error());
                    cleared++;
                }
                finally { CloseHandle(h); }
            }
            return "{\"ok\":true,\"cleared\":" + cleared + "}";
        }
        finally { Marshal.FreeHGlobal(buf); CloseHandle(p); }
    }

    // Read-only: open a job by name (any process in the session can, for the Local\ namespace) and list its members.
    static string JobPidsByName(string name)
    {
        IntPtr h = OpenJobObjectW(JOB_OBJECT_QUERY, false, name);
        int err = Marshal.GetLastWin32Error();
        if (h == IntPtr.Zero) return Fail("OpenJobObject", err);
        try { return JobQueryOf(h, false); }
        finally { CloseHandle(h); }
    }

    // ---- end: stop vetted processes. Arguments: pid:start[:job] ..., in the order given. Per entry the process is opened
    // ONCE; its start time is read on that handle (epoch ms, the same figure the snapshot gives, 1 ms of slack for rounding),
    // the optional job membership is checked on that handle, and the same handle is used to end it. One reply row per entry:
    // r = ended | gone | other_start | not_in_job | no_rights | failed | refused | bad_entry, err = Win32 error when there is one.
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr h, out long create, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr p, IntPtr job, out bool result);

    static bool StillRunning(IntPtr h)
    {
        uint code;
        return !GetExitCodeProcess(h, out code) || code == 259;
    }

    static string EndRow(long pid, string r, int err, long seen)
    {
        string s = "{\"p\":" + pid + ",\"r\":\"" + r + "\"";
        if (err != 0) s += ",\"err\":" + err;
        if (seen != 0) s += ",\"s\":" + seen;
        return s + "}";
    }

    static string EndOne(string entry)
    {
        string[] f = entry.Split(':');
        long pid, start;
        if (f.Length < 2 || f.Length > 3 || !long.TryParse(f[0], out pid) || !long.TryParse(f[1], out start)) return EndRow(0, "bad_entry", 0, 0);
        if (pid <= 4 || pid > int.MaxValue) return EndRow(pid, "refused", 0, 0);
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, false, (int)pid);
        if (h == IntPtr.Zero)
        {
            int oe = Marshal.GetLastWin32Error();
            return oe == 87 ? EndRow(pid, "gone", 0, 0) : EndRow(pid, "no_rights", oe, 0);
        }
        try
        {
            if (!StillRunning(h)) return EndRow(pid, "gone", 0, 0);
            long create, exit, kernel, user;
            if (!GetProcessTimes(h, out create, out exit, out kernel, out user)) return EndRow(pid, "no_rights", Marshal.GetLastWin32Error(), 0);
            long seen = create / 10000 - EPOCH_DIFF_MS;
            if (Math.Abs(seen - start) > 1) return EndRow(pid, "other_start", 0, seen);
            if (f.Length == 3)
            {
                IntPtr jh = OpenJobObjectW(JOB_OBJECT_QUERY, false, f[2]);
                if (jh == IntPtr.Zero)
                {
                    int je = Marshal.GetLastWin32Error();
                    return je == 2 ? EndRow(pid, "not_in_job", 0, 0) : EndRow(pid, "no_rights", je, 0);
                }
                try
                {
                    bool inJob;
                    if (!IsProcessInJob(h, jh, out inJob)) return EndRow(pid, "no_rights", Marshal.GetLastWin32Error(), 0);
                    if (!inJob) return EndRow(pid, "not_in_job", 0, 0);
                }
                finally { CloseHandle(jh); }
            }
            if (TerminateProcess(h, 1)) return EndRow(pid, "ended", 0, 0);
            int te = Marshal.GetLastWin32Error();
            if (!StillRunning(h)) return EndRow(pid, "gone", 0, 0);
            return EndRow(pid, te == 5 ? "no_rights" : "failed", te, 0);
        }
        finally { CloseHandle(h); }
    }

    static string End(string[] a)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append('[');
        for (int i = 1; i < a.Length; i++)
        {
            if (i > 1) sb.Append(',');
            string row;
            try { row = EndOne(a[i]); } catch (Exception) { row = EndRow(0, "bad_entry", 0, 0); }
            sb.Append(row);
        }
        sb.Append(']');
        return sb.ToString();
    }

    // ---- suspend / resume: same entry format and checks as end (pid:start, one handle, start time must match). Never the
    // helper itself, its parent (the wrapper) or pid 4 and below. r = suspended | resumed | gone | other_start | no_rights | failed | refused | bad_entry.
    [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr h);
    [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr h);
    const int PROCESS_SUSPEND_RESUME = 0x0800;

    static long ParentPid()
    {
        IntPtr buf = Marshal.AllocHGlobal(64);
        try
        {
            int ret;
            if (NtQueryInformationProcess(new IntPtr(-1), 0, buf, IntPtr.Size == 8 ? 48 : 24, out ret) != 0) return -1;
            return Marshal.ReadIntPtr(buf, IntPtr.Size == 8 ? 40 : 20).ToInt64();
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    // True when the process has threads and every one is suspended (ThreadState 5 = waiting, WaitReason 5 = suspended), read from
    // the process list: SYSTEM_PROCESS_INFORMATION has NumberOfThreads at +4 and the thread rows (80 bytes each, 64-bit) at +256.
    // A suspend of such a process is refused, so a pause never stacks and one resume always brings the process back.
    static bool AllSuspended(long pid)
    {
        if (IntPtr.Size != 8) return false;
        int size = 1 << 20;
        for (int attempt = 0; attempt < 8; attempt++)
        {
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                int ret;
                int st = NtQuerySystemInformation(5, buf, size, out ret);
                if (st == unchecked((int)0xC0000004)) { size = Math.Max(size * 2, ret + (1 << 16)); continue; }
                if (st != 0) return false;
                int off = 0;
                while (true)
                {
                    int next = Marshal.ReadInt32(buf, off);
                    if (Marshal.ReadIntPtr(buf, off + 80).ToInt64() == pid)
                    {
                        int n = Marshal.ReadInt32(buf, off + 4);
                        if (n <= 0) return false;
                        for (int i = 0; i < n; i++)
                        {
                            int t = off + 256 + i * 80;
                            if (Marshal.ReadInt32(buf, t + 68) != 5 || Marshal.ReadInt32(buf, t + 72) != 5) return false;
                        }
                        return true;
                    }
                    if (next == 0) return false;
                    off += next;
                }
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        return false;
    }

    static string PauseOne(string entry, bool suspend, long self, long parent)
    {
        string[] f = entry.Split(':');
        long pid, start;
        if (f.Length != 2 || !long.TryParse(f[0], out pid) || !long.TryParse(f[1], out start)) return EndRow(0, "bad_entry", 0, 0);
        if (pid <= 4 || pid > int.MaxValue || pid == self || pid == parent) return EndRow(pid, "refused", 0, 0);
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SUSPEND_RESUME, false, (int)pid);
        if (h == IntPtr.Zero)
        {
            int oe = Marshal.GetLastWin32Error();
            return oe == 87 ? EndRow(pid, "gone", 0, 0) : EndRow(pid, "no_rights", oe, 0);
        }
        try
        {
            if (!StillRunning(h)) return EndRow(pid, "gone", 0, 0);
            long create, exit, kernel, user;
            if (!GetProcessTimes(h, out create, out exit, out kernel, out user)) return EndRow(pid, "no_rights", Marshal.GetLastWin32Error(), 0);
            long seen = create / 10000 - EPOCH_DIFF_MS;
            if (Math.Abs(seen - start) > 1) return EndRow(pid, "other_start", 0, seen);
            if (suspend && AllSuspended(pid)) return EndRow(pid, "refused", 0, 0);
            int st = suspend ? NtSuspendProcess(h) : NtResumeProcess(h);
            if (st == 0) return EndRow(pid, suspend ? "suspended" : "resumed", 0, 0);
            return EndRow(pid, st == unchecked((int)0xC0000022) ? "no_rights" : "failed", st, 0);
        }
        finally { CloseHandle(h); }
    }

    static string Pause(string[] a, bool suspend)
    {
        long self = Process.GetCurrentProcess().Id;
        long parent = ParentPid();
        StringBuilder sb = new StringBuilder();
        sb.Append('[');
        for (int i = 1; i < a.Length; i++)
        {
            if (i > 1) sb.Append(',');
            string row;
            try { row = PauseOne(a[i], suspend, self, parent); } catch (Exception) { row = EndRow(0, "bad_entry", 0, 0); }
            sb.Append(row);
        }
        sb.Append(']');
        return sb.ToString();
    }

    // ---- gpu: read the card through PDH (English counter names, raw values, no elevation, no PowerShell). The card is the
    // adapter with the most dedicated memory in use; one counter row exists per (pid, adapter), so only that adapter's rows are
    // kept. A per-process memory figure above the card's total is a known counter bug: it is dropped (m = -1), not clamped.
    // Reply: {card:false, why} or {card:true, t (epoch ms), total, used (bytes), procs:[{p, n, s, m, e:{engine: running time, 100 ns}}]}.
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhOpenQueryW(string src, IntPtr user, out IntPtr q);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhAddEnglishCounterW(IntPtr q, string path, IntPtr user, out IntPtr c);
    [DllImport("pdh.dll")] static extern int PdhCollectQueryData(IntPtr q);
    [DllImport("pdh.dll")] static extern int PdhGetRawCounterArrayW(IntPtr c, ref int size, out int count, IntPtr buf);
    [DllImport("pdh.dll")] static extern int PdhCloseQuery(IntPtr q);

    class GpuItem { public string name; public long v; public long ts; }
    class GpuProc { public long pid; public long mem = 0; public System.Collections.Generic.Dictionary<string, long> eng = new System.Collections.Generic.Dictionary<string, long>(); }

    static string NoCard(string why)
    {
        StringBuilder sb = new StringBuilder("{\"card\":false,\"why\":");
        Esc(sb, why);
        return sb.Append('}').ToString();
    }

    static System.Collections.Generic.List<GpuItem> RawItems(IntPtr counter)
    {
        System.Collections.Generic.List<GpuItem> list = new System.Collections.Generic.List<GpuItem>();
        int size = 0, count;
        int st = PdhGetRawCounterArrayW(counter, ref size, out count, IntPtr.Zero);
        for (int attempt = 0; attempt < 4 && st == unchecked((int)0x800007D2); attempt++)
        {
            size += 4096;
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                int sz = size;
                st = PdhGetRawCounterArrayW(counter, ref sz, out count, buf);
                if (st == 0)
                {
                    for (int i = 0; i < count; i++)
                    {
                        int o = i * 48; // PDH_RAW_COUNTER_ITEM_W: name pointer, then a raw counter at +8 (status, time stamp, value)
                        int cs = Marshal.ReadInt32(buf, o + 8);
                        if (cs != 0 && cs != 1) continue;
                        IntPtr np = Marshal.ReadIntPtr(buf, o);
                        if (np == IntPtr.Zero) continue;
                        GpuItem it = new GpuItem();
                        it.name = Marshal.PtrToStringUni(np);
                        it.ts = Marshal.ReadInt64(buf, o + 12);
                        it.v = Marshal.ReadInt64(buf, o + 24);
                        list.Add(it);
                    }
                    return list;
                }
                size = sz;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        return list;
    }

    static string LuidOf(string name)
    {
        int i = name.IndexOf("luid_");
        if (i < 0) return null;
        int j = name.IndexOf("_phys", i);
        return j < 0 ? name.Substring(i + 5) : name.Substring(i + 5, j - i - 5);
    }

    static long PidOf(string name)
    {
        if (!name.StartsWith("pid_")) return -1;
        int j = name.IndexOf('_', 4);
        long p;
        return j > 4 && long.TryParse(name.Substring(4, j - 4), out p) ? p : -1;
    }

    static long CardTotal()
    {
        long best = 0;
        try
        {
            using (Microsoft.Win32.RegistryKey cls = Microsoft.Win32.Registry.LocalMachine.OpenSubKey("SYSTEM\\CurrentControlSet\\Control\\Class\\{" + string.Join("-", new string[] { "4d36" + "e968", "e325", "11ce", "bfc1", "0800" + "2be1" + "0318" }) + "}"))
            {
                if (cls == null) return 0;
                foreach (string sub in cls.GetSubKeyNames())
                {
                    try
                    {
                        using (Microsoft.Win32.RegistryKey k = cls.OpenSubKey(sub))
                        {
                            object v = k == null ? null : k.GetValue("HardwareInformation.qwMemorySize");
                            long n = 0;
                            if (v is long) n = (long)v;
                            else if (v is int) n = (int)v & 0xFFFFFFFFL;
                            else if (v is byte[] && ((byte[])v).Length >= 8) n = BitConverter.ToInt64((byte[])v, 0);
                            if (n > best) best = n;
                        }
                    }
                    catch (Exception) { }
                }
            }
        }
        catch (Exception) { }
        return best;
    }

    // Name and start time (epoch ms) per pid from the process list: one call, no handle on any process.
    static System.Collections.Generic.Dictionary<long, string[]> NamesOf(System.Collections.Generic.HashSet<long> want)
    {
        System.Collections.Generic.Dictionary<long, string[]> res = new System.Collections.Generic.Dictionary<long, string[]>();
        int size = 1 << 20;
        IntPtr buf = IntPtr.Zero;
        try
        {
            for (int attempt = 0; attempt < 8; attempt++)
            {
                buf = Marshal.AllocHGlobal(size);
                int ret;
                int st = NtQuerySystemInformation(5, buf, size, out ret);
                if (st == 0) break;
                Marshal.FreeHGlobal(buf); buf = IntPtr.Zero;
                if (st == unchecked((int)0xC0000004)) size = Math.Max(size * 2, ret + (1 << 16));
                else return res;
            }
            if (buf == IntPtr.Zero) return res;
            int off = 0;
            while (true)
            {
                int next = Marshal.ReadInt32(buf, off);
                long pid = Marshal.ReadIntPtr(buf, off + 80).ToInt64();
                if (want.Contains(pid))
                {
                    long create = Marshal.ReadInt64(buf, off + 32);
                    int nameLen = Marshal.ReadInt16(buf, off + 56) & 0xFFFF;
                    IntPtr namePtr = Marshal.ReadIntPtr(buf, off + 64);
                    string name = pid == 0 ? "System Idle Process" : (namePtr == IntPtr.Zero || nameLen == 0 ? "" : Marshal.PtrToStringUni(namePtr, nameLen / 2));
                    res[pid] = new string[] { name, create > 0 ? (create / 10000 - EPOCH_DIFF_MS).ToString() : "null" };
                }
                if (next == 0) break;
                off += next;
            }
        }
        finally { if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf); }
        return res;
    }

    static long ToUtcFileTime(long local)
    {
        try
        {
            DateTime d = DateTime.SpecifyKind(DateTime.FromFileTimeUtc(local), DateTimeKind.Unspecified);
            return TimeZoneInfo.ConvertTimeToUtc(d, TimeZoneInfo.Local).ToFileTimeUtc();
        }
        catch (Exception) { return DateTime.UtcNow.ToFileTimeUtc(); }
    }

    static string Gpu()
    {
        if (IntPtr.Size != 8) return NoCard("raw counter layouts are known for 64-bit only");
        IntPtr q = IntPtr.Zero;
        try
        {
            if (PdhOpenQueryW(null, IntPtr.Zero, out q) != 0) return NoCard("the performance counters could not be opened");
            IntPtr ca, cm, ce;
            if (PdhAddEnglishCounterW(q, "\\GPU Adapter Memory(*)\\Dedicated Usage", IntPtr.Zero, out ca) != 0
                || PdhAddEnglishCounterW(q, "\\GPU Process Memory(*)\\Dedicated Usage", IntPtr.Zero, out cm) != 0
                || PdhAddEnglishCounterW(q, "\\GPU Engine(*)\\Running Time", IntPtr.Zero, out ce) != 0)
                return NoCard("this machine has no graphics card counters");
            if (PdhCollectQueryData(q) != 0) return NoCard("the graphics card counters gave no data");
            System.Collections.Generic.List<GpuItem> ads = RawItems(ca);
            string card = null; long used = -1;
            foreach (GpuItem it in ads)
            {
                string l = LuidOf(it.name);
                if (l != null && it.v > used) { used = it.v; card = l; }
            }
            if (card == null) return NoCard("no graphics adapter is listed");
            long total = CardTotal();
            if (total <= 0) return NoCard("the card's memory size is not known");
            System.Collections.Generic.Dictionary<long, GpuProc> procs = new System.Collections.Generic.Dictionary<long, GpuProc>();
            foreach (GpuItem it in RawItems(cm))
            {
                if (LuidOf(it.name) != card) continue;
                long pid = PidOf(it.name);
                if (pid < 0) continue;
                GpuProc p; if (!procs.TryGetValue(pid, out p)) { p = new GpuProc(); p.pid = pid; procs[pid] = p; }
                p.mem = (it.v < 0 || it.v > total) ? -1 : it.v; // bogus: dropped, never clamped
            }
            long now = 0;
            foreach (GpuItem it in RawItems(ce))
            {
                if (LuidOf(it.name) != card || it.v <= 0) continue;
                long pid = PidOf(it.name);
                int e = it.name.IndexOf("_eng_");
                if (pid < 0 || e < 0) continue;
                GpuProc p; if (!procs.TryGetValue(pid, out p)) { p = new GpuProc(); p.pid = pid; procs[pid] = p; }
                p.eng[it.name.Substring(e + 5)] = it.v;
                if (it.ts > now) now = it.ts;
            }
            if (now == 0) now = DateTime.UtcNow.ToFileTimeUtc();
            else now = ToUtcFileTime(now); // PDH time stamps are local time
            System.Collections.Generic.HashSet<long> want = new System.Collections.Generic.HashSet<long>(procs.Keys);
            System.Collections.Generic.Dictionary<long, string[]> names = NamesOf(want);
            StringBuilder sb = new StringBuilder(1 << 12);
            sb.Append("{\"card\":true,\"t\":").Append(now / 10000 - EPOCH_DIFF_MS).Append(",\"total\":").Append(total).Append(",\"used\":").Append(used).Append(",\"procs\":[");
            bool first = true;
            foreach (GpuProc p in procs.Values)
            {
                if (p.mem == 0 && p.eng.Count == 0) continue;
                string[] nm; if (!names.TryGetValue(p.pid, out nm)) nm = new string[] { "", "null" };
                if (!first) sb.Append(',');
                first = false;
                sb.Append("{\"p\":").Append(p.pid).Append(",\"n\":"); Esc(sb, nm[0]);
                sb.Append(",\"s\":").Append(nm[1]).Append(",\"m\":").Append(p.mem).Append(",\"e\":{");
                bool fe = true;
                foreach (System.Collections.Generic.KeyValuePair<string, long> kv in p.eng)
                {
                    if (!fe) sb.Append(',');
                    fe = false;
                    Esc(sb, kv.Key); sb.Append(':').Append(kv.Value);
                }
                sb.Append("}}");
            }
            return sb.Append("]}").ToString();
        }
        catch (DllNotFoundException) { return NoCard("this machine has no performance counter library"); }
        catch (EntryPointNotFoundException) { return NoCard("this machine has no performance counter library"); }
        finally { if (q != IntPtr.Zero) PdhCloseQuery(q); }
    }

    static string Handle(string cmd)
    {
        string[] a = cmd.Split(' ');
        if (a[0] == "gpu") return Gpu();
        if (a[0] == "suspend") return Pause(a, true);
        if (a[0] == "resume") return Pause(a, false);
        if (a[0] == "end") return End(a);
        if (a[0] == "snap") return Snap();
        if (a[0] == "ports") return Ports();
        if (a[0] == "self") return Self();
        if (a[0] == "jobcreate" && a.Length == 3) return JobCreate(a[1], int.Parse(a[2]));
        if (a[0] == "keepmembers" && a.Length == 2) return KeepMembers(int.Parse(a[1]));
        if (a[0] == "jobquery") return JobQuery(false);
        if (a[0] == "jobrate" && a.Length == 3) return JobRate(a[1], int.Parse(a[2]));
        if (a[0] == "jobpids" && a.Length == 2) return JobPidsByName(a[1]);
        throw new InvalidOperationException("unknown request");
    }

    static int Main(string[] args)
    {
        Stream stdout = Console.OpenStandardOutput();
        UTF8Encoding utf8 = new UTF8Encoding(false);
        try
        {
            string mode = args.Length > 0 ? args[0] : "";
            if (mode == "serve")
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    string reply;
                    try { reply = Handle(line); } catch (Exception e) { reply = "{\"error\":\"" + e.Message.Replace("\\", "/").Replace("\"", "'") + "\"}"; }
                    byte[] b = utf8.GetBytes(reply + "\n");
                    stdout.Write(b, 0, b.Length);
                    stdout.Flush();
                }
                return 0;
            }
            byte[] bytes = utf8.GetBytes(Handle(string.Join(" ", args)));
            stdout.Write(bytes, 0, bytes.Length);
            stdout.Flush();
            return 0;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }
}
`;

const CSC_REL = ['Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'];
const LOCK_STALE_MS = 120_000;
const COMPILE_TIMEOUT_MS = 60_000;
const ONESHOT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 5_000;
// The card reading and a suspend or resume may take longer than a snapshot on a busy machine; a request over its limit ends the
// helper (the reply would pair with the next request), so these three get a limit that fits the pause controller's own (gpu-run.mjs: 10 s and 20 s).
const SLOW_REQUEST_TIMEOUT_MS = 15_000;
const MAX_FAILS = 3;
const RETRY_BASE_MS = 5_000; // the pause after MAX_FAILS failures in a row; it doubles with each further failure
const RETRY_MAX_MS = 300_000;
const JOB_NAME_RE = /^(Local\\)?[A-Za-z0-9_.-]{1,120}$/; // optional Local\ namespace prefix, then plain characters (no spaces: the protocol is one line)

export const sourceHash = (src = AC_PROC_SOURCE) => createHash('sha256').update(src).digest('hex').slice(0, 12);

function stateDir(env) {
  if (env.AGENT_COMPANION_STATE_DIR) return env.AGENT_COMPANION_STATE_DIR;
  const base = env.CLAUDE_CONFIG_DIR || join(env.AGENT_COMPANION_HOME_OVERRIDE || env.USERPROFILE || env.HOME || '.', '.claude');
  return join(base, 'agent-companion');
}

/** Where the compiled helper lives: <state dir>/cache/ac-proc-<hash>.exe (outside the plugin dir: reinstalls and session sync do not hold it). */
export function helperPath(env = process.env, src = AC_PROC_SOURCE) {
  return join(stateDir(env), 'cache', `ac-proc-${sourceHash(src)}.exe`);
}

/** The csc.exe that ships with Windows, or null. */
export function findCsc(env = process.env, exists = existsSync) {
  const win = env.WINDIR || env.SystemRoot || 'C:\\Windows';
  const p = join(win, ...CSC_REL);
  return exists(p) ? p : null;
}

// Per process: compile attempts that failed (never retried), and helpers that have failed too often.
const failedCompile = new Set();
const failCount = new Map();
const failAt = new Map(); // exe -> time of its last failure
let clock = Date.now;
/** Test seam: the clock the retry pause is measured on. No argument restores the real one. */
export function setHelperClock(fn = Date.now) { clock = fn; }
// Why the native sampler is not serving right now, as a short phrase for status (null = it is serving). Set at each
// point where a caller falls back to PowerShell, cleared by the next good snapshot. One value per process.
let nativeWhy = null;
/** The current reason the native sampler is not in use, or null. */
export const nativeFallbackReason = () => nativeWhy;
/** Record (or, with null, clear) the reason. */
export function noteNative(reason) { nativeWhy = reason ?? null; }
/** Test seam: forget remembered failures and the reason. */
export function resetHelperState() { failedCompile.clear(); failCount.clear(); failAt.clear(); clock = Date.now; nativeWhy = null; }

function noteFail(exe) { failCount.set(exe, (failCount.get(exe) ?? 0) + 1); failAt.set(exe, clock()); }
function noteOk(exe) { failCount.delete(exe); failAt.delete(exe); }
/** Milliseconds until a helper that failed MAX_FAILS times or more may be tried again (0: it may). 5 s, doubling, at most 5 minutes. */
function pauseLeft(exe) {
  const n = failCount.get(exe) ?? 0;
  if (n < MAX_FAILS) return 0;
  const pause = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(20, n - MAX_FAILS));
  return Math.max(0, (failAt.get(exe) ?? 0) + pause - clock());
}
function broken(exe) { return pauseLeft(exe) > 0; }
const brokenWhy = (exe) => `ac-proc failed ${failCount.get(exe) ?? MAX_FAILS} times in a row; next try in about ${Math.ceil(pauseLeft(exe) / 1000)} s`;

function tidyOld(dir, keep) {
  try {
    for (const n of readdirSync(dir)) {
      if (!/^ac-proc-[0-9a-f]{12}\.(exe|cs)$/.test(n) || n.startsWith(keep)) continue;
      const f = join(dir, n);
      try { if (Date.now() - statSync(f).mtimeMs > 7 * 86_400_000) unlinkSync(f); } catch { /* in use or gone */ }
    }
  } catch { /* best effort */ }
}

/**
 * The path of a ready helper, compiling it first when needed, or null (then the caller falls back). Compiles at
 * most once per source hash: an O_EXCL lock file keeps concurrent wrappers from compiling together, and the
 * loser gets null for this call. `spawn` is a seam (spawnSync shape).
 */
export function ensureHelper({
  env = process.env, spawn = spawnSync, platform = process.platform, src = AC_PROC_SOURCE, exists = existsSync,
} = {}) {
  if (platform !== 'win32') return null;
  const exe = helperPath(env, src);
  if (broken(exe)) { nativeWhy = brokenWhy(exe); return null; }
  if (failedCompile.has(exe)) { nativeWhy ??= 'ac-proc could not be compiled earlier in this process'; return null; }
  if (exists(exe)) return exe;
  const csc = findCsc(env, exists);
  if (!csc) { failedCompile.add(exe); nativeWhy = 'no csc.exe found to compile ac-proc'; return null; }
  const dir = join(exe, '..');
  const lock = `${exe}.lock`;
  let fd = null;
  try {
    mkdirSync(dir, { recursive: true });
    try { fd = openSync(lock, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS; } catch { /* gone */ }
      if (!stale) { nativeWhy = 'ac-proc is being compiled by another process'; return null; } // fall back for this call
      try { unlinkSync(lock); fd = openSync(lock, 'wx'); } catch { nativeWhy = 'ac-proc is being compiled by another process'; return null; }
    }
    if (exists(exe)) return exe; // the other compile finished between our checks
    const base = exe.slice(0, -4);
    const cs = `${base}.${process.pid}.cs`;
    const tmp = `${base}.${process.pid}.tmp.exe`;
    writeFileSync(cs, src, 'utf8');
    const r = spawn(csc, ['/nologo', '/optimize+', '/platform:x64', '/target:exe', `/out:${tmp}`, cs], {
      encoding: 'utf8', windowsHide: true, timeout: COMPILE_TIMEOUT_MS,
    });
    try { unlinkSync(cs); } catch { /* best effort */ }
    if (r.status !== 0 || !exists(tmp)) {
      try { unlinkSync(tmp); } catch { /* none */ }
      failedCompile.add(exe);
      nativeWhy = `compiling ac-proc failed (csc exit ${r.status ?? 'none'})`;
      return null;
    }
    renameSync(tmp, exe);
    tidyOld(dir, `ac-proc-${sourceHash(src)}`);
    return exe;
  } catch (e) {
    failedCompile.add(exe);
    nativeWhy = `compiling ac-proc failed (${String(e?.code ?? e?.message ?? e).slice(0, 60)})`;
    return null;
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } try { unlinkSync(lock); } catch { /* ignore */ } }
  }
}

// ---------------------------------------------------------------- row shapes

/**
 * Memory figures of one process from its working set and private committed bytes (either may be missing):
 * {memMb, wsMb, privMb}. memMb is what the queue counts: the larger of the two. wsMb stays as its own figure, privMb is
 * absent when the commit figure could not be read (then memMb is the working set, as before).
 */
export function memFigures(wsBytes, privBytes) {
  const mb = (b) => (b == null || !Number.isFinite(Number(b)) ? null : Math.round(Number(b) / 1048576));
  const wsMb = mb(wsBytes);
  const privMb = privBytes != null && Number(privBytes) > 0 ? mb(privBytes) : null; // 0 = not reported (old Windows, no right)
  const memMb = wsMb === null ? privMb : privMb === null ? wsMb : Math.max(wsMb, privMb);
  return { memMb, wsMb, ...(privMb !== null ? { privMb } : {}) };
}

/** Helper snap JSON (array of {p, pp, n, e, c, w, pv, k, s, io}) -> reaper rows {pid, ppid, name, exe, cmd, creationTime, memMb, wsMb, privMb, cpuMs, ioBytes}. */
export function parseRows(input) {
  const arr = typeof input === 'string' ? JSON.parse(input) : input;
  if (!Array.isArray(arr)) throw new Error('not an array');
  return arr.map((x) => {
    const row = {
      pid: x.p, ppid: x.pp, name: String(x.n ?? ''), exe: x.e ? String(x.e) : '', cmd: String(x.c ?? ''),
      creationTime: x.s == null ? null : Number(x.s), ...memFigures(x.w, x.pv),
    };
    if (x.k != null && Number.isFinite(Number(x.k))) row.cpuMs = Math.round(Number(x.k) / 10000);
    if (x.io != null && Number.isFinite(Number(x.io))) row.ioBytes = Number(x.io);
    return row;
  });
}

/** Reaper rows -> the sampler's table shape {pid, ppid, name, cmd, cpuMs, startedAt}. */
export const toProcessTable = (rows) => rows.map((r) => ({
  pid: r.pid, ppid: r.ppid, name: r.name, cmd: r.cmd, cpuMs: r.cpuMs ?? 0, startedAt: r.creationTime ?? null,
}));
/** Reaper rows are the native rows themselves (kept as a function so the two shapes read the same at call sites). */
export const toReaperTable = (rows) => rows;

// ---------------------------------------------------------------- one-shot (every other caller)

function oneShot(kind, { env = process.env, spawn = spawnSync, platform = process.platform, src } = {}) {
  const exe = ensureHelper({ env, spawn, platform, ...(src ? { src } : {}) });
  if (!exe) return null;
  try {
    const r = spawn(exe, [].concat(kind), { encoding: 'utf8', windowsHide: true, timeout: ONESHOT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) { noteFail(exe); nativeWhy = `ac-proc ${[].concat(kind)[0]} failed (exit ${r.status ?? 'none'})`; return null; }
    const out = JSON.parse(r.stdout);
    noteOk(exe);
    nativeWhy = null;
    return out;
  } catch { noteFail(exe); nativeWhy = `ac-proc ${[].concat(kind)[0]} returned unreadable output`; return null; }
}

/** One native snapshot as reaper rows, or null (fall back). No persistent child: for status, strays and the reaper's default table. */
export function snapOnce(opts = {}) {
  const rows = oneShot('snap', opts);
  if (!rows) return null;
  try { return parseRows(rows); } catch { return null; }
}

/** Listening TCP ports as [{port, pid}] (IPv4 and IPv6), or null (fall back to netstat). */
export function portsOnce(opts = {}) {
  const out = oneShot('ports', opts);
  return Array.isArray(out) ? out : null;
}

/**
 * Members of a named job (read-only; opens it with query access only). Returns {ok:true, cpuMs, total, active, pids}
 * or {ok:false, reason} (no such job, access denied), or null when there is no helper or the name is not a job name.
 * A name with a space or other odd character is rejected here, before anything is spawned.
 */
export function jobPidsOnce(name, opts = {}) {
  if (typeof name !== 'string' || !JOB_NAME_RE.test(name)) return null;
  return jobReply(oneShot(['jobpids', name], opts));
}

const END_RESULTS = new Set(['ended', 'gone', 'other_start', 'not_in_job', 'no_rights', 'failed', 'refused', 'bad_entry']);
const PAUSE_RESULTS = new Set(['suspended', 'resumed', 'gone', 'other_start', 'no_rights', 'failed', 'refused', 'bad_entry']);
const END_TIMEOUT_MS = 15_000;
const MAX_END_ARG_CHARS = 30_000; // the Windows command line limit is 32767
let compileKicked = false;

/** Compile the helper in a separate hidden process (never blocks the caller); once per process. */
function kickCompile(env) {
  if (compileKicked) return;
  compileKicked = true;
  try {
    const c = nodeSpawn(process.execPath, [fileURLToPath(import.meta.url), '--ensure'], { env, detached: true, stdio: 'ignore', windowsHide: true });
    c.on?.('error', () => {});
    c.unref?.();
  } catch { /* the next call tries again after a restart */ }
}

/**
 * End vetted processes in ONE helper call, without blocking the event loop. entries = [{pid, start, job?}] in the order they
 * are to be handled (start = epoch ms as the snapshot gives it, job = optional job object name the process must be in).
 * The helper opens each process once, reads its start time on that handle, checks the job on that handle and ends it through
 * the same handle; one failure does not stop the rest. Resolves to [{pid, result, err?, seen?}] (result: ended | gone |
 * other_start | not_in_job | no_rights | failed | refused | bad_entry), or null when the helper cannot run (no csc, not
 * compiled yet, crash, timeout, unreadable reply): then the caller uses its fallback. Never ends anything it was not given.
 * A helper that is not compiled yet is compiled in the background and null is returned for this call.
 */
export const endProcessesOnce = (entries, opts = {}) => entryVerbOnce('end', END_RESULTS, entries, opts);

/** Suspend / resume vetted processes ({pid, start} entries as for end, no job). Rows: suspended | resumed | gone | other_start | no_rights | failed | refused | bad_entry. */
export const suspendProcessesOnce = (entries, opts = {}) => entryVerbOnce('suspend', PAUSE_RESULTS, entries, opts);
export const resumeProcessesOnce = (entries, opts = {}) => entryVerbOnce('resume', PAUSE_RESULTS, entries, opts);

async function entryVerbOnce(verb, results, entries, {
  env = process.env, spawn = nodeSpawn, platform = process.platform, src, exists = existsSync, timeoutMs = END_TIMEOUT_MS,
} = {}) {
  if (platform !== 'win32' || !Array.isArray(entries) || entries.length === 0) return null;
  const args = [];
  for (const e of entries) {
    const pid = e?.pid; const start = Math.round(Number(e?.start));
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(start)) return null;
    if (e.job != null && verb !== 'end') return null;
    if (e.job != null && !JOB_NAME_RE.test(String(e.job))) return null;
    args.push(e.job != null ? `${pid}:${start}:${e.job}` : `${pid}:${start}`);
  }
  if (args.join(' ').length > MAX_END_ARG_CHARS) { nativeWhy = 'too many entries for one ac-proc call'; return null; }
  const exe = helperPath(env, src);
  if (broken(exe)) { nativeWhy = brokenWhy(exe); return null; }
  if (failedCompile.has(exe)) return null;
  if (!exists(exe)) { nativeWhy = 'ac-proc is not compiled yet'; kickCompile(env); return null; }
  return new Promise((resolve) => {
    let out = ''; let done = false; let child = null; let timer = null;
    const finish = (v, why) => {
      if (done) return; done = true; clearTimeout(timer);
      if (v) { noteOk(exe); nativeWhy = null; } else { noteFail(exe); nativeWhy = why ?? `ac-proc ${verb} failed`; }
      resolve(v);
    };
    try { child = spawn(exe, [verb, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { finish(null, 'ac-proc could not be started'); return; }
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(null, `ac-proc ${verb} timed out`); }, timeoutMs);
    child.stdout?.on('data', (d) => { out += d; });
    child.on('error', () => finish(null, 'ac-proc could not run'));
    child.on('close', (code) => {
      if (code !== 0 || !out) { finish(null, `ac-proc ${verb} failed (exit ${code ?? 'none'})`); return; }
      try {
        const rows = JSON.parse(out);
        if (!Array.isArray(rows) || rows.length !== entries.length) throw new Error('shape');
        finish(rows.map((r, i) => ({
          pid: entries[i].pid, result: results.has(r?.r) ? r.r : 'failed',
          ...(Number.isInteger(r?.err) ? { err: r.err } : {}), ...(Number.isFinite(r?.s) ? { seen: r.s } : {}),
        })));
      } catch { finish(null, `ac-proc ${verb} returned unreadable output`); }
    });
  });
}

function pauseArgs(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const args = [];
  for (const e of entries) {
    const pid = e?.pid; const start = Math.round(Number(e?.start));
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(start)) return null;
    args.push(`${pid}:${start}`);
  }
  return args.join(' ').length > MAX_END_ARG_CHARS ? null : args;
}
const pauseReq = async (verb, entries, request) => { const a = pauseArgs(entries); return a ? request(`${verb} ${a.join(' ')}`, SLOW_REQUEST_TIMEOUT_MS) : null; };
function pauseRows(entries, rows) {
  if (!Array.isArray(rows) || rows.length !== entries.length) return null;
  return rows.map((r, i) => ({
    pid: entries[i].pid, result: PAUSE_RESULTS.has(r?.r) ? r.r : 'failed',
    ...(Number.isInteger(r?.err) ? { err: r.err } : {}), ...(Number.isFinite(r?.s) ? { seen: r.s } : {}),
  }));
}

/** One reading of the graphics card in a one-shot helper call, or null (no helper, crash, unreadable). {card:false, why} means no such card. */
export function gpuOnce(opts = {}) {
  const v = oneShot('gpu', opts);
  return v && typeof v.card === 'boolean' ? v : null;
}

function jobReply(v) {
  if (!v || typeof v !== 'object') return null;
  if (v.ok === false) return { ok: false, reason: String(v.reason ?? 'the job could not be read').slice(0, 160) };
  if (v.ok !== true || !Array.isArray(v.pids)) return v.ok === true ? { ok: false, reason: 'the helper could not list the job members' } : null;
  return { ok: true, cpuMs: Number(v.cpuMs) || 0, total: Number(v.total) || 0, active: Number(v.active) || 0, pids: v.pids.filter((p) => Number.isInteger(p) && p > 0) };
}

// ---------------------------------------------------------------- persistent helper (the wrapper)

/**
 * Start `ac-proc serve`: one child per wrapper, line protocol (request line in, one JSON line out, FIFO).
 * It exits when stdin closes, so it dies with the wrapper. Returns {snap(), ports(), self(), close(), pid} or
 * null when there is no helper. Each request resolves to its parsed value, or null on a timeout or error
 * (and after MAX_FAILS in a row the helper reports itself dead and callers fall back). A request's time limit counts from when it
 * reaches the front of the line (the helper answers one at a time); a request over its limit ends the helper and everything waiting
 * is answered null. `spawn` is a seam.
 */
export function startHelper({ env = process.env, spawn = nodeSpawn, ensure = ensureHelper, ensureOpts = {} } = {}) {
  const exe = ensure({ env, ...ensureOpts });
  if (!exe) return null;
  let child;
  try {
    child = spawn(exe, ['serve'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { noteFail(exe); nativeWhy = 'ac-proc could not be started'; return null; }
  if (!child?.stdin || !child?.stdout) { nativeWhy = 'ac-proc could not be started'; return null; }
  const waiting = []; // {resolve, timer}
  let dead = false;
  const failAll = () => { for (const w of waiting.splice(0)) { clearTimeout(w.timer); w.resolve(null); } };
  const die = () => { if (dead) return; dead = true; noteFail(exe); nativeWhy = 'ac-proc stopped answering'; failAll(); try { child.kill(); } catch { /* gone */ } };
  const rl = createInterface({ input: child.stdout });
  // The helper answers one request at a time, so a request's time limit counts from when it reaches the front of the line, not from
  // when it was asked: a snapshot asked behind a slow card reading is not timed out by the reading's own time.
  const startLimit = (w) => {
    if (!w || w.timer) return;
    w.timer = setTimeout(() => { const i = waiting.indexOf(w); if (i >= 0) waiting.splice(i, 1); w.resolve(null); die(); }, w.limitMs);
  };
  rl.on('line', (line) => {
    const w = waiting.shift();
    if (!w) return;
    clearTimeout(w.timer);
    startLimit(waiting[0]);
    try {
      const v = JSON.parse(line);
      if (v && v.error === 'unknown request') { noteOk(exe); w.resolve({ ok: false, reason: 'this helper build does not know the request' }); } else if (v && v.error) { noteFail(exe); nativeWhy = `ac-proc reported an error (${String(v.error).slice(0, 60)})`; w.resolve(null); } else { noteOk(exe); w.resolve(v); }
    } catch { noteFail(exe); nativeWhy = 'ac-proc sent an unreadable reply'; w.resolve(null); }
  });
  child.on?.('error', () => { dead = true; nativeWhy ??= 'ac-proc could not run'; failAll(); });
  child.on?.('exit', () => { if (!dead) nativeWhy ??= 'ac-proc exited early'; dead = true; failAll(); });
  child.stdin.on?.('error', () => { dead = true; failAll(); });
  const request = (kind, limitMs = REQUEST_TIMEOUT_MS) => new Promise((resolve) => {
    if (dead || broken(exe)) { resolve(null); return; }
    const w = { resolve, timer: null, limitMs };
    waiting.push(w);
    if (waiting.length === 1) startLimit(w);
    try { child.stdin.write(`${kind}\n`); } catch { dead = true; failAll(); }
  });
  child.unref?.(); child.stdout.unref?.(); child.stdin.unref?.();
  return {
    pid: child.pid,
    get dead() { return dead || broken(exe); },
    snap: async () => {
      const v = await request('snap');
      try { const rows = v ? parseRows(v) : null; if (rows) nativeWhy = null; return rows; } catch { noteFail(exe); nativeWhy = 'ac-proc sent an unreadable snapshot'; return null; }
    },
    ports: async () => { const v = await request('ports'); return Array.isArray(v) ? v : null; },
    self: async () => request('self'),
    // The graphics card: raw reply {card:false, why} or {card:true, t, total, used, procs}; null when the helper did not answer.
    gpu: async () => { const v = await request('gpu', SLOW_REQUEST_TIMEOUT_MS); return v && typeof v.card === 'boolean' ? v : null; },
    // Suspend / resume vetted {pid, start} entries on one handle each. Rows as for suspendProcessesOnce, or null.
    suspend: async (entries) => pauseRows(entries, await pauseReq('suspend', entries, request)),
    resume: async (entries) => pauseRows(entries, await pauseReq('resume', entries, request)),
    // Leg B: the lease job. Replies are values, never errors: {ok:false, reason} says why the job is not in use.
    jobCreate: async ({ name, pid }) => (JOB_NAME_RE.test(String(name)) && Number.isInteger(pid) && pid > 0 ? request(`jobcreate ${name} ${pid}`) : null),
    jobQuery: async () => request('jobquery'),
    // At an orderly end: take kill-on-close off the wrapper's own Node job so programs the reaper spared keep running.
    // Reply {ok, cleared} or {ok:false, reason}; null for a bad pid or no answer.
    keepMembers: async (pid = process.pid) => (Number.isInteger(pid) && pid > 0 ? request(`keepmembers ${pid}`) : null),
    // CPU rate of the lease job: mode weight (1..9) | cap (1..10000) | off. Reply {ok, reason}; null for a bad request or no answer.
    jobRate: async (mode, value) => (['weight', 'cap', 'off'].includes(mode) && Number.isInteger(value) ? request(`jobrate ${mode} ${value}`) : null),
    // Read-only: members of a named job (see jobPidsOnce for the reply shapes). null for a bad name or no answer.
    jobPids: async (name) => (typeof name === 'string' && JOB_NAME_RE.test(name) ? jobReply(await request(`jobpids ${name}`)) : null),
    close() { dead = true; failAll(); try { child.stdin.end(); } catch { /* gone */ } try { rl.close(); } catch { /* closed */ } try { child.kill(); } catch { /* gone */ } },
  };
}

/**
 * One native snapshot per tick, shared by every consumer of a wrapper (the idle probe, the lease's track() and
 * the port check). refresh() takes a new snapshot unless the last one is younger than ttlMs; concurrent calls
 * share one request. rows() / table() / reaperTable() read the cache and return null once it is stale, so a
 * consumer never reads old data as new (it then falls back). `snaps` counts the snapshots taken.
 */
export function sharedSnapshot(helper, { ttlMs = 5000, now = Date.now, ports = false } = {}) {
  let rows = null; let at = 0; let listen = null; let inflight = null; let snaps = 0; let mapped = null; let lastSnapMs = null;
  const fresh = () => rows !== null && now() - at <= ttlMs;
  const take = async () => {
    try {
      const t0 = now();
      const r = helper ? await helper.snap() : null;
      if (!Array.isArray(r)) return false;
      lastSnapMs = Math.max(0, now() - t0);
      rows = r; at = now(); snaps += 1; mapped = null;
      listen = ports ? await helper.ports() : null;
      return true;
    } catch { return false; } finally { inflight = null; }
  };
  return {
    refresh() { if (fresh()) return Promise.resolve(true); inflight ??= take(); return inflight; },
    rows: () => (fresh() ? rows : null),
    reaperTable: () => (fresh() ? toReaperTable(rows) : null),
    table: () => { if (!fresh()) return null; mapped ??= toProcessTable(rows); return mapped; },
    ports: () => (fresh() ? listen : null),
    get snaps() { return snaps; },
    /** Wall time of the last successful `snap` in ms, or null before the first one. */
    get lastSnapMs() { return lastSnapMs; },
  };
}

// ---------------------------------------------------------------- lease job (leg B)

const processCpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

/**
 * The wrapper's Job Object meter. start() asks the helper to create a limit-free job named `name`, holding this
 * wrapper (so every process the wrapper starts afterwards is a member, wherever it re-parents), and takes a
 * baseline. refresh() reads the job; read() returns the last reading, or null once it is older than maxAgeMs.
 * `cpuMs` is the LEASE's cpu: the job's total (live and already-exited processes) minus the wrapper's own cpu
 * (the wrapper is the tree root and is not counted, as in the parent walk), as a change since the baseline,
 * never decreasing. `pids` are the live members other than the wrapper.
 * A failed start leaves on === false and a named `reason` (shown by status); three failed reads in a row turn
 * the meter off the same way. The caller then keeps the parent-walk tree. `selfMs` and `now` are seams.
 */
export function makeJobMeter(helper, { name, pid = process.pid, selfMs = processCpuMs, now = Date.now, maxAgeMs = 15_000 } = {}) {
  let on = false; let reason = 'not started'; let base = null; let last = null; let peak = 0; let fails = 0;
  const reading = (q, self) => {
    const raw = (Number(q.cpuMs) - base.job) - (self - base.self);
    peak = Math.max(peak, Number.isFinite(raw) ? raw : 0);
    const pids = Array.isArray(q.pids) ? q.pids.filter((x) => Number.isInteger(x) && x !== pid) : [];
    return { at: now(), cpuMs: peak, total: Number(q.total) || 0, active: Number(q.active) || 0, pids, listed: Array.isArray(q.pids), rate: rateOf(q.rate) };
  };
  // What the job reports back: null (none or unreadable), {weight}, or {cap} (percent x 100).
  const rateOf = (r) => {
    if (!r || typeof r !== 'object' || !(Number(r.flags) & 1)) return null;
    return Number(r.flags) & 4 ? { cap: Number(r.value) } : { weight: Number(r.value) };
  };
  let rate = null; // the last rate that was set and accepted: null | {weight} | {cap}
  const key = (r) => (r ? (r.cap != null ? `cap:${r.cap}` : `weight:${r.weight}`) : 'none');
  return {
    get on() { return on; },
    get reason() { return on ? null : reason; },
    async start() {
      if (!helper?.jobCreate) { reason = 'no native helper'; return false; }
      let r = null;
      try { r = await helper.jobCreate({ name, pid }); } catch { r = null; }
      if (!r) { reason = 'the helper did not answer the job request'; return false; }
      if (!r.ok || !r.q || !Number.isFinite(Number(r.q.cpuMs))) { reason = String(r.reason || 'the job request was refused').slice(0, 160); return false; }
      base = { job: Number(r.q.cpuMs), self: selfMs() };
      on = true; reason = null; last = reading(r.q, base.self);
      return true;
    },
    async refresh() {
      if (!on) return null;
      let q = null;
      try { q = await helper.jobQuery(); } catch { q = null; }
      const self = selfMs();
      if (!q || !q.ok || !Number.isFinite(Number(q.cpuMs))) {
        fails += 1; last = null;
        if (fails >= 3) { on = false; reason = String(q?.reason || 'job reads kept failing').slice(0, 160); }
        return null;
      }
      fails = 0; last = reading(q, self);
      return last;
    },
    read() { return on && last && now() - last.at <= maxAgeMs ? last : null; },
    /** The rate last accepted by the helper (null = untouched). */
    get rate() { return rate; },
    /**
     * Set the job's CPU rate: {weight} | {cap} | null (back to the neutral weight). One request per change, none when
     * the mode is already in place. Resolves {ok, changed, reason}: a refused or unanswered request is a value, never
     * an error, and the job keeps its old rate (the lease runs on). A refusal is retried on the next change only.
     */
    async setRate(want) {
      if (!on || !helper?.jobRate) return { ok: false, changed: false, reason: 'no job meter' };
      if (key(want ?? null) === key(rate)) return { ok: true, changed: false, reason: null };
      const [mode, value] = want == null ? ['off', 0] : want.cap != null ? ['cap', want.cap] : ['weight', want.weight];
      let r = null;
      try { r = await helper.jobRate(mode, value); } catch { r = null; }
      if (!r) return { ok: false, changed: false, reason: 'the helper did not answer the rate request' };
      if (!r.ok) return { ok: false, changed: false, reason: String(r.reason || 'the rate request was refused').slice(0, 160) };
      rate = want ?? null;
      return { ok: true, changed: true, reason: null };
    },
  };
}

// ---------------------------------------------------------------- selftest (read-only)

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };

async function selftest() {
  if (process.platform !== 'win32') { console.log('selftest: Windows only'); return 0; }
  const t0 = Date.now();
  const exe = ensureHelper({});
  if (!exe) { console.log('selftest: helper unavailable (no csc, blocked, or compile failed); the queue uses its PowerShell fallback'); return 1; }
  console.log(`helper: ${exe} (ready in ${Date.now() - t0} ms)`);
  const h = startHelper({});
  if (!h) { console.log('selftest: could not start the helper'); return 1; }
  const deltas = []; const wall = []; let rows = null;
  for (let i = 0; i < 20; i += 1) {
    const a = await h.self(); const w0 = Date.now();
    rows = await h.snap();
    const b = await h.self();
    if (!a || !b || !rows) { console.log('selftest: a request failed'); h.close(); return 1; }
    wall.push(Date.now() - w0); deltas.push(b.cpuMs - a.cpuMs);
  }
  const ports = await h.ports();
  h.close();
  console.log(`native snap x20: median helper cpu ${median(deltas)} ms, median wall ${median(wall)} ms, ${rows.length} rows, ${ports?.length ?? 'no'} listeners`);
  const ps = '$ErrorActionPreference="Stop";Get-CimInstance Win32_Process | ForEach-Object { '
    + '[pscustomobject]@{p=$_.ProcessId;pp=$_.ParentProcessId;n=$_.Name;c=$_.CommandLine;'
    + 'k=[int64]$_.KernelModeTime+[int64]$_.UserModeTime;s=$_.CreationDate} } | ConvertTo-Json -Compress;'
    + '[Console]::Error.WriteLine([Diagnostics.Process]::GetCurrentProcess().TotalProcessorTime.TotalMilliseconds)';
  const cim = []; let cimRows = null;
  for (let i = 0; i < 5; i += 1) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) continue;
    cim.push(Number(String(r.stderr).trim().split(/\r?\n/).pop()));
    try { cimRows = [].concat(JSON.parse(r.stdout)); } catch { /* keep the previous */ }
  }
  console.log(`CIM x${cim.length}: median powershell.exe cpu ${median(cim) === null ? 'n/a' : Math.round(median(cim))} ms (its own process only; WmiPrvSE cpu is on top)`);
  if (cimRows) {
    // Churn: the table moves while CIM runs, so compare with native snaps taken just before and just after it.
    const h2 = startHelper({}); const after = h2 ? await h2.snap() : null; h2?.close();
    const a = new Set([...rows, ...(after ?? [])].map((r) => r.pid)); const b = new Set(cimRows.map((r) => r.p));
    let diff = 0; for (const p of b) if (!a.has(p)) diff += 1;
    const pct = (diff / Math.max(1, b.size)) * 100;
    console.log(`pid sets: ${b.size} CIM pids, ${diff} absent from the native before/after union (${pct.toFixed(1)}%, ${pct < 5 ? 'ok' : 'TOO MANY'})`);
  }
  const me = rows.find((r) => r.pid === process.pid);
  const file = fileURLToPath(import.meta.url);
  const okCmd = Boolean(me && me.cmd.includes('--selftest') && me.cmd.toLowerCase().includes('win-proc'));
  console.log(`own command line read: ${okCmd ? 'ok' : 'MISMATCH'} (${me?.cmd?.slice(0, 120) ?? 'row missing'}; ${file})`);
  return 0;
}

// ---------------------------------------------------------------- job selftest (read-only on the ledger; own processes only)

const WORKER_JS = "const t=Date.now();while(Date.now()-t<200);const u=process.cpuUsage();"
  + "require('fs').appendFileSync(process.env.AC_SELFTEST_FILE,'w '+(u.user+u.system)/1000+'\\n')";
const GRAND_JS = "const {spawn}=require('child_process');const fs=require('fs');const F=process.env.AC_SELFTEST_FILE;let n=0;let done=0;"
  + `const W=${JSON.stringify(WORKER_JS)};`
  + "const t=setInterval(()=>{if(n>=40){clearInterval(t);return;}n+=1;"
  + "const c=spawn(process.execPath,['-e',W],{windowsHide:true,stdio:'ignore'});"
  + "c.on('exit',()=>{done+=1;if(done===40){const u=process.cpuUsage();fs.appendFileSync(F,'g '+(u.user+u.system)/1000+'\\n');fs.appendFileSync(F,'done\\n');}});},200);";
const FIRST_JS = "const {spawn}=require('child_process');"
  + `const g=spawn(process.execPath,['-e',${JSON.stringify(GRAND_JS)}],{detached:true,windowsHide:true,stdio:'ignore'});g.unref();`
  + "const u=process.cpuUsage();require('fs').appendFileSync(process.env.AC_SELFTEST_FILE,'a '+(u.user+u.system)/1000+'\\n');";

/**
 * `node win-proc.mjs --selftest-job`: this process joins its own job (the lease path), runs a detached grandchild
 * that starts 40 short cpu burners (5 per second), plus a Git Bash exec chain, and compares the job's cpu with the
 * cpu the burners report themselves and with what the 0.36.3 parent-walk sampler sees. Only processes it starts.
 */
async function selftestJob() {
  if (process.platform !== 'win32') { console.log('selftest-job: Windows only'); return 0; }
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { sampleTree, processTable, descendants } = await import('./resource-rules.mjs');
  const h = startHelper({});
  if (!h) { console.log(`selftest-job: no helper (${nativeFallbackReason() ?? 'unavailable'})`); return 1; }
  const meter = makeJobMeter(h, { name: `Local\\ac-selftest-${process.pid}` });
  if (!(await meter.start())) { console.log(`selftest-job: job off (${meter.reason}); the queue keeps the parent walk`); h.close(); return 1; }
  console.log(`joined job Local\\ac-selftest-${process.pid}`);
  const dir = mkdtempSync(join(tmpdir(), 'ac-selftest-job-'));
  const file = join(dir, 'cpu.txt');
  const env = { ...process.env, AC_SELFTEST_FILE: file };
  writeFileSync(file, '');
  const first = nodeSpawn(process.execPath, ['-e', FIRST_JS], { windowsHide: true, stdio: 'ignore', env });
  const bashExe = ['ProgramFiles', 'ProgramW6432', 'LocalAppData'].map((v) => process.env[v] && join(process.env[v], v === 'LocalAppData' ? 'Programs/Git/bin/bash.exe' : 'Git/bin/bash.exe')).find((x) => x && existsSync(x));
  const bash = bashExe ? nodeSpawn(bashExe, ['-c', 'cmd /c ver >/dev/null; cmd /c ver >/dev/null; sleep 6'], { windowsHide: true, stdio: 'ignore', env }) : null;
  let prev = sampleTree(first.pid, { table: processTable }); // the 0.36.3 path: first sample right after the start
  const t0 = Date.now(); let midPids = null; let midTable = null;
  const text = () => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
  while (!text().includes('done') && Date.now() - t0 < 60_000) {
    await new Promise((r) => setTimeout(r, 250));
    if (!midPids && Date.now() - t0 > 3000) { await meter.refresh(); midPids = meter.read()?.pids ?? null; midTable = processTable(); }
  }
  await new Promise((r) => setTimeout(r, 1500)); // let the last workers finish exiting
  const q = await meter.refresh();
  const lines = text().trim().split('\n');
  const truth = lines.filter((l) => /^[wga] /.test(l)).reduce((x, l) => x + Number(l.slice(2)), 0);
  const old = sampleTree(first.pid, { table: processTable, prev });
  const oldCpu = old?.ev?.cpuMs ?? 0;
  console.log(`workers reported: ${lines.filter((l) => l.startsWith('w ')).length} of 40; truth (self-reported cpu, workers + node chain): ${Math.round(truth)} ms`);
  const jobCpu = q?.cpuMs ?? null;
  const wallMs = Math.max(1, Date.now() - t0 - 1500);
  console.log(`job cpu (lease total, wrapper excluded): ${jobCpu === null ? 'unreadable' : `${Math.round(jobCpu)} ms (${(((jobCpu - truth) / truth) * 100).toFixed(1)}% vs the self-reported truth, which leaves out start-up, exit and console-host cpu)`}`);
  console.log(`0.36.3 parent-walk path, samples at start and end: ${Math.round(oldCpu)} ms (${((oldCpu / truth) * 100).toFixed(1)}% of truth)`);
  console.log(`cores over ${(wallMs / 1000).toFixed(1)} s of wall time: real (self-reported) ${(truth / wallMs).toFixed(2)}, charged by the job ${jobCpu === null ? 'n/a' : (jobCpu / wallMs).toFixed(2)}, charged by the 0.36.3 parent walk ${(oldCpu / wallMs).toFixed(2)}`);
  if (midPids && midTable) {
    const walk = descendants(midTable, process.pid).length;
    const names = new Map(midTable.map((r) => [r.pid, r.name.toLowerCase()]));
    const inJob = (n) => midPids.some((p) => names.get(p) === n);
    console.log(`members mid-run: ${midPids.length} in the job, ${walk} by parent walk from this process; conhost.exe in job: ${inJob('conhost.exe')}; bash.exe in job: ${inJob('bash.exe')}; cmd.exe in job: ${inJob('cmd.exe')}`);
  }
  console.log(`job totals: ${q?.total ?? '?'} processes started, ${q?.active ?? '?'} still running`);
  const ok = jobCpu !== null && jobCpu >= truth * 0.95 && jobCpu <= truth * 1.5 && oldCpu < jobCpu * 0.5;
  console.log(ok ? 'PASS: the job holds at least the self-reported truth (and not wildly more) and the parent walk is well below it' : 'CHECK: outside the pass band (see numbers above)');
  for (const c of [first, bash]) { try { if (c && c.exitCode === null) c.kill(); } catch { /* gone */ } }
  h.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  return ok ? 0 : 1;
}

if (isMain(import.meta.url) && process.argv.includes('--ensure')) process.exit(ensureHelper() ? 0 : 1);
else if (isMain(import.meta.url) && process.argv.includes('--selftest-job')) selftestJob().then((c) => process.exit(c));
else if (isMain(import.meta.url) && process.argv.includes('--selftest')) selftest().then((c) => process.exit(c));
