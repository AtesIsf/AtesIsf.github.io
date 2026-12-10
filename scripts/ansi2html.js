// Converts console text with SGR colour codes to HTML spans.
// Handles SGR 0, 1, 22, 30-37, 90-97, 39; every other escape is dropped.
// CLI: node ansi2html.js < in.txt > out.html
const { esc, sgr, cls } = require("../assets/rio/ansi.js");
const ESC = String.fromCharCode(27);
const TOKEN = new RegExp(
  `${ESC}\\[([0-9;]*)m|${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}.?|` +
  "[\\x00-\\x08\\x0b-\\x1f\\x7f]", "g");
function ansi2html(text) {
  let out = "", last = 0;
  const st = { bold: false, fg: null };
  const emit = (s) => {
    if (!s) return;
    const c = cls(st);
    out += c ? `<span class="${c}">${esc(s)}</span>` : esc(s);
  };
  for (const m of text.matchAll(TOKEN)) {
    emit(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] === undefined) continue;
    sgr(st, m[1]);
  }
  emit(text.slice(last));
  return out.split("\n").map(fold).join("\n");
}

// Keep generated lines within 80 columns by breaking inside span tags.
function fold(line) {
  let res = "";
  while (line.length > 80) {
    const i = line.lastIndexOf("<span class", 75);
    if (i < 0) break;
    res += line.slice(0, i + 5) + "\n";
    line = line.slice(i + 6);
  }
  return res + line;
}

module.exports = { ansi2html };
if (require.main === module) {
  let s = "";
  process.stdin.setEncoding("utf8").on("data", (d) => (s += d))
    .on("end", () => process.stdout.write(ansi2html(s)));
}
