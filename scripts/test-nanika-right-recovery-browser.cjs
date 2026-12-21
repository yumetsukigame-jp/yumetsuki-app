/* eslint-disable @typescript-eslint/no-require-imports -- Runs the real editor with local-only mocked services. */
const assert = require("node:assert/strict");
const path = require("node:path");
const http = require("node:http");
const repo = process.env.YUMETSUKI_TEST_REPO || path.resolve(__dirname, "..");
const { build } = require(require.resolve("esbuild", { paths: [repo] }));
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

async function run() {
  const bundle = await build({
    stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client';
      import Editor from './components/admin/NanikaRightEditor';
      window.fixture = {requests:[], receipts:[], rights:0, mode:'reject', failRefresh:false};
      window.mockNanika = async (name, data) => {
        const f = window.fixture;
        if (name === 'adminGetUserNanikaRights') {
          if (f.failRefresh) { f.failRefresh = false; throw Error('refresh unavailable'); }
          return {items:[{tier:'universe', remainingRights:f.rights}]};
        }
        f.requests.push({...data});
        if (f.mode === 'reject') throw Object.assign(Error('理由を訂正してください'), {code:'functions/invalid-argument'});
        if (!f.receipts.includes(data.requestId)) { f.receipts.push(data.requestId); f.rights++; }
        if (f.mode === 'unknown') { f.mode = 'success'; throw Object.assign(Error('結果未確認'), {code:'functions/internal'}); }
        return {remainingRights:f.rights};
      };
      createRoot(document.getElementById('root')).render(<Editor uid="recipient" nickname="確認用"/>);`,
      loader: "tsx", resolveDir: repo },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic",
    plugins: [{ name: "isolated-services", setup(builder) {
      builder.onResolve({ filter: /^(firebase\/auth|@\/firebase|@\/app\/lib\/nanikaGacha)$/ }, args => ({ path: args.path, namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents:
        args.path === "firebase/auth" ? "export const onAuthStateChanged=(auth,cb)=>{queueMicrotask(()=>cb(auth.currentUser));return()=>{}};" :
        args.path === "@/firebase" ? "export const auth={currentUser:{uid:'admin'}};" :
        `export {NANIKA_TIERS} from ${JSON.stringify(path.join(repo, "functions/src/nanikaGachaTypes.ts"))}; export const callNanika=(...args)=>window.mockNanika(...args);`, resolveDir: repo }));
      builder.onResolve({ filter: /\.module\.css$/ }, () => ({ path: "styles", namespace: "style-fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "style-fixture" }, () => ({ contents: "export default {};" }));
    } }],
  });
  const server = http.createServer((req, res) => {
    if (req.url === "/editor.js") { res.setHeader("Content-Type", "application/javascript"); res.end(bundle.outputFiles[0].text); }
    else { res.setHeader("Content-Type", "text/html"); res.end('<html lang="ja"><meta charset="utf-8"><div id="root"></div><script src="/editor.js"></script></html>'); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const [name, engine] of [["Chromium", chromium], ["WebKit", webkit]]) {
      const browser = await engine.launch();
      try {
        const context = await browser.newContext({ viewport: { width: 375, height: 900 } });
        await context.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
        const page = await context.newPage();
        const errors = []; page.on("pageerror", e => errors.push(e.message));
        await page.goto(base);
        const reason = page.getByLabel("付与理由（任意）"), select = page.getByLabel("付与するガチャ");
        const main = page.getByRole("button", { name: "選択したガチャの権利を1回付与", exact: true });
        const dialog = page.getByRole("dialog");
        await select.selectOption("universe");
        await reason.fill("<訂正対象>"); await main.click();
        await dialog.getByRole("button", { name: "確認して1回付与", exact: true }).click();
        await page.getByRole("alert").filter({ hasText: "< と >" }).waitFor();
        assert.equal(await reason.isEnabled(), true);
        assert.equal(await page.evaluate(() => fixture.requests.length), 0);
        assert.equal(await page.evaluate(() => sessionStorage.getItem("admin-nanika-right:admin:recipient")), null);

        await reason.fill("訂正済み"); await main.click();
        await dialog.getByRole("button", { name: "確認して1回付与", exact: true }).click();
        await page.getByRole("alert").filter({ hasText: "理由を訂正してください" }).waitFor();
        assert.equal(await reason.isEnabled(), true); assert.equal(await select.isEnabled(), true);
        assert.equal(await page.evaluate(() => sessionStorage.getItem("admin-nanika-right:admin:recipient")), null);

        await page.evaluate(() => { fixture.mode = "unknown"; });
        await main.click(); await dialog.getByRole("button", { name: "確認して1回付与", exact: true }).click();
        await dialog.getByRole("alert").filter({ hasText: "結果未確認" }).waitFor();
        assert.equal(await reason.isDisabled(), true);
        const saved = await page.evaluate(() => sessionStorage.getItem("admin-nanika-right:admin:recipient"));
        assert.ok(saved);
        await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
        await page.getByRole("button", { name: "同じ内容で付与結果を確認", exact: true }).click();
        await page.getByRole("status").filter({ hasText: "1回付与しました" }).waitFor();
        const result = await page.evaluate(() => fixture);
        assert.equal(result.rights, 1); assert.equal(result.receipts.length, 1);
        assert.equal(result.requests[1].requestId, result.requests[2].requestId);

        await page.evaluate(() => { fixture.failRefresh = true; });
        await main.click(); await dialog.getByRole("button", { name: "確認して1回付与", exact: true }).click();
        await page.getByRole("alert").filter({ hasText: "付与は完了しています" }).waitFor();
        assert.equal(await page.evaluate(() => fixture.rights), 2);
        assert.equal(await page.evaluate(() => sessionStorage.getItem("admin-nanika-right:admin:recipient")), null);
        await page.getByRole("button", { name: "権利を再取得", exact: true }).click();
        await page.getByText(/宇宙級.*：2回/).waitFor();

        await page.evaluate(() => sessionStorage.setItem("admin-nanika-right:admin:recipient", JSON.stringify({
          uid: "recipient", tier: "universe", requestId: "old-rejected", confirmed: true, reason: "<以前の入力>" })));
        await page.reload();
        await page.getByRole("button", { name: "同じ内容で付与結果を確認", exact: true }).click();
        await page.getByRole("alert").filter({ hasText: "< と >" }).waitFor();
        assert.equal(await reason.isEnabled(), true);
        assert.equal(await page.evaluate(() => fixture.requests.length), 0);
        assert.deepEqual(errors, []);
        console.log(`${name}: local validation, server rejection, replay safety, refresh failure and saved rejection passed`);
        await context.close();
      } finally { await browser.close(); }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
