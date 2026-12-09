// Runs an ELF under QEMU in a container and prints its console bytes
// (CRLF folded to LF). With commands, waits for each ">>> " prompt and
// sends the next command; without, just runs to power-off.
// Usage: drive.js <rio-dir> <engine> <elf> [command...]
const { spawn } = require("node:child_process");

const [dir, engine, elf, ...cmds] = process.argv.slice(2);
const PROMPT = ">>> ";
const TIMEOUT_MS = 70000;

const p = spawn(engine, ["run", "--rm", "-i", "-v", `${dir}:/rio`, "rio",
  "timeout", "-k", "5", "60", "qemu-system-riscv64", "-machine", "virt",
  "-bios", "none", "-kernel", elf, "-nographic"],
  { stdio: ["pipe", "pipe", "inherit"] });

let out = "";
let seen = 0;
const queue = [...cmds];
const timer = setTimeout(() => {
  console.error("drive.js: timeout");
  p.kill("SIGTERM");
  process.exitCode = 1;
}, TIMEOUT_MS);

if (!cmds.length) p.stdin.end();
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
  process.stdout.write(out.replace(/\r\n?/g, "\n"));
});
