// Drives RIO under QEMU in a container: waits for the prompt, sends each
// command, then "shutdown". Usage: drive.js <rio-dir> [engine]
const { spawn } = require("node:child_process");

const [dir, engine = "podman"] = process.argv.slice(2);
const CMDS = ["?", "fetch", "proclist"];
const PROMPT = ">>> ";
const TIMEOUT_MS = 70000;

const p = spawn(engine, ["run", "--rm", "-i", "-v", `${dir}:/rio`, "rio",
  "timeout", "-k", "5", "60", "qemu-system-riscv64", "-machine", "virt",
  "-bios", "none", "-kernel", "rio.elf", "-nographic"],
  { stdio: ["pipe", "pipe", "inherit"] });

let out = "";
let seen = 0;
let queue = [...CMDS, "shutdown"];
const timer = setTimeout(() => {
  console.error("drive.js: timeout");
  p.kill("SIGTERM");
  process.exitCode = 1;
}, TIMEOUT_MS);

p.stdout.setEncoding("utf8");
p.stdout.on("data", (d) => {
  out += d;
  // Each new prompt (after the ones already answered) triggers one command.
  while (queue.length && out.split(PROMPT).length - 1 > seen) {
    seen++;
    p.stdin.write(queue.shift() + "\r");
  }
});
p.on("close", (code) => {
  clearTimeout(timer);
  if (code !== 0 || queue.length) process.exitCode = 1;
  // Drop QEMU noise after the shutdown echo and normalise line endings.
  const i = out.lastIndexOf("shutdown");
  if (i >= 0) out = out.slice(0, i + "shutdown".length);
  out = out.replace(/\r\n?/g, "\n").replace(/^\n+/, "");
  process.stdout.write(out + "\n");
});
