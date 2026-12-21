/* eslint-disable @typescript-eslint/no-require-imports -- Only loopback pages and isolated Firebase fixtures are used. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const { initialQuestState, advanceQuest, updateQuestScore } = require("../functions/lib/quest/engine");
const { applyQuestPsa } = require("../functions/lib/quest/psa");
const { rules } = require("../functions/test/quest-fixtures.cjs");
const base = process.env.QUEST_TEST_URL || "http://127.0.0.1:3227";
if (new URL(base).hostname !== "127.0.0.1") throw Error("Only loopback tests are allowed");
const uid = "multiplay-browser-fixture";
const apiKey = fs.readFileSync("firebase.ts", "utf8").match(/apiKey: "([^"]+)"/)[1];
const token = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({
  aud: "point-app-1f854", sub: uid, user_id: uid, iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600, firebase: { sign_in_provider: "password" },
})).toString("base64url")}.mock`;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS" };

async function run() {
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await engine.launch();
    try {
      for (const width of [320, 375]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
        try {
          await context.addInitScript(({ uid, apiKey, token }) => {
            sessionStorage.setItem("home-user", JSON.stringify({ uid, nickname: "三つの旅", points: 42 }));
            const open = indexedDB.open("firebaseLocalStorageDb", 1);
            open.onupgradeneeded = () => open.result.createObjectStore("firebaseLocalStorage", { keyPath: "fbase_key" });
            open.onsuccess = () => {
              const tx = open.result.transaction("firebaseLocalStorage", "readwrite");
              tx.objectStore("firebaseLocalStorage").put({ fbase_key: `firebase:authUser:${apiKey}:[DEFAULT]`, value: {
                uid, email: "multiplay@example.invalid", emailVerified: true, isAnonymous: false, providerData: [], apiKey, appName: "[DEFAULT]",
                stsTokenManager: { refreshToken: "mock", accessToken: token, expirationTime: Date.now() + 3600000 },
                createdAt: String(Date.now()), lastLoginAt: String(Date.now()),
              } });
              tx.oncomplete = () => { open.result.close(); window.multiplaySeeded = true; };
            };
          }, { uid, apiKey, token });
          const config = { ...rules, psaRanking: true, psaLimit: 2,
            presentReward: { winnerCount: 2, selection: "fragment_rank", benefit: { kind: "nanika_right", tier: "universe" } } };
          const run = { id: "multiplay-fixture", title: "三つの旅", description: "本番には接続しません",
            thumbnail: "/quest/menu-thumbnail-v2.jpg", startsAt: Date.now() - 100000, endsAt: Date.now() + 3600000,
            publicFlags: ["public", "x_account_match"], rules: config, version: 1, state: "published" };
          const players = [2, 3, 1].map((fragments, index) => {
            const player = { ...initialQuestState(), slotId: index + 1, publicId: `opaque-${index + 1}`,
              displayName: `三つの旅 ${index + 1}枠目`, normalGranted: 14, rescueGranted: 0,
              psaFragments: fragments, psaCollectedTiles: [], result: null, eligibleAt: Date.now(), eligibility: ["public"] };
            if (index === 0) Object.assign(player, { tileId: "s3-05", used: 8, starPoints: 35,
              pending: { kind: "branch", steps: 3 }, lastDie: 5 });
            if (index === 1) Object.assign(player, { tileId: "s3-20", used: 12, starPoints: 60, reachedStages: [1, 2, 3] });
            updateQuestScore(player, config);
            return player;
          });
          let fragmentVersion = 1, dropOnce = true, staleGetOnce = false, actionDelay = 150;
          let lateStart = () => {}, lateComplete = () => {};
          const actions = [], receipts = new Map();
          const aggregate = () => players.reduce((sum, player) => sum + player.psaFragments, 0);
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", error => errors.push(error.message));
          await context.route("**/*", async route => {
            const url = new URL(route.request().url());
            if (url.origin === base) {
              if (url.pathname === "/mock-multiplay") return route.fulfill({ contentType: "text/html", body: "<html></html>" });
              return route.continue();
            }
            if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
              ...cors, "Access-Control-Allow-Headers": route.request().headers()["access-control-request-headers"] || cors["Access-Control-Allow-Headers"],
            } });
            if (url.hostname === "identitytoolkit.googleapis.com") return route.fulfill({ headers: cors, contentType: "application/json",
              body: JSON.stringify({ users: [{ localId: uid, email: "multiplay@example.invalid", emailVerified: true }] }) });
            if (url.hostname !== "us-east1-point-app-1f854.cloudfunctions.net") return route.abort();
            const action = url.pathname.split("/").at(-1), input = route.request().postDataJSON().data;
            const slotId = input.slotId ?? 1, player = players[slotId - 1];
            let result;
            if (action === "getQuest") {
              const current = aggregate();
              result = { run, player, reason: null, slotId, allowedSlots: 3, sharedFragments: staleGetOnce ? 0 : current,
                fragmentVersion: staleGetOnce ? 0 : fragmentVersion, dueDice: 0, forecast: null, serverNow: Date.now(),
                slots: players.map(p => ({ slotId: p.slotId, tileId: p.tileId, used: p.used, normalGranted: p.normalGranted,
                  psaFragments: p.psaFragments, result: p.result })) };
              staleGetOnce = false;
            } else if (action === "actQuest") {
              if (actionDelay === 600) lateStart();
              assert.ok(Number.isInteger(slotId) && slotId >= 1 && slotId <= 3);
              actions.push(input);
              const fingerprint = JSON.stringify([slotId, input.action, input.version]);
              if (receipts.has(input.requestId)) {
                assert.equal(receipts.get(input.requestId).fingerprint, fingerprint);
                result = { ...receipts.get(input.requestId).result, replay: true, sharedFragments: aggregate(), fragmentVersion };
              } else {
                assert.equal(input.version, player.version);
                const next = { ...player, ...advanceQuest(player, input.action, config, slotId === 2 ? 1 : 2, 1) };
                const prize = applyQuestPsa(player, next, 2, true);
                next.psaFragments = prize.fragments;
                if (prize.collected) next.psaCollectedTiles = [...player.psaCollectedTiles, next.tileId];
                players[slotId - 1] = next;
                fragmentVersion++;
                result = { player: next, replay: false, sharedFragments: aggregate(), fragmentVersion };
                receipts.set(input.requestId, { fingerprint, result: structuredClone(result) });
              }
              await new Promise(resolve => setTimeout(resolve, actionDelay));
              if (actionDelay === 600) lateComplete();
              if (slotId === 3 && dropOnce) {
                dropOnce = false;
                return route.fulfill({ status: 503, headers: cors, contentType: "application/json",
                  body: JSON.stringify({ error: { status: "UNAVAILABLE", message: "模擬通信切断" } }) });
              }
            } else if (action === "listQuestProgress") {
              const row = p => ({ id: p.publicId, slotId: p.slotId, displayName: p.displayName, tileId: p.tileId,
                used: p.used, level: p.level, score: p.score, rank: 1 });
              result = input.kind === "fragments" ? {
                items: [{ ...row(players[0]), id: "account-opaque", displayName: "三つの旅", sharedFragments: aggregate() }],
                own: null, stages: [], nextCursor: null,
              } : { items: players.map(row), own: row(player), nextCursor: null,
                stages: [1, 2, 3, 4].map(stage => ({ stage, count: players.filter(p => Number(p.tileId[1]) === stage).length })) };
            } else if (action === "recordDailyLogin") result = { points: 42, totalLoginDays: 1 };
            else if (action === "getQuestMenuAccess") result = { mode: "public", allowed: true, version: 1 };
            else return route.abort();
            return route.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify({ result }) });
          });
          await page.goto(`${base}/mock-multiplay`);
          await page.waitForFunction(() => window.multiplaySeeded);
          await page.goto(`${base}/quest/play/${run.id}`);
          const total = count => page.getByRole("heading", { name: `プレゼントのかけら 合計${count}個`, exact: true });
          const tab = slot => page.getByRole("tab", { name: `${slot}/3 ${["青", "緑", "赤"][slot - 1]}の旅`, exact: true });
          async function pawn(slot) {
            const image = page.getByAltText(`あなたのコマ・${slot}枠目（${["青", "緑", "赤"][slot - 1]}）`, { exact: true });
            await image.waitFor();
            assert.ok(decodeURIComponent(await image.getAttribute("src")).includes(`/quest/pawn-slot-${slot}-${["blue", "green", "ruby"][slot - 1]}.webp`));
          }
          await total(6).waitFor();
          await page.getByRole("heading", { name: "進む道を選ぶ", exact: true }).waitFor();
          await pawn(1);
          await tab(1).focus();
          await page.keyboard.press("ArrowRight");
          await page.waitForURL("**?slot=2");
          await pawn(2);
          assert.equal(await tab(2).getAttribute("aria-selected"), "true");
          const untouched = structuredClone(players[0]);
          const click = page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
          await page.getByText("抽選中", { exact: true }).waitFor();
          assert.equal(await tab(1).isDisabled(), true);
          await click;
          await total(3).waitFor();
          await page.waitForFunction(() => !document.querySelector("[data-overlay]"));
          assert.deepEqual(players[0], untouched);
          assert.deepEqual(players.map(p => p.psaFragments), [2, 0, 1]);
          await tab(1).click();
          await page.getByRole("heading", { name: "進む道を選ぶ", exact: true }).waitFor();
          await tab(3).click();
          await pawn(3);
          await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
          await page.getByRole("alert").filter({ hasText: "模擬通信切断" }).waitFor();
          const request = actions.at(-1);
          assert.equal(request.slotId, 3);
          assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).slotId,
            `quest-request:${uid}:${run.id}:3`), 3);
          await tab(1).click();
          await page.getByRole("heading", { name: "進む道を選ぶ", exact: true }).waitFor();
          assert.equal(await page.getByRole("button", { name: "前回の結果を確認", exact: true }).count(), 0);
          await tab(3).click();
          await page.getByRole("button", { name: "前回の結果を確認", exact: true }).click();
          await total(4).waitFor();
          assert.deepEqual(actions.at(-1), request);
          assert.equal(receipts.size, 2);
          staleGetOnce = true;
          await page.getByRole("button", { name: "進捗を更新", exact: true }).click();
          await total(4).waitFor();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          actionDelay = 600;
          const started = new Promise(resolve => { lateStart = resolve; });
          const completed = new Promise(resolve => { lateComplete = resolve; });
          await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
          await page.getByText("抽選中", { exact: true }).waitFor();
          await started;
          await page.goBack();
          await page.waitForURL("**?slot=1");
          await page.getByRole("heading", { name: "進む道を選ぶ", exact: true }).waitFor();
          await completed;
          await pawn(1);
          assert.deepEqual(players[0], untouched);
          assert.equal(await page.getByText("出目 2", { exact: true }).count(), 0);
          await tab(3).click();
          const retry = page.getByRole("button", { name: "前回の結果を確認", exact: true });
          await retry.click();
          await page.waitForFunction(key => localStorage.getItem(key) === null, `quest-request:${uid}:${run.id}:3`);
          assert.equal(receipts.size, 3);
          await total(aggregate()).waitFor();
          const legacy = { runId: run.id, action: "bridge", version: players[0].version, requestId: "legacy-transport" };
          receipts.set(legacy.requestId, { fingerprint: JSON.stringify([1, legacy.action, legacy.version]),
            result: { player: structuredClone(players[0]), replay: true } });
          await page.evaluate(({ key, request }) => localStorage.setItem(key, JSON.stringify(request)),
            { key: `quest-request:${uid}:${run.id}`, request: legacy });
          await page.reload();
          await pawn(3);
          assert.equal(await page.getByRole("button", { name: "前回の結果を確認", exact: true }).count(), 0);
          await tab(1).click();
          await page.getByRole("button", { name: "前回の結果を確認", exact: true }).click();
          await page.getByRole("heading", { name: "進む道を選ぶ", exact: true }).waitFor();
          assert.equal(await page.evaluate(key => localStorage.getItem(key), `quest-request:${uid}:${run.id}`), null);
          assert.equal(await page.evaluate(key => localStorage.getItem(key), `quest-request:${uid}:${run.id}:1`), null);
          await page.goto(`${base}/quest/ranking?slot=3`);
          await page.getByLabel("ランキングの種類").selectOption("fragments");
          await page.getByRole("heading", { name: "プレゼントのかけらランキング", exact: true }).waitFor();
          await page.getByText(`共通のかけら ${aggregate()}個`, { exact: true }).waitFor();
          assert.deepEqual(errors, []);
          console.log(`${name} ${width}px: slot/color identity, keyboard switching, independent progress, partial stage4 loss, slot-local retry, late-response isolation, shared version and account ranking passed`);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); }
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
