/* eslint-disable @typescript-eslint/no-require-imports -- Browser fixtures use only loopback and mocked Firebase responses. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const base = process.env.ADMIN_SHIPPING_TEST_URL || "http://127.0.0.1:3227";
if (new URL(base).hostname !== "127.0.0.1") throw Error("Only loopback tests are allowed");
const apiKey = fs.readFileSync(path.join(__dirname, "../firebase.ts"), "utf8").match(/apiKey: "([^"]+)"/)[1];
const uid = "admin_shipping_fixture", recipient = "recipient-fixture";
const token = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({
  aud: "point-app-1f854", sub: uid, user_id: uid, iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600, firebase: { sign_in_provider: "password" },
})).toString("base64url")}.mock`;
const cors = { "Access-Control-Allow-Origin": base, "Access-Control-Allow-Credentials": "true",
  "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" };

async function run() {
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await engine.launch();
    try {
      for (const width of [360, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 } });
        try {
          await context.addInitScript(({ apiKey, uid, recipient, token }) => {
            sessionStorage.setItem("home-user", JSON.stringify({ uid, nickname: "画面確認", points: 100, totalLoginDays: 1 }));
            window.mockAdminUser = { points: 100, displayName: "当選者", email: "recipient@example.invalid", xAccountConfirmed: true };
            window.mockAdminShipping = {
              shippingPending: [
                { id: "normal-request", requestId: "normal-request", uid: recipient, rewardId: "fixture", name: "通常商品",
                  cost: 40, requestedAt: Date.now() + 1000, timestamp: Date.now(), status: "pending" },
                { id: "nanika-request", requestId: "nanika-request", uid: recipient, name: "何かの景品",
                  cost: 30, source: "nanika-gacha", nanikaImageId: "fixture-image", requestedAt: Date.now(), status: "pending" },
              ],
              shippingDone: [], selectedRewards: [], shippingHistory: [],
            };
            window.mockAdminGetDocs = async reference => {
              const collection = reference.path || reference._query.path.canonicalString();
              return { docs: (window.mockAdminShipping[collection] || []).map(item => ({ id: item.id, data: () => item })) };
            };
            window.mockAdminGetDoc = async () => ({ exists: () => true, data: () => window.mockAdminUser });
            window.mockAdminHistory = [
              { id: "modern", added: -20, createdAt: Date.now(), source: "admin-edit", code: null,
                type: null, reason: "記録済みの調整理由", pointsAfter: 100 },
              { id: "legacy", added: 10, createdAt: Date.now() - 1000, source: null, code: "LEGACY",
                type: "通常コード", reason: null, pointsAfter: null },
              { id: "code-less", added: 5, createdAt: Date.now() - 2000, source: "nanika-gacha", code: null,
                type: null, reason: null, pointsAfter: null },
            ];
            const open = indexedDB.open("firebaseLocalStorageDb", 1);
            open.onupgradeneeded = () => open.result.createObjectStore("firebaseLocalStorage", { keyPath: "fbase_key" });
            open.onsuccess = () => {
              const tx = open.result.transaction("firebaseLocalStorage", "readwrite");
              tx.objectStore("firebaseLocalStorage").put({
                fbase_key: `firebase:authUser:${apiKey}:[DEFAULT]`,
                value: { uid, email: "admin@example.invalid", emailVerified: true, isAnonymous: false,
                  providerData: [], apiKey, appName: "[DEFAULT]", createdAt: String(Date.now()), lastLoginAt: String(Date.now()),
                  stsTokenManager: { refreshToken: "mock-only", accessToken: token, expirationTime: Date.now() + 3600000 } },
              });
              tx.oncomplete = () => { open.result.close(); window.adminFixtureSeeded = true; };
            };
          }, { apiKey, uid, recipient, token });
          const requests = [];
          let failEditOnce = true;
          const page = await context.newPage();
          await context.route("**/*", async route => {
            const url = new URL(route.request().url());
            if (url.origin === base) {
              if (url.pathname === "/mock-admin-bootstrap") return route.fulfill({ contentType: "text/html", body: "<html><body></body></html>" });
              if (/\/chunks\/app\/admin\/layout-[^/]+\.js$/.test(url.pathname)) {
                const response = await route.fetch(), text = await response.text(), cache = text.match(/([\w$]+)=new Set;/);
                assert.ok(cache, "Admin cache fixture requires updating");
                return route.fulfill({ response, body: text.replace(cache[0], `${cache[1]}=new Set(["${uid}"]);`) });
              }
              if (/\/chunks\/app\/admin\/(?:shipping|users\/(?:%5Buid%5D|\[uid\]))\/page-[^/]+\.js$/.test(url.pathname)) {
                const response = await route.fetch();
                let text = await response.text();
                const single = text.match(/\(0,([\w$]+)\.([\w$]+)\)\(\(0,[\w$]+\.[\w$]+\)\([\w$]+\.db,"users",/);
                assert.ok(single, "User document fixture requires updating");
                text = text.replaceAll(`(0,${single[1]}.${single[2]})(`, "window.mockAdminGetDoc(");
                if (url.pathname.includes("/shipping/")) {
                  const multiple = text.match(/\(\)=>\(0,([\w$]+)\.([\w$]+)\)\(\(0,[\w$]+\.[\w$]+\)\(\(0,[\w$]+\.[\w$]+\)\([\w$]+\.db,"shippingPending"/);
                  assert.ok(multiple, "Shipping list fixture requires updating");
                  text = text.replaceAll(`(0,${multiple[1]}.${multiple[2]})(`, "window.mockAdminGetDocs(");
                }
                return route.fulfill({ response, body: text });
              }
              return route.continue();
            }
            if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
              ...cors, "Access-Control-Allow-Headers": route.request().headers()["access-control-request-headers"] || cors["Access-Control-Allow-Headers"],
            } });
            if (url.hostname === "identitytoolkit.googleapis.com") return route.fulfill({ contentType: "application/json",
              headers: cors, body: JSON.stringify({ users: [{ localId: uid, email: "admin@example.invalid", emailVerified: true }] }) });
            if (url.hostname === "us-east1-point-app-1f854.cloudfunctions.net") {
              const data = route.request().postDataJSON()?.data;
              requests.push({ name: url.pathname, data });
              let result;
              if (url.pathname === "/recordDailyLogin") result = { points: 100, totalLoginDays: 1 };
              else if (url.pathname === "/adminCancelShipping") {
                await page.evaluate(data => {
                  const record = window.mockAdminShipping.shippingPending.find(item => item.id === data.id);
                  window.mockAdminShipping.shippingPending = window.mockAdminShipping.shippingPending.filter(item => item.id !== data.id);
                  window.mockAdminShipping.shippingHistory.push({ ...record, status: "cancelled", refundPoints: data.refundPoints });
                }, data);
                result = { refundPoints: data.refundPoints, stockRestored: true };
              } else if (url.pathname === "/adminGetPointHistory") {
                result = await page.evaluate(data => ({
                  items: window.mockAdminHistory.slice(data.cursor ? 2 : 0, data.cursor ? undefined : 2),
                  nextCursor: !data.cursor && window.mockAdminHistory.length > 2 ? { seconds: 1, nanoseconds: 0, id: "legacy" } : null,
                }), data);
              } else if (url.pathname === "/adminEditUserPoints") {
                if (failEditOnce) {
                  failEditOnce = false;
                  return route.fulfill({ contentType: "application/json", headers: cors,
                    body: JSON.stringify({ error: { status: "INTERNAL", message: "通信結果を確認できません" } }) });
                }
                await page.evaluate(data => {
                  const previous = window.mockAdminUser.points;
                  window.mockAdminUser.points = data.points;
                  if (data.recordHistory) window.mockAdminHistory.unshift({ id: data.requestId, added: data.points - previous,
                    createdAt: Date.now(), source: "admin-edit", code: null, type: null, reason: data.reason, pointsAfter: data.points });
                }, data);
                result = { points: data.points };
              } else return route.abort();
              return route.fulfill({ contentType: "application/json", headers: cors, body: JSON.stringify({ result }) });
            }
            return route.abort();
          });
          await page.goto(`${base}/mock-admin-bootstrap`);
          await page.waitForFunction(() => window.adminFixtureSeeded);
          await page.goto(`${base}/admin/shipping`);
          const cancel = page.getByRole("button", { name: "申請をキャンセルする", exact: true });
          await cancel.first().waitFor();
          assert.equal(await cancel.count(), 2);
          assert.equal(await cancel.first().evaluate(element => element.previousElementSibling.textContent), "発送済みにする");
          assert.equal(await page.getByRole("link", { name: "ユーザー管理を開く" }).first().getAttribute("href"), `/admin/users/${recipient}`);
          page.once("dialog", dialog => dialog.dismiss());
          await cancel.first().click();
          assert.equal(requests.filter(item => item.name === "/adminCancelShipping").length, 0, "Declining must not cancel");
          const dialogs = [];
          const accept = async dialog => { dialogs.push(dialog.message()); await dialog.accept(dialog.type() === "prompt" ? "71" : undefined); };
          page.on("dialog", accept);
          await cancel.nth(1).click();
          await page.getByRole("status").filter({ hasText: "71ポイント" }).waitFor();
          assert.equal(dialogs.length, 2);
          assert.ok(dialogs[1].includes("71ポイント"));
          assert.equal(requests.find(item => item.name === "/adminCancelShipping").data.refundPoints, 71);
          await cancel.first().click();
          await page.getByRole("status").filter({ hasText: "40ポイント" }).waitFor();
          page.off("dialog", accept);
          await page.getByRole("button", { name: /^キャンセル済み/ }).click();
          await page.getByText("キャンセル済み：40ポイント返還", { exact: true }).waitFor();
          assert.equal(await cancel.count(), 0);
          assert.equal(await page.getByRole("button", { name: "発送済みにする", exact: true }).count(), 0);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

          await page.goto(`${base}/admin/users/${recipient}`);
          await page.getByText("記録済みの調整理由", { exact: false }).waitFor();
          assert.deepEqual(await page.getByRole("heading", { name: "ユーザー管理・ポイント履歴" })
            .locator("..").getByRole("alert").allTextContents(), []);
          await page.getByRole("button", { name: "次の50件を見る" }).click();
          await page.getByText("何かの景品ガチャ", { exact: false }).waitFor();
          const pointEditorButton = page.getByRole("button", { name: "ポイント編集", exact: true });
          const buttonAppearance = await pointEditorButton.evaluate(element => {
            const style = getComputedStyle(element);
            return { borderStyle: style.borderTopStyle, borderWidth: parseFloat(style.borderTopWidth),
              background: style.backgroundColor, height: element.getBoundingClientRect().height };
          });
          assert.notEqual(buttonAppearance.borderStyle, "none", "Point editing must have a visible button frame");
          assert.ok(buttonAppearance.borderWidth > 0);
          assert.notEqual(buttonAppearance.background, "rgba(0, 0, 0, 0)");
          assert.ok(buttonAppearance.height >= 44, "Point editing must have a tappable button area");
          await pointEditorButton.click();
          const dialog = page.getByRole("dialog", { name: "ポイント編集" });
          await dialog.getByRole("spinbutton").fill("240");
          await dialog.getByRole("button", { name: "ポイントを保存", exact: true }).click();
          assert.equal(requests.filter(item => item.name === "/adminEditUserPoints").length, 0, "Recorded edits require a reason");
          await dialog.getByRole("textbox").fill("ポイント調整の確認");
          await dialog.getByRole("button", { name: "ポイントを保存", exact: true }).click();
          await dialog.getByRole("alert").waitFor();
          assert.equal(await dialog.getByRole("spinbutton").isDisabled(), true);
          await dialog.getByRole("button", { name: "同じ内容で再試行", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
          const edits = requests.filter(item => item.name === "/adminEditUserPoints");
          assert.deepEqual(edits[0].data, edits[1].data, "Retries must retain the request ID and payload");
          await page.getByText("理由：ポイント調整の確認", { exact: true }).waitFor();
          await page.getByRole("button", { name: "ポイント編集", exact: true }).click();
          await dialog.getByRole("checkbox", { name: "変更履歴を記録する" }).uncheck();
          assert.equal(await dialog.getByRole("textbox").count(), 0);
          await dialog.getByRole("spinbutton").fill("260");
          await dialog.getByRole("button", { name: "ポイントを保存", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });
          assert.equal(requests.filter(item => item.name === "/adminEditUserPoints").at(-1).data.recordHistory, false);
          assert.equal(await page.evaluate(() => window.mockAdminUser.points), 260);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          console.log(`${name} ${width}px: cancellation confirmation, conversion, recipient link, history and optional point editing passed`);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); }
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
