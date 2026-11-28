import { win32 } from "node:path";

const driveRoot = /^[a-z]:\\/i;

/** Accept native drive paths, OpenSSH's /C:/ form, and paths relative to the workspace. */
export function windowsPath(cwd: string, path: string): string {
  const normalized = path.replace(/^\/(?=[a-z]:\/)/i, "").replaceAll("/", "\\");
  if (/^[a-z]:(?!\\)|^\\\\|[\0\r\n]/i.test(normalized) || normalized.slice(driveRoot.test(normalized) ? 2 : 0).includes(":")) {
    throw new Error("Use a Windows drive path or a path relative to the remote workspace (no UNC paths or alternate streams)");
  }
  if (driveRoot.test(normalized)) return win32.normalize(normalized);
  if (!driveRoot.test(cwd)) throw new Error("Expected a drive-letter Windows remote working directory");
  return win32.resolve(cwd, normalized);
}

export function windowsSftpPath(path: string): string {
  if (!driveRoot.test(path)) throw new Error("Expected an absolute Windows drive path");
  return `/${path.replaceAll("\\", "/")}`;
}

const psString = (text: string): string =>
  `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text).toString("base64")}'))`;

export function windowsDirectory(cwd?: string): string {
  return cwd === undefined || cwd === "~" ? "$HOME" : `(${psString(cwd)})`;
}

export function windowsMkdir(path: string): string {
  return `[void][IO.Directory]::CreateDirectory(${psString(win32.dirname(path))})`;
}

/** Select a text range on the server, limiting both buffered text and bytes sent over SSH. */
export function windowsRead(path: string, start: number, lines: number, bytes: number): string {
  return `
$r = [IO.StreamReader]::new(${psString(path)}, [Text.UTF8Encoding]::new($false,$true), $true)
try {
  $a = [char[]]::new(4096); $s = [Text.StringBuilder]::new(); $line = 1
  while ($line -lt ${start + lines} -and $s.Length -lt ${bytes} -and ($n = $r.Read($a,0,$a.Length)) -gt 0) {
    $part = [string]::new($a,0,$n)
    if ($part.Contains([string][char]0)) { throw 'Cannot read a binary file as text' }
    for ($i = 0; $i -lt $n -and $line -lt ${start + lines} -and $s.Length -lt ${bytes}; $i = $end) {
      $nl = $part.IndexOf([char]10,$i)
      $end = if ($nl -lt 0) { $n } else { $nl + 1 }
      if ($line -ge ${start}) { [void]$s.Append($part,$i,[Math]::Min($end-$i,${bytes}-$s.Length)) }
      if ($nl -ge 0) { $line++ }
    }
  }
  $out = [Text.Encoding]::UTF8.GetBytes($s.ToString().Replace(([string][char]13 + [char]10), [string][char]10))
  [Console]::OpenStandardOutput().Write($out,0,[Math]::Min($out.Length,${bytes}))
} finally { $r.Dispose() }
`.trim();
}

/** Use encoded scripts so the SSH server's default shell (cmd.exe or PowerShell) never parses user data. */
export function windowsCommand(script: string, seconds: number, cwd?: string): string {
  const payload = [
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$ErrorActionPreference = 'Stop'",
    ...(cwd === undefined ? [] : [`Set-Location -LiteralPath ${windowsDirectory(cwd)}`]),
    script,
    "if ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1",
  ].join("\n");
  const watchdog = `
$ErrorActionPreference = 'Stop'
$payload = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(${psString(payload)}))
$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = Join-Path $PSHOME 'powershell.exe'
$info.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + $payload
$info.UseShellExecute = $false
$p = [Diagnostics.Process]::Start($info)
try {
  if (!$p.WaitForExit(${Math.ceil(seconds * 1000)})) {
    & (Join-Path $env:SystemRoot 'System32\\taskkill.exe') /PID $p.Id /T /F | Out-Null
    exit 124
  }
  exit $p.ExitCode
} finally { $p.Dispose() }
`.trim();
  const command = `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(watchdog, "utf16le").toString("base64")}`;
  // shortcut: cmd.exe caps command lines at 8191 characters; stream scripts over stdin if longer inputs are needed.
  if (command.length > 8191) throw new Error("Windows SSH command is too long; put the script in a file and run it remotely");
  return command;
}
