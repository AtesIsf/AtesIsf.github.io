// Converts console text with SGR colour codes to HTML spans.
// Handles SGR 0, 1, 22, 30-37, 90-97, 39; every other escape is dropped.
// CLI: node ansi2html.js < in.txt > out.html
const ESC = String.fromCharCode(27);
const TOKEN = new RegExp(
  `${ESC}\\[([0-9;]*)m|${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}.?|` +
  "[\\x00-\\x08\\x0b-\\x1f\\x7f]", "g");
const HTML = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function ansi2html(text) {
  let out = "", bold = false, fg = null, last = 0;
  const emit = (s) => {
    if (!s) return;
    const cls = [bold && "b", fg !== null && `c${fg}`].filter(Boolean);
    const esc = s.replace(/[&<>"]/g, (c) => HTML[c]);
    out += cls.length ? `<span class="${cls.join(" ")}">${esc}</span>` : esc;
  };
  for (const m of text.matchAll(TOKEN)) {
    emit(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] === undefined) continue;
    const ps = (m[1] || "0").split(";").map(Number);
    for (let k = 0; k < ps.length; k++) {
      const p = ps[k];
      if (p === 38 || p === 48) k += ps[k + 1] === 5 ? 2 : 4; // drop colour
      else if (p === 0) { bold = false; fg = null; }
      else if (p === 1) bold = true;
      else if (p === 22) bold = false;
      else if (p === 39) fg = null;
      else if (p >= 30 && p <= 37) fg = p - 30;
      else if (p >= 90 && p <= 97) fg = p - 90 + 8;
    }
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
