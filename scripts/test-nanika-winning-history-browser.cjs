/* eslint-disable @typescript-eslint/no-require-imports -- Real UI, local server and mocked read-only history. */
const assert = require("node:assert/strict");
const path = require("node:path");
const http = require("node:http");
const repo = process.env.YUMETSUKI_TEST_REPO || path.resolve(__dirname, "..");
const { build } = require(require.resolve("esbuild", { paths: [repo] }));
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

async function run() {
  const bundle = await build({
    stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client';
      import History from './components/nanika-gacha/NanikaWinningHistory';
      import {NANIKA_TIERS} from './functions/src/nanikaGachaTypes';
      import styles from './components/nanika-gacha/nanika.module.css';
      createRoot(document.getElementById('root')).render(<main className={styles.page}>
        <h1>何かの景品ガチャ</h1>{NANIKA_TIERS.map(tier=><section key={tier.id} data-tier={tier.id}>
          <h2>{tier.label}</h2><History tier={tier.id}/></section>)}
      </main>);`, loader: "tsx", resolveDir: repo },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", outfile: "fixture.js",
    plugins: [{ name: "public-assets", setup(builder) {
      builder.onResolve({ filter: /^next\/image$/ }, () => ({ path: "next-image", namespace: "fixture-image" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture-image" }, () => ({ contents: "import React from 'react'; export default function Image({unoptimized,...props}) { void unoptimized; return <img {...props}/>; }", loader: "jsx", resolveDir: repo }));
      builder.onResolve({ filter: /^\// }, args => args.kind === "url-token" ? { path: args.path, external: true } : undefined);
    } }],
  });
  const server = http.createServer((req, res) => {
    if (req.url === "/mock-prize.svg") { res.setHeader("Content-Type", "image/svg+xml"); return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="220"><rect width="160" height="220" fill="#e2e8f0"/><rect x="15" y="50" width="130" height="150" fill="#075985"/><text x="80" y="30" text-anchor="middle" font-size="18">PSA 9</text></svg>'); }
    if (req.url === "/missing-prize.webp") { res.statusCode = 404; return res.end(); }
    const output = bundle.outputFiles.find(file => file.path.endsWith(req.url === "/fixture.css" ? ".css" : ".js"));
    if (req.url === "/fixture.js" || req.url === "/fixture.css") {
      res.setHeader("Content-Type", req.url.endsWith(".css") ? "text/css" : "application/javascript"); res.end(output.text);
    } else { res.setHeader("Content-Type", "text/html"); res.end('<html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script></html>'); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const [engineName, engine] of [["chromium", chromium], ["webkit", webkit]]) {
      const browser = await engine.launch();
      try {
        for (const width of [320, 375]) {
          const context = await browser.newContext({ viewport: { width, height: 900 } });
          const page = await context.newPage();
          const errors = [], calls = [], imageCalls = [];
          let failStar = true, releaseOld;
          const waiting = new Promise(resolve => { releaseOld = resolve; });
          page.on("pageerror", error => errors.push(error.message));
          await context.route("**/*", async route => {
            const url = new URL(route.request().url());
            if (url.origin !== base) return route.abort();
            if (["/mock-prize.svg", "/missing-prize.webp"].includes(url.pathname)) imageCalls.push(url.pathname);
            if (url.pathname !== "/api/nanika-gacha/history") return route.continue();
            const tier = url.searchParams.get("tier"), cursor = url.searchParams.get("cursor");
            calls.push({ tier, cursor });
            if (tier === "star" && failStar) { failStar = false; return route.fulfill({ status: 503, body: "unavailable" }); }
            const firstPresent = tier === "present" && calls.filter(call => call.tier === tier).length === 1;
            if (firstPresent) await waiting;
            const now = Date.now();
            const statuses = ["pending", "shipping_requested", "shipped", "points", "shipping_cancelled"];
            const items = Array.from({ length: cursor ? 6 : 20 }, (_, index) => {
              const n = cursor ? index + 19 : index;
              return { id: `win-${n}`, name: firstPresent ? "遅延した古い結果" : `景品${n}・長い日本語の名称も折り返して表示されます（PSA9）`,
                image: n === 1 ? "/missing-prize.webp" : "/mock-prize.svg", nickname: `ニックネーム${n}`, acceptedAt: now - n * 60000, status: statuses[n % 5],
                points: n % 5 >= 3 ? 100 : null, automatic: n % 5 === 3, expired: n === 0 };
            });
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ items,
              since: now - 30 * 86400000, asOf: now, nextCursor: cursor || tier !== "psa" ? null : "page-two" }) }).catch(() => {});
          });
          await page.goto(base);
          await page.getByRole("heading", { name: "何かの景品ガチャ", exact: true }).waitFor();
          assert.equal(calls.length, 0, "Mounting all categories must not request any history");
          assert.equal(imageCalls.length, 0, "History thumbnails must not load before opening history");
          const psa = page.locator('[data-tier="psa"]');
          await psa.getByRole("button", { name: "当選履歴", exact: true }).evaluate(button => { button.click(); button.click(); });
          await psa.getByText("発送済み", { exact: true }).first().waitFor();
          assert.equal(calls.length, 1); assert.equal(calls[0].tier, "psa");
          const thumbnail = psa.locator('img').first();
          await thumbnail.waitFor();
          await page.waitForFunction(() => { const image=document.querySelector('[data-tier="psa"] img'); return image?.complete && image.naturalWidth > 0; });
          assert.deepEqual(await thumbnail.evaluate(img=>({width:img.getBoundingClientRect().width,height:img.getBoundingClientRect().height,loading:img.loading})), {width:64,height:88,loading:"lazy"});
          await psa.getByText("画像なし", {exact:true}).first().waitFor();
          for (const text of ["受取方法を保留中", "発送待ち", "発送済み", "ポイント受取済み", "発送キャンセル・ポイント受取済み"]) {
            assert.ok(await psa.getByText(text, { exact: true }).count());
          }
          await psa.getByText("受取期限を過ぎており、自動ポイント化の処理待ちです。", { exact: true }).waitFor();
          await psa.getByRole("button", { name: "次の20件を表示", exact: true }).click();
          await psa.getByText("ニックネーム：ニックネーム24", { exact: true }).waitFor();
          assert.equal(await psa.locator("ol > li").count(), 25, "Deduplicate rows across page boundaries");
          assert.deepEqual(calls[1], { tier: "psa", cursor: "page-two" });
          await psa.getByRole("button", { name: "当選履歴を閉じる", exact: true }).click();
          await psa.getByRole("button", { name: "当選履歴", exact: true }).click();
          assert.equal(calls.length, 2, "Reopening loaded history must not reload it");
          await psa.getByRole("button", { name: "最新の履歴に更新", exact: true }).click();
          await page.waitForFunction(() => document.querySelector('[data-tier="psa"] ol').children.length === 20);
          assert.deepEqual(calls[2], { tier: "psa", cursor: null });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          await page.screenshot({ path: `/tmp/nanika-winning-history-${engineName}-${width}.png` });

          const star = page.locator('[data-tier="star"]');
          await star.getByRole("button", { name: "当選履歴", exact: true }).click();
          await star.getByRole("alert").waitFor();
          await star.getByRole("button", { name: "最新の履歴に更新", exact: true }).click();
          await star.getByText("発送済み", { exact: true }).first().waitFor();
          assert.equal(await star.getByRole("alert").count(), 0);

          const present = page.locator('[data-tier="present"]');
          await present.getByRole("button", { name: "当選履歴", exact: true }).click();
          await present.getByRole("status").waitFor();
          await present.getByRole("button", { name: "当選履歴を閉じる", exact: true }).click();
          await present.getByRole("button", { name: "当選履歴", exact: true }).click();
          await present.getByText("発送済み", { exact: true }).first().waitFor();
          releaseOld();
          await page.waitForLoadState("networkidle");
          assert.equal(await present.getByText("遅延した古い結果", { exact: true }).count(), 0);
          assert.deepEqual(errors, []);
          console.log(`${engineName} ${width}px: lazy load, tier separation, paging, states, refresh, retry, cancellation and layout passed`);
          await context.close();
        }
      } finally { await browser.close(); }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
