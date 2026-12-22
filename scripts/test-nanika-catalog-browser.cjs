/* eslint-disable @typescript-eslint/no-require-imports -- Loopback-only UI checks with mock services. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");

const base = process.env.NANIKA_TEST_URL || "http://127.0.0.1:3215";
if (new URL(base).hostname !== "127.0.0.1") throw Error("Only loopback UI checks are allowed");
const image = fs.readFileSync(path.join(__dirname, "..", "public/menu/thumbnails/nanika-gacha.png"));

async function runEngine(engineName, engine) {
  const browser = await engine.launch();
  try {
    for (const width of [360, 390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      let satelliteFails = true;
      const catalogueRequests = [], imageRequests = [], errors = [];
      await context.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.hostname === "us-east1-point-app-1f854.cloudfunctions.net" && url.pathname.endsWith("/listNanikaGachaPrizes")) {
          const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization" };
          if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
          const { tier } = request.postDataJSON().data;
          return route.fulfill({ contentType: "application/json", headers, body: JSON.stringify({
            result: { items: [{ id: "existing-gallery", tier, name: "既存ページの景品",
              image: "/api/nanika-gacha/images/existing-gallery" }], nextCursor: null },
          }) });
        }
        if (url.origin !== base) return route.abort();
        if (url.pathname === "/api/nanika-gacha/prizes") {
          assert.equal(request.headers().authorization, undefined);
          catalogueRequests.push(url);
          const tier = url.searchParams.get("tier"), cursor = url.searchParams.get("cursor");
          if (tier === "satellite" && satelliteFails) {
            return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Mock failure"}' });
          }
          const indexes = tier === "star" ? [] : tier === "psa" ? cursor ? [49, 50, 51] : Array.from({ length: 50 }, (_, i) => i) : tier === "planet" ? [0, 1] : [0];
          return route.fulfill({ contentType: "application/json", body: JSON.stringify({
            items: indexes.map(index => ({ id: `${tier}-${index}`, tier, name: tier === "planet" ?
              "2026 POKEMON JAPANESE M3-NULLIFYING ZERO 115 ROSA'S ENCOURAGEMENT SPECIAL ART RARE" :
              `${tier}景品${tier === "psa" && [1, 50].includes(index) ? 0 : index}`,
              image: `/api/nanika-gacha/images/${tier}-${index}` })),
            nextCursor: tier === "psa" && !cursor ? "next" : null,
          }) });
        }
        if (url.pathname.startsWith("/api/nanika-gacha/images/")) {
          imageRequests.push(url);
          return route.fulfill({ contentType: "image/png", body: image });
        }
        return route.continue();
      });
      const page = await context.newPage();
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${base}/nanika-gacha/guide`);
      await page.getByRole("link", { name: "景品候補を見る（ログイン不要）" }).click();
      await page.getByRole("heading", { name: "何かの景品ガチャ：景品一覧", exact: true }).waitFor();
      assert.equal(await page.locator('details[id^="prizes-"]').count(), 6);
      assert.equal(await page.locator('details[id^="prizes-"][open]').count(), 0);
      assert.deepEqual(await page.locator('details[id^="prizes-"]').evaluateAll(sections => sections.map(section => section.id)),
        ["prizes-psa", "prizes-satellite", "prizes-planet", "prizes-star", "prizes-universe", "prizes-present"]);
      const psa = page.locator("#prizes-psa"), satellite = page.locator("#prizes-satellite");
      const planet = page.locator("#prizes-planet"), star = page.locator("#prizes-star");
      assert.equal(await psa.getByRole("button", { name: "psa景品0（2点）を拡大", exact: true }).isVisible(), false);
      await psa.locator("summary").focus();
      await psa.locator("summary").press("Enter");
      await psa.getByRole("button", { name: "psa景品0（2点）を拡大", exact: true }).waitFor();
      assert.equal(await page.locator('details[id^="prizes-"][open]').count(), 1);
      const categoryNav = page.getByRole("navigation", { name: "景品のカテゴリー", exact: true });
      await categoryNav.getByRole("link", { name: /惑星級/ }).click();
      assert.equal(await planet.evaluate(element => element.open), true);
      await planet.locator("summary").click();
      assert.equal(await planet.evaluate(element => element.open), false);
      await categoryNav.getByRole("link", { name: /惑星級/ }).click();
      assert.equal(await planet.evaluate(element => element.open), true, "A repeated category link reopens a closed list");
      await satellite.locator("summary").click();
      await star.locator("summary").click();
      assert.deepEqual([...new Set(catalogueRequests.map(url => url.searchParams.get("tier")))].sort(), ["planet", "present", "psa", "satellite", "star", "universe"]);
      assert.equal(await psa.locator("li").count(), 49);
      assert.equal(await psa.getByText("×2", { exact: true }).count(), 1);
      await satellite.getByRole("alert").waitFor();
      await star.getByText("ただいま景品を準備しています。").waitFor();
      assert.equal(await planet.locator("li").count(), 1, "One category failure must not hide the others");
      assert.ok(imageRequests.every(url => !url.searchParams.has("size")), "Full images must be fetched only after selection");
      await psa.getByRole("button", { name: "psa景品0（2点）を拡大", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("heading", { name: "psa景品0", exact: true }).waitFor();
      await dialog.getByText("同じ名称の景品：2点（代表画像）", { exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector('dialog img')?.complete);
      assert.ok(imageRequests.some(url => url.pathname.endsWith("/psa-0") && url.searchParams.get("size") === "full"));
      await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
      await categoryNav.getByRole("link", { name: /宇宙級/ }).click();
      await page.locator("#prizes-universe").getByRole("button", { name: "universe景品0を拡大", exact: true }).click();
      await dialog.getByRole("heading", { name: "universe景品0", exact: true }).waitFor();
      assert.equal(await dialog.getAttribute("aria-labelledby"), "nanika-prize-name-universe");
      await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
      await categoryNav.getByRole("link", { name: "何かのプレゼントガチャ", exact: true }).click();
      await page.locator("#prizes-present").getByRole("button", { name: "present景品0を拡大", exact: true }).click();
      await dialog.getByRole("heading", { name: "present景品0", exact: true }).waitFor();
      assert.equal(await dialog.getAttribute("aria-labelledby"), "nanika-prize-name-present");
      await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
      await psa.getByRole("button", { name: "何かのPSAガチャの次の50件を表示", exact: true }).click();
      await psa.getByRole("button", { name: "psa景品51を拡大", exact: true }).waitFor();
      assert.equal(await psa.locator("li").count(), 50);
      await psa.getByRole("button", { name: "psa景品0（3点）を拡大", exact: true }).waitFor();
      assert.equal(await psa.getByText("×3", { exact: true }).count(), 1);
      assert.equal(await psa.getByRole("button", { name: "psa景品49を拡大", exact: true }).count(), 1);
      const requestCount = catalogueRequests.length;
      await psa.locator("summary").click();
      assert.equal(await psa.getByRole("button", { name: "psa景品51を拡大", exact: true }).isVisible(), false);
      await psa.locator("summary").click();
      await psa.getByRole("button", { name: "psa景品51を拡大", exact: true }).waitFor();
      assert.equal(await psa.locator("li").count(), 50, "Closing and reopening preserves loaded prizes");
      assert.equal(catalogueRequests.length, requestCount);
      await psa.getByRole("button", { name: "何かのPSAガチャの景品一覧を再取得", exact: true }).click();
      await psa.getByRole("button", { name: "psa景品0（2点）を拡大", exact: true }).waitFor();
      assert.equal(await psa.getByText("×3", { exact: true }).count(), 0);
      assert.equal(await psa.locator("li").count(), 49);
      satelliteFails = false;
      await satellite.getByRole("button", { name: /景品一覧を再取得/ }).click();
      await satellite.getByRole("button", { name: "satellite景品0を拡大", exact: true }).waitFor();
      assert.equal(await satellite.getByRole("alert").count(), 0);
      await satellite.getByRole("button", { name: "satellite景品0を拡大", exact: true }).click();
      await dialog.getByRole("heading", { name: "satellite景品0", exact: true }).waitFor();
      assert.equal(await dialog.getAttribute("aria-labelledby"), "nanika-prize-name-satellite");
      await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.ok(await page.evaluate(() => [...document.querySelectorAll('[aria-hidden="true"]')].some(element =>
        getComputedStyle(element).backgroundImage.includes("yumetsuki-stars.webp"))));
      await page.waitForLoadState("networkidle");
      await page.goto(`${base}/nanika-gacha/guide`);
      await page.goto(`${base}/nanika-gacha/prizes#prizes-universe`);
      await page.waitForFunction(() => document.querySelector("#prizes-universe")?.open);
      assert.equal(await page.locator('details[id^="prizes-"][open]').count(), 1);
      await page.locator("#prizes-universe").getByRole("button", { name: "universe景品0を拡大", exact: true }).waitFor();
      const publicRequestCount = catalogueRequests.length;
      await page.waitForLoadState("networkidle");
      await page.goto(`${base}/nanika-gacha/prizes/planet`);
      await page.getByRole("heading", { name: "何かのPSA10ガチャ（惑星級）の景品一覧", exact: true }).waitFor();
      await page.getByText("×2", { exact: true }).waitFor();
      await page.getByRole("button", { name: /ROSA'S ENCOURAGEMENT.*を拡大/ }).click();
      await page.getByRole("dialog").getByRole("heading", { name: /ROSA'S ENCOURAGEMENT/ }).waitFor();
      assert.ok(catalogueRequests.length > publicRequestCount, "Single-category pages also expose candidates without campaign publication");
      await page.getByRole("dialog").getByRole("button", { name: "閉じる", exact: true }).click();
      await page.waitForLoadState("networkidle");
      await page.goto(`${base}/nanika-gacha/prizes/universe`);
      await page.getByRole("heading", { name: "何かのPSA10ガチャ（宇宙級）の景品一覧", exact: true }).waitFor();
      await page.getByRole("button", { name: "universe景品0を拡大", exact: true }).click();
      await page.getByRole("dialog").getByRole("heading", { name: "universe景品0", exact: true }).waitFor();
      await page.getByRole("dialog").getByRole("button", { name: "閉じる", exact: true }).click();
      assert.deepEqual(errors, []);
      await context.close();
      console.log(`${engineName}: guest catalogue and category folding passed at ${width}px`);
    }
  } finally { await browser.close(); }
}
async function run() {
  for (const [engineName, engine] of [["Chromium", chromium], ["WebKit", webkit]]) {
    await runEngine(engineName, engine);
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
