const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("index.html has one rio marker pair, transcript has no ESC", () => {
  const h = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
  assert.equal(h.split("<!-- rio:begin -->").length, 2);
  assert.equal(h.split("<!-- rio:end -->").length, 2);
  const block = h.split("<!-- rio:begin -->")[1].split("<!-- rio:end -->")[0];
  assert.ok(block.includes("<pre"));
  assert.ok(block.includes("&gt;&gt;&gt; shutdown"));
  assert.ok(!block.includes("\x1b"));
});
