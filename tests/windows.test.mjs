import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { windowsCommand, windowsMkdir, windowsPath, windowsRead, windowsSftpPath } from "../src/ssh/windows.ts";

function decode(command) {
  assert.match(command, /^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  const watchdog = Buffer.from(command.split(" ").at(-1), "base64").toString("utf16le");
  const payload = Buffer.from(watchdog.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString("utf8");
  return { watchdog, payload };
}

test("drive-letter paths are resolved against the remote workspace and converted for SFTP", () => {
  const cwd = "D:\\Work Space\\Project";
  assert.equal(windowsPath(cwd, "..\\O'Brien/test.txt"), "D:\\Work Space\\O'Brien\\test.txt");
  assert.equal(windowsPath(cwd, "\\folder"), "D:\\folder");
  assert.equal(windowsPath(cwd, "/C:/Users/test"), "C:\\Users\\test");
  assert.equal(windowsSftpPath(windowsPath(cwd, "C:/Users/Édition/test.txt")), "/C:/Users/Édition/test.txt");
  for (const path of ["C:ambiguous", "file:stream", "\\\\server\\share", "\\\\?\\C:\\file"]) {
    assert.throws(() => windowsPath(cwd, path), /Windows drive path/);
  }
  assert.throws(() => windowsPath("/home/test", "file.txt"), /drive-letter/);
});

test("cmd.exe only receives an encoded wrapper with a per-command process tree timeout", () => {
  const script = 'Write-Output "100% & < > | O’Brien $env:Path"';
  const cwd = "C:\\A&B\\O'Brien [stuff]";
  const { watchdog, payload } = decode(windowsCommand(script, 2.5, cwd));
  assert.match(watchdog, /WaitForExit\(2500\)/);
  assert.match(watchdog, /taskkill\.exe'\) \/PID \$p.Id \/T \/F/);
  assert.match(watchdog, /exit 124/);
  assert.ok(payload.includes(script));
  assert.match(payload, /Set-Location -LiteralPath/);
  assert.ok(payload.includes(Buffer.from(cwd).toString("base64")));
  assert.doesNotMatch(payload, /A&B/);
  assert.throws(() => windowsCommand("x".repeat(8191), 1), /too long/);
  decode(windowsCommand(windowsRead(cwd, 10, 401, 16_384), 30));
});

const ps = process.env.PWSH_TEST || (process.platform === "win32" ? "powershell.exe" : "");
function runWindows(script, seconds = 10) {
  const command = windowsCommand(script, seconds);
  if (process.platform === "win32") {
    return spawnSync("cmd.exe", ["/d", "/s", "/c", command], { encoding: "utf8", timeout: 20_000 });
  }
  // PowerShell on non-Windows checks the scripts themselves; taskkill/Win32 OpenSSH need Windows.
  const payload = Buffer.from(decode(command).payload, "utf16le").toString("base64");
  return spawnSync(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", payload], { encoding: "utf8", timeout: 20_000 });
}

test("PowerShell reads CRLF/UTF-16, enforces ranges and byte caps, and handles literal paths", { skip: !ps }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi SSH O'Brien [test] "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sub folder", "a.txt");
  const mkdir = runWindows(windowsMkdir(file));
  assert.equal(mkdir.status, 0, mkdir.stderr);
  writeFileSync(file, Buffer.from(`\uFEFFone\r\ntwó\r\nthree\r\n${"x".repeat(20_000)}`, "utf16le"));
  const read = runWindows(windowsRead(file, 2, 2, 64));
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stdout, "twó\nthree\n");
  const capped = runWindows(windowsRead(file, 4, 1, 10));
  assert.equal(capped.status, 0, capped.stderr);
  assert.equal(capped.stdout, "x".repeat(10));
  writeFileSync(file, Buffer.from([0, 1, 2, 3]));
  const binary = runWindows(windowsRead(file, 1, 1, 64));
  assert.notEqual(binary.status, 0);
  const explicitExit = runWindows("exit 17");
  assert.equal(explicitExit.status, 17, explicitExit.stderr);
});

test("Windows watchdog times out a running PowerShell command", { skip: process.platform !== "win32" }, () => {
  const result = runWindows("Start-Sleep -Seconds 30", 3);
  assert.equal(result.status, 124, result.stderr);
});
