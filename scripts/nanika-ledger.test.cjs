/* eslint-disable @typescript-eslint/no-require-imports -- Standard-Python ledger integration on temporary copies only. */
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const sharp = require("sharp");

test("universe ledger preparation, partial acknowledgment and legacy reconciliation preserve workbook contents", {
  skip: !process.env.NANIKA_LEDGER_TOOL_DIR,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nanika-ledger-copy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let index = 1; index <= 8; index++) {
    await sharp({ create: { width: 16, height: 24, channels: 3, background: { r: index * 25, g: 50, b: 100 } } })
      .jpeg().toFile(path.join(root, `${700000 + index}_front.jpg`));
  }
  execFileSync("python3", [path.join(__dirname, "test-nanika-ledger.py"), process.env.NANIKA_LEDGER_TOOL_DIR, root], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, stdio: "pipe",
  });
});
