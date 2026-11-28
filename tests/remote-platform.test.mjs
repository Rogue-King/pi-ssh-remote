import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import ssh2 from "ssh2";

const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));

// Exercise platform selection, cwd persistence, and the tool routes over a real loopback SSH transport.
test("Windows and POSIX endpoints route commands and file paths differently", { timeout: 25_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ssh-windows-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { format: "pem", type: "pkcs1" } });
  const key = join(dir, "identity");
  writeFileSync(key, privateKey, { mode: 0o600 });
  const publicKey = ssh2.utils.parseKey(privateKey).getPublicSSH();
  const commands = [];
  const files = new Map();
  const clients = new Set();
  const { STATUS_CODE } = ssh2.utils.sftp;
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    clients.add(client);
    client.on("error", () => {});
    client.once("close", () => clients.delete(client));
    client.on("authentication", (ctx) => {
      if (ctx.method === "publickey" && ctx.key.data.equals(publicKey)) ctx.accept();
      else ctx.reject(["publickey"]);
    });
    client.on("session", (accept) => {
      const session = accept();
      session.on("exec", (start, _reject, info) => {
        const channel = start();
        const command = info.command;
        const watchdog = command.startsWith("powershell.exe ") ? Buffer.from(command.split(" ").at(-1), "base64").toString("utf16le") : "";
        const script = watchdog ? Buffer.from(watchdog.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString("utf8") : command;
        commands.push({ command, script });
        if (script.includes("ProviderPath")) channel.write(script.includes("$HOME") ? "C:\\Users\\Pi\r\n" : "D:\\O'Brien Project\r\n");
        else if (script.includes("IO.StreamReader")) channel.write("fixture range\n");
        else if (script.includes("pwd -P")) channel.write("/home/pi\n");
        else if (script.includes("Write-Output")) channel.write("windows shell\n");
        channel.exit(0);
        channel.end();
      });
      session.on("sftp", (start) => {
        const sftp = start();
        const attrs = (path) => ({ size: files.get(path)?.length ?? 0, mode: 0o100644, uid: 0, gid: 0, atime: 0, mtime: 0 });
        sftp.on("OPEN", (id, path, flags) => {
          if (flags & ssh2.utils.sftp.OPEN_MODE.TRUNC) files.set(path, Buffer.alloc(0));
          sftp.handle(id, Buffer.from(path));
        });
        sftp.on("STAT", (id, path) => sftp.attrs(id, attrs(path)));
        sftp.on("FSTAT", (id, handle) => sftp.attrs(id, attrs(handle.toString())));
        sftp.on("WRITE", (id, handle, _offset, data) => {
          files.set(handle.toString(), Buffer.from(data));
          sftp.status(id, STATUS_CODE.OK);
        });
        sftp.on("READ", (id, handle, offset, length) => {
          const bytes = files.get(handle.toString())?.subarray(offset, offset + length);
          if (bytes?.length) sftp.data(id, bytes);
          else sftp.status(id, STATUS_CODE.EOF);
        });
        sftp.on("CLOSE", (id) => sftp.status(id, STATUS_CODE.OK));
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const client of clients) client.end(); server.close(); });

  const { createJiti } = await import(pathToFileURL(require.resolve("jiti")));
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const factory = await createJiti(import.meta.url).import("../index.ts", { default: true });
  const tools = new Map();
  const events = new Map();
  let command;
  factory({
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (_name, value) => { command = value; },
    on: (name, callback) => events.set(name, callback),
    appendEntry: (type, data) => ctx.sessionManager.appendCustomEntry(type, data),
  });
  const ctx = {
    cwd: dir, mode: "json", isProjectTrusted: () => false, sessionManager: SessionManager.inMemory(dir),
    ui: { theme: { fg: (_color, message) => message }, setStatus() {}, addAutocompleteProvider() {}, confirm: async () => true,
      notify: (message, severity) => { if (severity === "error") throw new Error(message); } },
  };
  const run = (name, params) => tools.get(name).execute("test", params, undefined, undefined, ctx);
  const text = (result) => result.content.map((part) => part.text).join("\n");
  await events.get("session_start")({ reason: "start" }, ctx);
  const flags = `-p ${server.address().port} -i '${key.replaceAll("'", "'\"'\"'")}'`;
  await command.handler(`ssh --windows windows@127.0.0.1 ${flags}`, ctx);
  assert.match(text(await run("remote", { action: "status" })), /Remote platform: windows/);
  assert.equal(commands.length, 1);
  assert.match(commands[0].command, /^powershell\.exe /);
  assert.match(text(await run("remote", { action: "chdir", cwd: "D:\\O'Brien Project" })), /D:\\O'Brien Project/);
  assert.match(text(await run("remote", { action: "exec", remoteCommand: "Write-Output hello", timeout: 2 })), /windows shell/);
  assert.match(text(await run("bash", { command: "Write-Output direct" })), /windows shell/);
  assert.match(text(await run("read", { path: "a.txt", offset: 2, limit: 1 })), /fixture range/);
  await run("write", { path: "sub\\a.txt", content: "one" });
  assert.equal(files.get("/D:/O'Brien Project/sub/a.txt").toString(), "one");
  await run("edit", { path: "/D:/O'Brien Project/sub/a.txt", edits: [{ oldText: "one", newText: "two" }] });
  assert.equal(files.get("/D:/O'Brien Project/sub/a.txt").toString(), "two");
  const utf16 = Buffer.from("\uFEFFtwo", "utf16le");
  files.set("/D:/O'Brien Project/sub/a.txt", utf16);
  await assert.rejects(run("edit", { path: "sub/a.txt", edits: [{ oldText: "two", newText: "three" }] }), /requires a UTF-8 text file/);
  assert.deepEqual(files.get("/D:/O'Brien Project/sub/a.txt"), utf16);
  assert.ok(commands.some(({ script }) => script.includes("CreateDirectory")));
  const config = JSON.parse(readFileSync(join(dir, "ssh-remote-config.json"), "utf8"));
  assert.equal(config.endpoints[config.activeEndpoint].platform, "windows");
  await run("remote", { action: "reconnect" });
  assert.match(text(await run("remote", { action: "status" })), /Remote platform: windows/);
  const posix = await run("remote", { action: "connect", command: `ssh posix@127.0.0.1 ${flags}` });
  assert.match(text(posix), /Remote platform: posix/);
  assert.match(commands.at(-1).command, /^timeout .* bash -lc /);
  await command.handler("config platform windows", ctx);
  await command.handler("reconnect", ctx);
  assert.match(text(await run("remote", { action: "status" })), /Remote platform: windows/);
  assert.match(commands.at(-1).command, /^powershell\.exe /);
  await events.get("session_shutdown")({ reason: "quit" }, ctx);
});
