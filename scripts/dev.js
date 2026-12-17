// Local preview with hot reload: node scripts/dev.js [port]
// Serves the repo on localhost and reloads open pages when a file changes.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const port = Number(process.argv[2]) || 8000;
const types = {
  ".html": "text/html; charset=utf-8", ".css": "text/css",
  ".js": "text/javascript", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp",
  ".woff2": "font/woff2", ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};
const snippet = `<script>
new EventSource("/__reload").onmessage = () => location.reload();
</script>`;

const open = new Set();
let timer;
fs.watch(root, { recursive: true }, (_, file) => {
  if (!file || file.startsWith(".git")) return;
  clearTimeout(timer); // an editor save fires several events
  timer = setTimeout(() => {
    for (const res of open) res.write("data: reload\n\n");
  }, 80);
});

http.createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (url === "/__reload") {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("\n");
    open.add(res);
    req.on("close", () => open.delete(res));
    return;
  }
  const file = path.join(root, url.endsWith("/") ? url + "index.html" : url);
  fs.readFile(file, (err, data) => {
    if (err || !file.startsWith(root + path.sep)) {
      res.writeHead(404);
      return res.end("Not found");
    }
    const ext = path.extname(file);
    res.writeHead(200, {
      "Content-Type": types[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(ext === ".html" ? data + snippet : data);
  });
}).listen(port, "127.0.0.1", () =>
  console.log(`http://localhost:${port}/`));
