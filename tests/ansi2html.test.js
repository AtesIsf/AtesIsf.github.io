const test = require("node:test");
const assert = require("node:assert/strict");
const { ansi2html } = require("../scripts/ansi2html.js");

const E = "\x1b";

test("plain text passes through", () => {
  assert.equal(ansi2html("hi\n"), "hi\n");
});

test("bold bright cyan then reset", () => {
  assert.equal(ansi2html(`${E}[0;1;96mA${E}[0m B`),
    '<span class="b c14">A</span> B');
});

test("30-37 and 90-97 map to c0-c15, 39 clears colour", () => {
  assert.equal(ansi2html(`${E}[30mA${E}[37mB${E}[90mC${E}[97mD${E}[39mE`)
    .replace(/<span\nclass/g, "<span class"),
    '<span class="c0">A</span><span class="c7">B</span>' +
    '<span class="c8">C</span><span class="c15">D</span>E');
});

test("empty SGR resets", () => {
  assert.equal(ansi2html(`${E}[1mA${E}[mB`), '<span class="b">A</span>B');
});

test("SGR 22 clears bold, 38/48 extended colours are dropped", () => {
  assert.equal(ansi2html(`${E}[1mA${E}[22mB`), '<span class="b">A</span>B');
  assert.equal(ansi2html(`${E}[38;5;31mA${E}[48;2;1;2;3;1mB`),
    'A<span class="b">B</span>');
});

test("HTML is escaped", () => {
  assert.equal(ansi2html(`<a href="x">&</a>`),
    "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
});

test("unknown escapes are dropped, no ESC byte survives", () => {
  const out = ansi2html(`${E}[2JA${E}[1;31;44mB${E}[?25l${E}`);
  assert.equal(out, 'A<span class="b c1">B</span>');
  assert.ok(!out.includes(E));
});

test("long lines are broken inside tags", () => {
  const x = "x".repeat(20);
  const out = ansi2html(`${E}[96m${x}${E}[92m${x}${E}[91m${x}${E}[93m${x}`);
  assert.ok(out.includes("\n"));
  for (const l of out.split("\n")) assert.ok(l.length <= 80, l);
  assert.equal(out.replace(/<span\nclass/g, "<span class"),
    `<span class="c14">${x}</span><span class="c10">${x}</span>` +
    `<span class="c9">${x}</span><span class="c11">${x}</span>`);
});
