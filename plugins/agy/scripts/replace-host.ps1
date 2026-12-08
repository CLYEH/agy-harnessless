<#
.SYNOPSIS
  Switches the terminal of an agent session to agy: waits, closes the agent session (Claude Code or
  the Codex CLI) and types `agy --conversation <id>` into the PowerShell that launched it.

.NOTES
  Started by `agy-bridge import --open current` through WMI so that it is not a descendant of the
  agent and survives the tree kill. Console mechanics adapted from CLYEH/session-agent-toolkit
  (restart-session, MIT). Only validated numbers and a validated conversation id reach this script;
  the command it types is built here, never passed in.
#>
param(
    [Parameter(Mandatory)][int]$AgentPid,
    [AllowEmptyString()][string]$AgentCreated = '',   # FILETIME ticks (UTC) of the agent process, or "" if unknown
    [Parameter(Mandatory)][int]$ShellPid,
    [Parameter(Mandatory)][string]$ConversationId,
    [int]$DelaySeconds = 3
)
$ErrorActionPreference = 'Stop'

$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'agy-harnessless'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$log = Join-Path $dir ("switch-{0:yyyyMMdd-HHmmss}-{1}.log" -f (Get-Date), $AgentPid)
function Write-Log($Message) { Add-Content -Encoding UTF8 -LiteralPath $log -Value ("{0:HH:mm:ss.fff} {1}" -f (Get-Date), $Message) }
function Get-Proc([int]$Id) { Get-CimInstance Win32_Process -Filter "ProcessId=$Id" -ErrorAction SilentlyContinue }

try {
    # \A..\z: '$' would accept a trailing newline, and a newline typed into a shell is Enter.
    if ($ConversationId -notmatch '\A[A-Za-z0-9._-]+\z') { throw "conversation id rejected: $ConversationId" }
    if ($AgentCreated -notmatch '\A[0-9]*\z') { throw 'agent creation time rejected' }
    if ($DelaySeconds -lt 1 -or $DelaySeconds -gt 30) { throw 'delay out of range' }
    $commandLine = "agy --conversation $ConversationId"
    Write-Log "helper started for agent $AgentPid, shell $ShellPid; waiting ${DelaySeconds}s"
    Start-Sleep -Seconds $DelaySeconds

    # The PID must still be the process that was planned: never kill a process that reused the PID.
    $agent = Get-Proc $AgentPid
    if (-not $agent) { throw "agent pid $AgentPid is gone; nothing to switch" }
    $actualCreated = if ($agent.CreationDate) { "$($agent.CreationDate.ToFileTimeUtc())" } else { '' }
    if ($AgentCreated -and $actualCreated -ne $AgentCreated) { throw "pid $AgentPid now belongs to another process; nothing killed" }
    if ($agent.ParentProcessId -ne $ShellPid) { throw "pid $AgentPid is no longer a child of shell $ShellPid; nothing killed" }
    $shell = Get-Proc $ShellPid
    if (-not $shell -or ('pwsh.exe', 'powershell.exe' -notcontains $shell.Name)) { throw "shell pid $ShellPid is not PowerShell; nothing killed" }

    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class AgySwitchConsole
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct KEY_EVENT_RECORD
    {
        public int bKeyDown;
        public ushort wRepeatCount;
        public ushort wVirtualKeyCode;
        public ushort wVirtualScanCode;
        public char UnicodeChar;
        public uint dwControlKeyState;
    }

    [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
    public struct INPUT_RECORD
    {
        [FieldOffset(0)] public ushort EventType;
        [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool WriteConsoleInputW(IntPtr h, [In] INPUT_RECORD[] buffer, uint length, out uint written);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanW(char ch);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleMode(IntPtr h, out uint mode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleMode(IntPtr h, uint mode);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool WriteConsoleW(IntPtr h, string text, uint length, out uint written, IntPtr reserved);

    static IntPtr Attach(uint pid, string device)
    {
        FreeConsole();
        if (!AttachConsole(pid))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "AttachConsole(" + pid + ") failed");
        IntPtr h = CreateFileW(device, 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (h == new IntPtr(-1))
        {
            int error = Marshal.GetLastWin32Error();
            FreeConsole();
            throw new Win32Exception(error, "opening " + device + " failed");
        }
        return h;
    }

    // A TUI leaves the console input in raw VT mode when killed; give the shell its default back.
    public static void RestoreInputMode(uint pid)
    {
        IntPtr h = Attach(pid, "CONIN$");
        try
        {
            if (!SetConsoleMode(h, 0x1F7))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetConsoleMode failed");
        }
        finally { CloseHandle(h); FreeConsole(); }
    }

    // Turn off modes a killed TUI leaves on: focus reporting, bracketed paste, mouse tracking,
    // the alternate screen and a hidden cursor.
    public static void ResetTerminalModes(uint pid)
    {
        IntPtr h = Attach(pid, "CONOUT$");
        try
        {
            uint mode, written;
            if (!GetConsoleMode(h, out mode))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetConsoleMode failed");
            SetConsoleMode(h, mode | 0x4);
            string reset = "\u001b[?1004l\u001b[?2004l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1049l\u001b[?25h";
            WriteConsoleW(h, reset, (uint)reset.Length, out written, IntPtr.Zero);
            SetConsoleMode(h, mode);
        }
        finally { CloseHandle(h); FreeConsole(); }
    }

    // Type text into the console of process `pid`, as if on its keyboard.
    public static void Type(uint pid, string text)
    {
        IntPtr h = Attach(pid, "CONIN$");
        try
        {
            INPUT_RECORD[] records = new INPUT_RECORD[text.Length * 2];
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                ushort vk = 0;
                uint state = 0;
                if (c == '\r') vk = 0x0D;
                else if (c == (char)27) vk = 0x1B;
                else
                {
                    short scan = VkKeyScanW(c);
                    if (scan != -1)
                    {
                        vk = (ushort)(scan & 0xFF);
                        if ((scan & 0x100) != 0) state = 0x10;
                    }
                }
                for (int up = 0; up < 2; up++)
                {
                    INPUT_RECORD r = new INPUT_RECORD();
                    r.EventType = 1;
                    r.KeyEvent.bKeyDown = up == 0 ? 1 : 0;
                    r.KeyEvent.wRepeatCount = 1;
                    r.KeyEvent.wVirtualKeyCode = vk;
                    r.KeyEvent.UnicodeChar = c;
                    r.KeyEvent.dwControlKeyState = state;
                    records[i * 2 + up] = r;
                }
            }
            uint written;
            if (!WriteConsoleInputW(h, records, (uint)records.Length, out written))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "WriteConsoleInput failed");
            if (written != records.Length)
                throw new InvalidOperationException("only " + written + " of " + records.Length + " key events written");
        }
        finally { CloseHandle(h); FreeConsole(); }
    }
}
'@

    # Restore the input mode BEFORE the kill: the shell records it as the mode for the next program.
    [AgySwitchConsole]::RestoreInputMode([uint32]$ShellPid)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $tkOut = (& taskkill.exe /PID $AgentPid /T /F 2>&1) -join ' | '
    } finally {
        $ErrorActionPreference = $prevEap
    }
    Write-Log ("taskkill: " + $tkOut)
    $deadline = (Get-Date).AddSeconds(15)
    while (Get-Proc $AgentPid) {
        if ((Get-Date) -gt $deadline) { throw "agent pid $AgentPid did not exit" }
        Start-Sleep -Milliseconds 200
    }
    if (-not (Get-Proc $ShellPid)) { throw "shell pid $ShellPid is gone; nothing typed" }
    try { [AgySwitchConsole]::ResetTerminalModes([uint32]$ShellPid) } catch { Write-Log "could not reset terminal modes: $_" }
    Start-Sleep -Milliseconds 1500
    # Escape first clears anything already on the shell's input line.
    [AgySwitchConsole]::Type([uint32]$ShellPid, [string][char]27 + $commandLine + "`r")
    Write-Log "typed: $commandLine"
}
catch {
    Write-Log "FAILED: $_"
    exit 1
}
exit 0
