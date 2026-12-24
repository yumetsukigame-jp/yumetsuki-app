/* eslint-disable @typescript-eslint/no-require-imports -- Loopback UI checks; all external services are mocked. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const { initialQuestState, advanceQuest, updateQuestScore, questResult, releasedQuestDice, questBoard, QUEST_BOARD } = require("../functions/lib/quest/engine");
const { forecastQuest } = require("../functions/lib/quest/simulation");
const { applyQuestPsa } = require("../functions/lib/quest/psa");
const { rules } = require("../functions/test/quest-fixtures.cjs");
const base = process.env.QUEST_TEST_URL || "http://127.0.0.1:3216";
if (new URL(base).hostname !== "127.0.0.1") throw Error("Only loopback mock UI checks are allowed");
const root = path.join(__dirname, ".."), uid = "quest-browser-test";
const apiKey = fs.readFileSync(path.join(root, "firebase.ts"), "utf8").match(/apiKey: "([^"]+)"/)[1];
const token = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({
  aud: "point-app-1f854", sub: uid, user_id: uid, iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 3600, firebase: { sign_in_provider: "password" },
})).toString("base64url")}.mock`;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const createPlayer = (overrides = {}) => {
  const player = { ...initialQuestState(), publicId: "public-browser", displayName: "ローカル補佐役", normalGranted: 14,
    rescueGranted: 0, result: null, eligibleAt: Date.now(), eligibility: ["public"], ...overrides };
  updateQuestScore(player, rules); return player;
};
async function main() {
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]]) {
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
      await context.addInitScript(({ uid, apiKey, token }) => {
        sessionStorage.setItem("home-user", JSON.stringify({ uid, nickname: "ローカル補佐役", points: 42, subscriber: false }));
        const open = indexedDB.open("firebaseLocalStorageDb", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("firebaseLocalStorage", { keyPath: "fbase_key" });
        open.onsuccess = () => {
          const tx = open.result.transaction("firebaseLocalStorage", "readwrite");
          tx.objectStore("firebaseLocalStorage").put({ fbase_key: `firebase:authUser:${apiKey}:[DEFAULT]`, value: {
            uid, email: "quest@example.invalid", emailVerified: true, isAnonymous: false, providerData: [], apiKey, appName: "[DEFAULT]",
            stsTokenManager: { refreshToken: "mock", accessToken: token, expirationTime: Date.now() + 3600000 },
            createdAt: String(Date.now()), lastLoginAt: String(Date.now()),
          } });
          tx.oncomplete = () => open.result.close();
        };
      }, { uid, apiKey, token });
      const run = { id: "current-quest", title: "画面検証の星務", description: "テスト用。本番開催ではありません。",
        thumbnail: "/quest/menu-thumbnail-v2.jpg", startsAt: Date.now() - 600000, endsAt: Date.now() + 3600000,
        publicFlags: ["public"], rules, version: 1, state: "published" };
      const archive = { ...run, id: "past-quest", title: "過去の星務", state: "archived",
        summary: { total: 3, completed: 2, groups: { top: 0, upper: 0, middle: 2, lower: 1 },
          completedGroups: { top: 0, upper: 0, middle: 1, lower: 1 }, stages: { 1: 3, 2: 3, 3: 2, 4: 0 } } };
      let player = createPlayer({ tileId: "s3-05", used: 8, starPoints: 35, pending: { kind: "branch", steps: 3 }, version: 8, lastDie: 5 });
      const requests = [], saves = new Map(), calls = [], errors = [], adminRuns = [];
      const questShippingClaims = [];
      let dropQuestShippingResponse = true;
      const bulkRequests = [], bulkSaves = new Map();
      const deleteRequests = [], deleteSaves = new Map();
      let dropBulkResponse = true;
      let dropDeleteResponse = true;
      let dropResponse = false;
      let runDeleted = false;
      let questReloadDelay = 0;
      let dueDice = 0;
      let expectedBaseTurns = 14, expectedExtraTurns = 0;
      let nextDie = 6, psaReservedCount = 0;
      let rankingOwnAbsent = false;
      let menuAccess = { mode: "admin", version: 0, allowed: true }, menuFails = false;
      const pendingDice = () => !player ? 0 : run.rules.distribution.mode === "admin"
        ? Math.min(Math.max(0, run.rules.maxTurns - player.normalGranted),
          dueDice + Math.max(0, (run.adminReleased ?? 0) - (player.bulkGranted ?? 0)))
        : Math.max(0, releasedQuestDice(run.rules, run.startsAt, run.endsAt, Date.now()) - player.normalGranted);
      const pendingExtraDice = () => !player ? 0 : Math.max(0, Math.min(
        (run.extraReleased ?? 0) - (player.extraBulkGranted ?? 0),
        (run.rules.extraTurns ?? 0) - (player.extraGranted ?? 0)));
      function ranking(input) {
        const row = { id: player.publicId, displayName: player.displayName, tileId: player.tileId, score: player.score, used: player.used, level: player.level, rank: 1 };
        return { items: input.cursor ? [row, { ...row, id: "page-two", displayName: "続きの補佐役" }]
          : rankingOwnAbsent ? [{ ...row, id: "other-player", displayName: "別の補佐役" }] : [row], own: row,
          nextCursor: input.cursor ? null : "page-one", stages: [1, 2, 3, 4].map(stage => ({ stage, count: stage === 3 ? 5 : 1 })) };
      }
      await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin === base) {
          if (/\/chunks\/app\/admin\/layout-[^/]+\.js$/.test(url.pathname)) {
            const response = await route.fetch(), text = await response.text(), cache = text.match(/([\w$]+)=new Set;/);
            assert.ok(cache && text.includes(`${cache[1]}.has(`), "Update the legacy admin cache fixture");
            return route.fulfill({ response, body: text.replace(cache[0], `${cache[1]}=new Set(["${uid}"]);`) });
          }
          return route.continue();
        }
        if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
          ...cors, "Access-Control-Allow-Headers": route.request().headers()["access-control-request-headers"] || "Authorization,Content-Type",
        } });
        if (url.hostname === "identitytoolkit.googleapis.com") return route.fulfill({ contentType: "application/json", headers: cors,
          body: JSON.stringify({ users: [{ localId: uid, email: "quest@example.invalid", emailVerified: true }] }) });
        if (url.hostname !== "us-east1-point-app-1f854.cloudfunctions.net") return route.abort();
        const action = url.pathname.split("/").at(-1), input = route.request().postDataJSON().data;
        calls.push({ action, input });
        let result;
        if (action === "getQuestMenuAccess") {
          if (menuFails) return route.fulfill({ status: 503, headers: cors, contentType: "application/json",
            body: JSON.stringify({ error: { status: "UNAVAILABLE", message: "Menu fixture unavailable" } }) });
          result = menuAccess;
        } else if (action === "adminSetQuestMenuAccess") {
          assert.equal(input.version, menuAccess.version);
          menuAccess = { mode: input.mode, version: menuAccess.version + 1, allowed: true };
          result = menuAccess;
        } else if (action === "getQuest") {
          if (input.runId && !input.archive && input.runId !== run.id) return route.fulfill({
            status: 409, headers: cors, contentType: "application/json",
            body: JSON.stringify({ error: { status: "ABORTED", message: "現在の開催回が変更されました" } }),
          });
          await new Promise(resolve => setTimeout(resolve, questReloadDelay));
          const available = pendingDice();
          result = { run: input.archive ? archive : runDeleted ? null : { ...run, psaRemaining: Math.max(0, (run.rules.psaLimit ?? 0) - psaReservedCount) }, player: runDeleted && !input.archive ? null : player, reason: null,
            dueDice: available + pendingExtraDice(), dueExtraDice: pendingExtraDice(), serverNow: Date.now(),
            forecast: player ? forecastQuest(player, run.rules, Math.min(run.rules.maxTurns + (run.rules.extraTurns ?? 0),
              player.normalGranted + (player.extraGranted ?? 0) + available + pendingExtraDice())) : null };
        }
        else if (action === "joinQuest") {
          assert.equal(input.runId, run.id);
          assert.equal(player, null);
          player = createPlayer({ normalGranted: 0 });
          result = { joined: true };
        }
        else if (action === "listQuestProgress") result = ranking(input);
        else if (action === "claimQuestPresentShipping") {
          assert.deepEqual(input, { runId: run.id, confirmed: true });
          questShippingClaims.push(input);
          player.presentReward = { ...player.presentReward, status: "claimed", requestId: "quest-shipping-fixture" };
          if (dropQuestShippingResponse) {
            dropQuestShippingResponse = false;
            return route.fulfill({ status: 503, headers: cors, contentType: "application/json",
              body: JSON.stringify({ error: { status: "UNAVAILABLE", message: "発送の応答を受け取れませんでした" } }) });
          }
          result = { requestId: "quest-shipping-fixture", replay: true };
        }
        else if (action === "listQuestArchives") result = { items: [archive], nextCursor: null };
        else if (action === "actQuest") {
          if (runDeleted) return route.fulfill({ status: 404, headers: cors, contentType: "application/json",
            body: JSON.stringify({ error: { status: "NOT_FOUND", message: "開催が削除されています（画面テスト）" } }) });
          assert.deepEqual(Object.keys(input).sort(), ["action", "requestId", "runId", "slotId", "version"]);
          assert.equal(input.slotId, 1);
          requests.push(input);
          if (saves.has(input.requestId)) result = { player: saves.get(input.requestId), replay: true };
          else {
            assert.equal(input.version, player.version);
            const normal = pendingDice();
            player.normalGranted += normal; dueDice = 0;
            if (run.rules.distribution.mode === "admin") player.bulkGranted = (player.bulkGranted ?? 0) + normal;
            const extra = pendingExtraDice();
            player.extraGranted = (player.extraGranted ?? 0) + extra;
            player.extraBulkGranted = (player.extraBulkGranted ?? 0) + extra;
            const previous = player;
            player = input.action === "sync" ? { ...player, version: player.version + 1, trace: undefined }
              : { ...player, ...advanceQuest(player, input.action, run.rules, input.action === "roll" ? nextDie : undefined, 7) };
            if (run.rules.psaLimit) {
              const prize = applyQuestPsa(previous, player, run.rules.psaLimit - psaReservedCount, run.rules.psaRanking);
              player.psaFragments = prize.fragments; player.psaReserved = prize.reserved;
              if (prize.collected) player.psaCollectedTiles = [...(previous.psaCollectedTiles ?? []), player.tileId];
              if (prize.newlyReserved) psaReservedCount++;
              else if (previous.psaReserved && !prize.reserved && psaReservedCount < run.rules.psaLimit) psaReservedCount--;
            }
            saves.set(input.requestId, player); result = { player, replay: false };
          }
          if (dropResponse) {
            dropResponse = false;
            return route.fulfill({ status: 503, headers: cors, contentType: "application/json",
              body: JSON.stringify({ error: { status: "UNAVAILABLE", message: "応答を受け取れませんでした（画面テスト）" } }) });
          }
          await new Promise(resolve => setTimeout(resolve, 150));
        } else if (action === "adminListQuest") result = { items: input.runId ? adminRuns.filter(run => run.id === input.runId) : adminRuns, nextCursor: null };
        else if (action === "adminDeleteQuest") {
          deleteRequests.push(input);
          if (deleteSaves.has(input.runId)) {
            assert.deepEqual(input, deleteSaves.get(input.runId));
            result = { deleted: true, replay: true };
          } else {
            const index = adminRuns.findIndex(run => run.id === input.runId);
            assert.ok(index >= 0);
            assert.equal(input.title, adminRuns[index].title);
            assert.equal(input.version, adminRuns[index].version);
            assert.equal(input.confirmed, true);
            adminRuns.splice(index, 1); deleteSaves.set(input.runId, input);
            result = { deleted: true, replay: false };
          }
          if (dropDeleteResponse) {
            dropDeleteResponse = false;
            return route.fulfill({ status: 503, headers: cors, contentType: "application/json",
              body: JSON.stringify({ error: { status: "UNAVAILABLE", message: "削除の応答を受け取れませんでした（画面テスト）" } }) });
          }
        }
        else if (action === "adminSaveQuest") {
          assert.equal(input.draft.rules.maxTurns, expectedBaseTurns);
          assert.equal(input.draft.rules.extraTurns, expectedExtraTurns);
          assert.equal(input.draft.rules.boardVersion, adminRuns.find(run => run.id === input.runId)?.rules.boardVersion ?? "quest-board-v3");
          assert.equal(input.draft.rules.middleMin, 52);
          assert.equal(input.draft.rules.psaLimit, 2);
          if (input.draft.rules.presentReward) assert.equal(input.draft.rules.presentReward.benefit.tier, "universe");
          if (input.draft.rules.distribution.mode !== "interval") {
            assert.ok(!("intervalHours" in input.draft.rules.distribution));
            assert.ok(!("intervalCount" in input.draft.rules.distribution));
          }
          adminRuns.splice(0, adminRuns.length, { ...input.draft, id: "draft-quest", version: 1, state: "draft", simulation: null, simulatedVersion: null });
          result = { runId: "draft-quest", version: 1 };
        } else if (action === "adminSimulateQuest") {
          adminRuns[0].simulation = ["bridge", "flower", "mixed"].flatMap(policy => [true, false].map(shortcutUse => ({
            trials: 20000, policy, shortcutUse, groups: { top: 30, upper: 1600, middle: 10000, lower: 8370 },
            stage3: 19000, stage4: 400, shortcutOffered: 82, rescued: 800,
            psaTickets: { top: 0, upper: 100, middle: 2000, lower: 1674 },
          })));
          adminRuns[0].simulatedVersion = 1; result = { reports: adminRuns[0].simulation };
        } else if (action === "adminPublishQuest") {
          assert.equal(input.confirmed, true);
          assert.deepEqual(Object.keys(input).sort(), ["confirmed", "runId", "version"]);
          assert.equal(adminRuns[0].simulation, null);
          adminRuns[0].state = "published"; adminRuns[0].version = 2; result = { runId: "draft-quest" };
        } else if (action === "adminReleaseQuestDice") {
          bulkRequests.push(input);
          if (bulkSaves.has(input.grantId)) {
            assert.deepEqual(input, bulkSaves.get(input.grantId).request);
            result = { ...bulkSaves.get(input.grantId).result, granted: false };
          } else {
            const field = input.kind === "extra" ? "extraReleased" : "adminReleased";
            assert.equal(input.expectedTotal, adminRuns[0][field] ?? 0);
            adminRuns[0][field] = (adminRuns[0][field] ?? 0) + input.count;
            result = { granted: true, releasedTotal: adminRuns[0][field], count: input.count };
            bulkSaves.set(input.grantId, { request: input, result });
          }
          await new Promise(resolve => setTimeout(resolve, 150));
          if (dropBulkResponse) {
            dropBulkResponse = false;
            return route.fulfill({ status: 503, headers: cors, contentType: "application/json",
              body: JSON.stringify({ error: { status: "UNAVAILABLE", message: "全体配布の応答を受け取れませんでした（画面テスト）" } }) });
          }
        } else if (action === "grantQuest") result = { granted: true };
        else if (action === "adminFinalizeQuest") {
          const complete = adminRuns[0].state === "settling";
          adminRuns[0].state = complete ? "archived" : "settling"; result = { complete };
        } else if (action === "getNeraiuchiHomeStatus") result = { event: null, latestEnded: null, refreshAt: null };
        else if (action === "recordDailyLogin") result = { recorded: false, points: 42, totalLoginDays: 1 };
        else if (action === "getNibuichiUserStats") result = { global: {} };
        else throw Error(`Unmocked callable: ${action}`);
        return route.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify({ result }) });
      });
      const page = await context.newPage();
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${base}/quest`);
      await page.getByRole("heading", { name: "開催回を選ぶ", exact: true }).waitFor();
      await page.getByRole("link", { name: "この開催でゲームを開く", exact: true }).waitFor();
      const runDetails = page.getByText("開催情報・参加条件", { exact: true });
      assert.equal(await runDetails.locator("..").evaluate(element => element.open), false);
      assert.equal(await page.getByText(run.description, { exact: true }).isVisible(), false);
      await runDetails.click();
      await page.getByText(run.description, { exact: true }).waitFor();
      await runDetails.click();
      const entry = await page.getByRole("link", { name: "この開催でゲームを開く", exact: true }).boundingBox();
      assert.ok(entry.y + entry.height < 844, "The play button is visible without scrolling");
      assert.equal(await page.getByRole("region", { name: "クエストの盤面", exact: true }).count(), 0);
      assert.equal(await page.locator('[aria-label="星務評価"]').count(), 0);
      await page.getByRole("link", { name: "この開催でゲームを開く", exact: true }).click();
      await page.waitForURL(`${base}/quest/play/${run.id}`);
      await page.locator('[aria-label="星務評価"]').waitFor();
      await page.goto(`${base}/quest/play/not-current-quest`);
      await page.getByRole("alert").filter({ hasText: "現在の開催回が変更されました" }).waitFor();
      assert.equal(await page.getByRole("region", { name: "クエストの盤面", exact: true }).count(), 0);
      assert.equal(await page.locator('[aria-label="星務評価"]').count(), 0);
      const initialPlayer = structuredClone(player);
      player = null;
      await page.getByRole("link", { name: "開催回を選ぶ", exact: true }).click();
      await page.getByRole("button", { name: "参加条件を確認して、この回に参加する", exact: true }).click();
      await page.waitForURL(`${base}/quest/play/${run.id}`);
      await page.locator('[aria-label="星務評価"]').waitFor();
      assert.equal(player.normalGranted, 0);
      assert.equal(player.used, 0);
      assert.equal(requests.length, 0);
      player = initialPlayer;
      await page.reload();
      await page.getByRole("heading", { name: "進む道を選ぶ" }).waitFor();
      assert.equal(await page.getByText(run.description, { exact: true }).isVisible(), false);
      const initialBoard = await page.locator('[class*="playArea"] [class*="board"]').boundingBox();
      assert.ok(initialBoard.y < 844, `${name}: map must follow the operation area (top ${initialBoard.y}px)`);
      const information = page.locator("details").filter({ has: page.locator("summary").filter({ hasText: /^開催情報・参加条件$/ }) });
      assert.equal(await information.evaluate(element => element.open), false);
      await page.getByText("現在：保証", { exact: true }).waitFor();
      const gradeCard = page.locator('[aria-label="星務評価"]');
      const openGrade = async () => {
        if (!(await gradeCard.evaluate(element => element.open))) await gradeCard.locator("summary").first().click();
      };
      assert.equal(await gradeCard.evaluate(element => element.open), false);
      const progressSummary = page.getByRole("region", { name: "現在の星務", exact: true });
      const progressMeter = page.getByRole("meter", { name: "実績の星務達成率" });
      assert.equal(await progressMeter.isVisible(), true, "The gauge must be visible with details closed");
      assert.equal(await progressMeter.getAttribute("aria-valuenow"), "57.5");
      await progressSummary.getByText("Lv.3／15", { exact: true }).waitFor();
      await progressSummary.getByText("星ポイント 35／168", { exact: true }).waitFor();
      await openGrade();
      await gradeCard.getByText("現在の星務評価", { exact: true }).waitFor();
      assert.equal(await page.getByRole("heading", { name: "あなたの星務", exact: true }).count(), 0);
      assert.equal(await progressMeter.count(), 1, "The game must not repeat the gauge inside details");
      assert.equal(await gradeCard.locator('[aria-current="step"]').textContent(), "保証");
      assert.deepEqual(await gradeCard.locator("[data-grade]").allTextContents(), ["保証", "耐え", "アド", "爆アド"]);
      assert.deepEqual(await gradeCard.locator("[data-grade]").evaluateAll(items => items.map(item => item.dataset.grade)),
        ["lower", "middle", "upper", "top"]);
      await gradeCard.getByText("6点", { exact: true }).waitFor();
      await gradeCard.getByText(/^終了見込み /).waitFor();
      await gradeCard.locator("summary").filter({ hasText: "見込みの試算条件" }).click();
      await gradeCard.getByText(/今後の管理者による追加配布は含みません/).waitFor();
      await page.locator("summary").filter({ hasText: "評価点の内訳" }).click();
      await page.getByRole("meter", { name: "実績の星務達成率" }).waitFor();
      await page.getByText("実績の評価点：46点", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).count(), 0);
      dropResponse = true;
      await page.getByRole("button", { name: "巡る花壇へ（星を集める）", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "応答を受け取れませんでした" }).waitFor();
      assert.equal(await gradeCard.getByText(/^終了見込み /).count(), 0, "Unconfirmed operations must hide stale forecasts");
      run.endsAt = Date.now() - 1;
      await page.reload();
      await page.getByRole("button", { name: "前回の結果を確認" }).click();
      await page.locator('[class*="playFeedback"]').filter({ hasText: "出目" }).waitFor();
      assert.equal(requests.length, 2);
      assert.equal(requests[0].requestId, requests[1].requestId);
      assert.equal(player.used, 8);
      assert.equal(player.tileId, "s3-loop-03");
      run.endsAt = Date.now() + 3600000;
      await page.reload();
      await page.locator('[aria-label="星務評価"]').waitFor();
      for (const width of [360, 390, 1280]) {
        await page.setViewportSize({ width, height: 950 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: horizontal overflow at ${width}`);
        for (const stage of QUEST_BOARD.stages) {
          await page.getByRole("button", { name: new RegExp(`^${stage.id} (書斎|回廊|庭|塔)`) }).click();
          assert.equal(await page.locator("button[data-kind][title]").count(), stage.tiles.length);
        }
        assert.ok(await page.locator('[aria-label="星務評価"]').isVisible());
        if (width === 1280) {
          const gradeBounds = await gradeCard.boundingBox();
          const playBounds = await page.locator('[class*="playArea"]').boundingBox();
          assert.ok(gradeBounds.y >= playBounds.y + playBounds.height,
            "Star-duty details must follow the map and operations");
        }
      }
      run.rules = { ...rules, psaLimit: 2 };
      nextDie = 2;
      player = createPlayer();
      await page.reload();
      const preview = page.locator('[class*="dicePreview"]');
      const badges = page.locator('[class*="fragmentBadge"]');
      await preview.getByText("全６面を見る", { exact: true }).waitFor();
      assert.equal(await preview.evaluate(element => element.open), false);
      await preview.locator("summary").click();
      assert.equal(await preview.locator("li").count(), 6);
      for (const [stage, count] of [[1, 6], [2, 5], [3, 2], [4, 0]]) {
        await page.getByRole("button", { name: new RegExp(`^${stage} (書斎|回廊|庭|塔)`) }).click();
        assert.equal(await badges.count(), count, `${name}: PSA fragment placement in stage ${stage}`);
      }
      await page.getByRole("button", { name: /^1 書斎/ }).click();
      await page.locator("button[data-kind]").filter({ has: badges }).first().click();
      await page.getByText(/止まるとプレゼントのかけら＋１/).waitFor();
      await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
      await page.locator('[data-overlay="reward"]').getByText("1枠目のプレゼントのかけら ＋1", { exact: true }).waitFor();
      await page.getByText("プレゼントのかけら 1／5", { exact: true }).waitFor();
      const psaPanel = page.locator('[class*="questOperation"] [class*="psaPanel"]');
      assert.equal(await psaPanel.locator('[class*="fragmentCollection"] img').count(), 5);
      assert.equal(await psaPanel.locator('[class*="fragmentCollection"] img[data-filled="true"]').count(), 1);
      const fragmentContrast = await psaPanel.evaluate(panel => {
        const luminance = color => {
          const values = color.match(/[\d.]+/g).slice(0, 3).map(value => Number(value) / 255)
            .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
          return values[0] * .2126 + values[1] * .7152 + values[2] * .0722;
        };
        const background = luminance(getComputedStyle(panel).backgroundColor);
        return [...panel.querySelectorAll("strong, small")].map(node => {
          const foreground = luminance(getComputedStyle(node).color);
          return (Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05);
        });
      });
      assert.ok(fragmentContrast.every(contrast => contrast >= 4.5), "Fragment text must remain readable inside the dark grade card");
      assert.equal(await badges.count(), 5);
      await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
      player = createPlayer({ psaFragments: 4 });
      await page.reload();
      await preview.locator("summary").click();
      await preview.locator("li").nth(1).getByText("プレゼント枠を確保", { exact: false }).waitFor();
      dropResponse = true;
      await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "応答を受け取れませんでした" }).waitFor();
      assert.equal(await preview.count(), 0);
      const reservedRequest = requests.at(-1);
      await page.reload();
      await page.getByText("プレゼント枠を確保済み", { exact: true }).waitFor();
      await page.getByRole("button", { name: "前回の結果を確認", exact: true }).click();
      await page.locator('[class*="playFeedback"]').filter({ hasText: "保存済みの結果" }).waitFor();
      assert.deepEqual(requests.at(-1), reservedRequest);
      assert.equal(psaReservedCount, 1);
      assert.equal(await page.locator("[data-overlay]").count(), 0);
      assert.equal(await badges.count(), 0);
      player = { ...player, tileId: "s3-20" };
      updateQuestScore(player, run.rules);
      await page.reload();
      await preview.locator("summary").click();
      await preview.locator("li").nth(1).getByText("プレゼント枠が失効", { exact: false }).waitFor();
      await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
      await page.getByText("第４ステージ到達により、かけら・プレゼント枠は失効しました。", { exact: true }).waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
      await page.getByRole("button", { name: /^1 書斎/ }).click();
      assert.equal(await badges.count(), 0);
      psaReservedCount = 2;
      player = createPlayer({ psaFragments: 4 });
      await page.reload();
      await page.getByText("プレゼント枠が埋まり、かけらの出現は終了しました。", { exact: true }).waitFor();
      assert.equal(await badges.count(), 0);
      assert.ok(!(await preview.locator("li").allTextContents()).some(text => text.includes("プレゼント")));
      player = createPlayer({ psaReserved: true, psaTicketIssued: true });
      player.result = questResult(player, run.rules);
      run.state = "archived";
      await page.reload();
      await page.getByRole("link", { name: /当選権利1回分を使う/ }).waitFor();
      assert.equal(await preview.count(), 0);
      run.rules = rules; run.state = "published"; nextDie = 6; psaReservedCount = 0;
      player = createPlayer({ starPoints: 170 });
      await page.reload();
      await openGrade();
      await progressSummary.getByText("Lv.15／15 MAX", { exact: true }).waitFor();
      await progressSummary.getByText("星ポイント 170／168", { exact: true }).waitFor();
      assert.equal(await gradeCard.getByText(/レベルでも１つ上がる/).count(), 0);
      const originalTimes = { startsAt: run.startsAt, endsAt: run.endsAt }, hour = 3600000;
      run.rules = { ...rules, distribution: { ...rules.distribution, mode: "interval", intervalHours: 1, intervalCount: 2 } };
      run.startsAt = Date.now() - hour + 5000; run.endsAt = Date.now() + 3 * hour;
      player = createPlayer({ used: 2, normalGranted: 2, version: 2 });
      await page.reload();
      await page.getByText(/次の通常サイコロは.*（2個・日本時間）/).waitFor();
      assert.equal(await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).count(), 0);
      const reloadCount = calls.filter(call => call.action === "getQuest").length;
      await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).waitFor();
      assert.equal(calls.filter(call => call.action === "getQuest").length, reloadCount, "Timed releases must appear without a reload");
      assert.equal(await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).isEnabled(), true);
      await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).click();
      await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).waitFor({ state: "detached" });
      await page.waitForFunction(key => !localStorage.getItem(key), `quest-request:${uid}:${run.id}:1`);
      await page.waitForFunction(() => ![...document.querySelectorAll("button")].find(button => button.textContent === "星のサイコロを振る").disabled);
      assert.equal(player.normalGranted, 4);
      assert.equal(player.used, 2);
      run.startsAt = originalTimes.startsAt; run.endsAt = Date.now() + 48 * hour;
      run.rules = { ...rules, distribution: { ...rules.distribution, mode: "daily", dailyStartHourJst: 6 } };
      const dailyReleased = releasedQuestDice(run.rules, run.startsAt, run.endsAt, Date.now());
      player = createPlayer({ used: dailyReleased, normalGranted: dailyReleased });
      await page.reload();
      await page.getByText(/次の通常サイコロは.*（1個・日本時間）/).waitFor();
      const scheduledAt = Date.now() + hour;
      run.rules = { ...rules, distribution: { ...rules.distribution, mode: "schedule",
        releaseAt: [run.startsAt, scheduledAt, scheduledAt, ...Array(11).fill(scheduledAt + hour)] } };
      player = createPlayer({ used: 1, normalGranted: 1 });
      await page.reload();
      await page.getByText(/次の通常サイコロは.*（2個・日本時間）/).waitFor();
      run.endsAt = Date.now() - 1;
      await page.reload();
      await page.getByText("結果を集計中", { exact: true }).waitFor();
      run.rules = rules; Object.assign(run, originalTimes);
      const die = page.locator('[class*="diceResult"] > span[aria-hidden="true"]');
      const board = page.locator('[class*="playArea"] [class*="board"]');
      for (const [width, height] of [[360, 640], [390, 740], [1280, 900]]) {
        await page.setViewportSize({ width, height });
        dueDice = width === 360 ? 1 : 0;
        player = createPlayer({ tileId: "s2-00", used: 2, lastDie: 2, version: 2, originalRolls: [2, 2], normalGranted: 14 - dueDice });
        await page.reload();
        await page.getByText("出目 2", { exact: true }).waitFor();
        await page.getByRole("button", { name: /^4 塔/ }).click();
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        questReloadDelay = 1000;
        await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).evaluate(button => button.click());
        await page.getByText("抽選中", { exact: true }).waitFor();
        assert.equal(await die.textContent(), "★", `${name}: previous die must disappear while rolling`);
        assert.equal(await page.getByRole("button", { name: /^2 回廊/ }).getAttribute("aria-pressed"), "true");
        await page.locator('[data-overlay="dice"]').getByText("出目 6").waitFor();
        assert.equal((await die.textContent()).trim(), "6", `${name}: confirmed die must remain visible during movement`);
        await page.locator('[data-moving="true"]').waitFor();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const movingBoard = await board.boundingBox(), movingDie = await die.boundingBox();
        assert.ok(movingBoard.y >= 0 && movingBoard.y + movingBoard.height <= height, `${name}: map must fit during movement at ${width}×${height}`);
        assert.ok(movingDie.y >= 0 && movingDie.y + movingDie.height <= height, `${name}: die must remain visible during movement at ${width}×${height}`);
        await page.locator('[class*="playFeedback"]').filter({ hasText: "出目 6" }).waitFor();
        assert.equal((await die.textContent()).trim(), "6", `${name}: confirmed die must not wait for reload`);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const bounds = await board.boundingBox();
        assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= height, `${name}: movement board outside ${width}x${height}: ${JSON.stringify(bounds)}`);
        assert.equal(await page.locator('button[aria-current="location"]').count(), 1);
        await page.waitForFunction(() => ![...document.querySelectorAll("button")].find(button => button.textContent === "星のサイコロを振る").disabled);
        questReloadDelay = 0;
      }
      player = createPlayer({ tileId: "s2-00", used: 2, lastDie: 2, version: 2, originalRolls: [2, 2] });
      await page.reload();
      await page.getByText("出目 2", { exact: true }).waitFor();
      dropResponse = true;
      await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "応答を受け取れませんでした" }).waitFor();
      assert.equal((await die.textContent()).trim(), "?", "A lost response must not show the previous die");
      await page.reload();
      await page.getByText("出目は未確認", { exact: true }).waitFor();
      assert.equal((await die.textContent()).trim(), "?");
      const savedRoll = requests.at(-1);
      await page.getByRole("button", { name: "前回の結果を確認" }).click();
      await page.locator('[class*="playFeedback"]').filter({ hasText: "出目 6" }).waitFor();
      assert.equal((await die.textContent()).trim(), "6");
      assert.equal(await page.locator('[data-overlay]').count(), 0, "An already-visible replay must not repeat movement or rewards");
      assert.deepEqual(requests.at(-1), savedRoll);
      assert.equal(player.used, 3);
      await page.waitForFunction(() => ![...document.querySelectorAll("button")].find(button => button.textContent === "星のサイコロを振る").disabled);
      player = createPlayer({ used: 5, tileId: "s1-07", starPoints: 12, originalRolls: [1, 2, 1, 2, 1], shortcut: "offered", pending: { kind: "shortcut", steps: 0 } });
      await page.reload();
      await page.getByRole("button", { name: "今回は見送る", exact: true }).click();
      await page.locator('[class*="playFeedback"]').filter({ hasText: "出目" }).waitFor();
      assert.equal(player.tileId, "s1-07");
      assert.equal(player.used, 5);
      player = createPlayer({ used: 5, tileId: "s1-07", starPoints: 12, originalRolls: [1, 2, 1, 2, 1], shortcut: "offered", pending: { kind: "shortcut", steps: 0 } });
      await page.reload();
      await page.getByRole("button", { name: "抜け道を使って庭へ進む", exact: true }).click();
      await page.locator('[class*="playFeedback"]').filter({ hasText: "出目" }).waitFor();
      assert.equal(player.tileId, "s3-00");
      const before = requests.length;
      const roll = page.getByRole("button", { name: "星のサイコロを振る", exact: true });
      await roll.evaluate(button => { button.click(); button.click(); });
      await page.locator('[class*="playFeedback"]').filter({ hasText: "出目 6" }).waitFor();
      assert.equal(requests.length, before + 1);
      assert.equal(player.used, 6);
      assert.equal(player.pending.kind, "branch");
      await page.getByRole("link", { name: "ランキングを見る", exact: true }).click();
      await page.getByLabel("比べる時点").selectOption("8");
      await page.getByRole("button", { name: "続きを見る" }).click();
      await page.locator('li[data-stage="3"] [data-grade]').first().waitFor();
      assert.equal(await page.getByText("開催情報・参加条件", { exact: true }).count(), 0);
      await page.getByText("続きの補佐役", { exact: false }).waitFor();
      assert.ok(calls.some(call => call.action === "listQuestProgress" && call.input.turn === 8 && call.input.cursor));
      assert.equal(await page.locator('li[data-own="true"]').count(), 1);
      await page.goto(`${base}/quest/play/${run.id}`);
      await page.getByRole("button", { name: "星の橋へ（塔を目指す）", exact: true }).waitFor();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.getByRole("button", { name: "星の橋へ（塔を目指す）" }).click();
      await page.locator('[class*="playFeedback"]').filter({ hasText: "出目" }).waitFor();
      if (process.env.QUEST_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.QUEST_SCREENSHOT_DIR, `quest-${name}-ui.png`), fullPage: true });
      await page.emulateMedia({ reducedMotion: "no-preference" });
      player = createPlayer({ tileId: "s1-14", used: 5, starPoints: 20, version: 5, lastDie: 5 });
      await page.reload();
      await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
      await page.locator('[data-overlay="dice"]').getByText("出目 6").waitFor();
      const arrival = page.locator('[data-overlay="stage"]').getByText("月明かりの回廊");
      await arrival.waitFor();
      assert.ok(await arrival.locator('xpath=../..').locator('img[alt=""]').count());
      await page.locator('[data-overlay="reward"]').getByText("星ポイント ＋2").waitFor();
      await page.getByText("到達 +2点").waitFor();
      await page.getByRole("button", { name: /^1 書斎/ }).click();
      assert.ok(await page.locator('[data-visited="true"]').count() >= 4);
      run.rules = { ...rules, boardVersion: "quest-board-v3", maxTurns: 3,
        rescue: { ...rules.rescue, enabled: false, adminEnabled: false, eventSources: [],
          fromTurn: 3, simulationTurn: 3, simulationRate: 0 } };
      player = createPlayer({ tileId: "s3-05", used: 1, version: 1, lastDie: 2, normalGranted: 3,
        pending: { kind: "branch", steps: 3 } });
      await page.reload();
      await page.getByRole("button", { name: "巡る花壇へ（７つの花から星門を引く）", exact: true }).click();
      await page.locator('[class*="playFeedback"]').filter({ hasText: "星ポイント ＋12" }).waitFor();
      assert.equal(player.tileId, "s3-20");
      assert.equal(player.used, 1);
      assert.equal(await page.locator("button[data-kind][title]").count(), QUEST_BOARD.stages[2].tiles.length + 1);
      await page.locator('[class*="operationCounts"]').getByText("1／3回", { exact: true }).waitFor();
      await page.locator('[data-overlay="stage"]').getByText("耐えにランクアップ！", { exact: true }).waitFor();
      assert.equal(await gradeCard.locator('[aria-current="step"]').textContent(), "耐え");
      await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
      player = createPlayer({ tileId: "s4-02", used: 2, starPoints: 60, normalGranted: 3 });
      await page.reload();
      await openGrade();
      await gradeCard.getByText("次は", { exact: false }).waitFor();
      await gradeCard.getByText("○ 星見の塔・3マス目に到達", { exact: true }).waitFor();
      await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
      await page.locator('[data-overlay="stage"]').getByText("爆アドにランクアップ！", { exact: true }).waitFor();
      assert.equal(await gradeCard.locator('[aria-current="step"]').textContent(), "爆アド");
      assert.equal(await gradeCard.getByText(/^終了見込み /).count(), 0);
      await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
      player.result = questResult(player, run.rules);
      await page.reload();
      await openGrade();
      await gradeCard.getByText("最終グループ", { exact: true }).waitFor();
      assert.equal(await gradeCard.getByText(/暫定評価/).count(), 0);
      assert.equal(await gradeCard.getByText(/次は/).count(), 0);
      run.rules = rules;
      player = createPlayer({ used: 14, rescueUsed: true });
      await page.reload();
      await openGrade();
      await gradeCard.getByText(/小径で「耐え」に昇格しました/).waitFor();
      assert.equal(await gradeCard.locator('[aria-current="step"]').textContent(), "耐え");
      assert.equal(await progressMeter.getAttribute("aria-valuenow"), "0");
      await gradeCard.getByText("最終グループは開催終了後に確定します。", { exact: true }).waitFor();
      assert.equal(await gradeCard.getByText(/^終了見込み /).count(), 0);
      player = createPlayer({ tileId: "s3-20", used: 1, normalGranted: 3 });
      await page.reload();
      await page.waitForFunction(() => ![...document.querySelectorAll("button")].find(button => button.textContent === "星のサイコロを振る").disabled);
      dropResponse = true;
      await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "応答を受け取れませんでした" }).waitFor();
      runDeleted = true;
      await page.getByRole("button", { name: "前回の結果を確認", exact: true }).click();
      await page.getByText("現在表示できる開催はありません。", { exact: false }).waitFor();
      assert.equal(await page.evaluate(key => localStorage.getItem(key), `quest-request:${uid}:${run.id}:1`), null);
      runDeleted = false;
      questReloadDelay = 0;
      const showState = async (overrides = {}, ruleOverrides = {}, reservedCount = 0) => {
        run.state = "published";
        run.adminReleased = 0; run.extraReleased = 0;
        run.startsAt = Date.now() - 600000;
        run.endsAt = Date.now() + 3600000;
        run.rules = { ...rules, boardVersion: "quest-board-v3", psaLimit: 2, ...ruleOverrides };
        player = createPlayer(overrides);
        psaReservedCount = reservedCount;
        dueDice = 0;
        await page.goto(`${base}/quest/play/${run.id}`);
        await page.locator('[class*="operationCounts"]').waitFor();
      };
      const highlights = page.getByRole("list", { name: "狙い目", exact: true });
      const allFaces = page.locator('[class*="dicePreview"]');
      const workday = page.locator('[class*="workday"]');
      const tileReward = page.locator('[class*="tileReward"]');
      const feedback = page.locator('[class*="playFeedback"]');
      const waitForPlayback = async () => {
        await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
        await page.waitForFunction(() => ![...document.querySelectorAll("button")]
          .find(button => button.textContent === "星のサイコロを振る")?.disabled);
      };
      const cutIns = [
        ["次で良い目を出す！", "dice-cutin.jpg"],
        ["１だけはダメだ……！", "dice-cutin-prayer.jpg"],
        ["星よ、力を貸して！", "dice-cutin-starlight.jpg"],
      ];
      for (const width of [360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        for (const [used, [title, image]] of cutIns.entries()) {
          await showState({ used, tileId: "s1-01" }, { workCalendar: true, psaLimit: 0 });
          nextDie = 1;
          await roll.click();
          const cutIn = page.locator('[data-overlay="dice"][data-cutin="true"]');
          await cutIn.getByText(title, { exact: true }).waitFor();
          await cutIn.getByText(["今週の星務を始めます。", "まだ火曜ですか。足取りが重いですね。", "折り返しです。星でも拾って帰りましょう。"][used], { exact: true }).waitFor();
          await cutIn.locator("img").evaluate(element => element.decode());
          assert.ok(decodeURIComponent(await cutIn.locator("img").getAttribute("src")).includes(image));
          const box = await cutIn.boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= width + 1 && box.y >= 0 && box.y + box.height <= 844);
          await waitForPlayback();
          assert.equal(player.used, used + 1);
          assert.equal(player.lastDie, 1);
        }
      }
      await showState({ psaFragments: 5 }, { psaRanking: true, upperSeats: 1, lowerSeats: 1 }, 2);
      await psaPanel.getByText("プレゼントのかけら 5個", { exact: true }).waitFor();
      await page.getByText("評価点の目安：保証", { exact: true }).waitFor();
      await page.getByText("耐えまであと52点", { exact: true }).waitFor();
      await page.getByText("最低人数の不足分は開催終了時に補います。", { exact: true }).waitFor();
      await highlights.getByText(/プレゼントのかけら/).first().waitFor();
      nextDie = 2;
      await roll.click();
      await waitForPlayback();
      assert.equal(player.psaFragments, 6);
      assert.equal(player.psaReserved, false);
      await psaPanel.getByText("プレゼントのかけら 6個", { exact: true }).waitFor();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await showState({}, { psaRanking: true });
      nextDie = 1;
      await roll.click();
      await waitForPlayback();
      assert.equal(player.used, 1);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      for (const width of [360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await showState({ used: 1, tileId: "s1-01" }, { workCalendar: true, psaLimit: 0 });
        await workday.getByText("第１週・火曜", { exact: true }).waitFor();
        await workday.getByText("出目の半分だけ進む（切り上げ）", { exact: true }).waitFor();
        const button = await roll.boundingBox();
        assert.ok(button.y + button.height < 844, `${name}: calendar and roll fit ${width}px`);
        await allFaces.locator("summary").click();
        await allFaces.locator("li").nth(4).getByText("3歩 ·", { exact: false }).waitFor();
        nextDie = 5;
        await roll.click();
        await page.locator('[data-overlay="dice"]').getByText("出目 5 → 3歩", { exact: true }).waitFor();
        await feedback.getByText("今日の勤務結果", { exact: true }).waitFor();
        await feedback.getByText(/出目 5.*星ポイント ＋3/).waitFor();
        assert.equal(player.tileId, "s1-04");
        assert.equal(player.lastDie, 5);
        assert.equal(player.originalRolls.at(-1), 5);
        await waitForPlayback();

        await showState({ used: 3, tileId: "s1-06" }, { workCalendar: true, psaLimit: 0 });
        await workday.getByText("第１週・木曜", { exact: true }).waitFor();
        await allFaces.locator("summary").click();
        await allFaces.locator("li").first().getByText(/木曜の週報手当 ＋1/).waitFor();
        nextDie = 1;
        await roll.click();
        await tileReward.getByText("✦ ＋7", { exact: true }).waitFor();
        await feedback.getByText(/金の星 ＋5.*木曜の週報手当 ＋1/).waitFor();
        assert.equal(player.starPoints, 7);
        await waitForPlayback();

        await showState({ used: 5, tileId: "s1-01" }, { workCalendar: true, psaLimit: 0 });
        await workday.getByText("第１週・土曜", { exact: true }).waitFor();
        await allFaces.locator("summary").click();
        const saturdayPreview = await allFaces.locator("li").nth(1).innerText();
        assert.equal(saturdayPreview.match(/休日出勤手当/g).length, 1);
        assert.match(saturdayPreview, /休日出勤手当 ＋2/);
        nextDie = 2;
        await roll.click();
        await tileReward.getByText("✦ ＋2", { exact: true }).waitFor();
        await feedback.getByText(/星ポイント ＋4.*休日出勤手当 ＋2/).waitFor();
        assert.equal(player.starPoints, 4);
        await waitForPlayback();
        for (const used of [4, 6]) {
          await showState({ used, tileId: "s1-01" }, { workCalendar: true, psaLimit: 0 });
          assert.equal(await workday.getAttribute("data-festive"), "true");
          nextDie = 1;
          await roll.click();
          await page.locator('[data-overlay="dice"][data-festive="true"]').waitFor();
          await feedback.getByText(/星ポイント ＋1/).waitFor();
          assert.equal(player.starPoints, 1, "Festive weekdays must not add rewards");
          await waitForPlayback();
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      await showState({ used: 10, tileId: "s1-06" }, { workCalendar: true, psaLimit: 0 });
      nextDie = 1;
      await roll.click();
      await feedback.getByText(/木曜の週報手当 ＋1/).waitFor();
      assert.equal(player.starPoints, 7);
      assert.equal(await tileReward.count(), 0);
      await waitForPlayback();
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await showState({ used: 1 }, { workCalendar: false, psaLimit: 0 });
      assert.equal(await workday.count(), 0);
      for (const width of [360, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await showState({ starPoints: 11 });
        await roll.waitFor();
        await page.getByText("現在：保証", { exact: true }).waitFor();
        await page.getByText("耐えまであと52点", { exact: true }).waitFor();
        assert.equal(await gradeCard.evaluate(element => element.open), false);
        const gaugeBox = await progressMeter.boundingBox();
        assert.ok(gaugeBox.y >= 0 && gaugeBox.y + gaugeBox.height < 844, `${name}: gauge is visible on first screen at ${width}px`);
        assert.ok(gaugeBox.y < (await page.locator("[data-quest-map]").boundingBox()).y, "Gauge must precede the board");
        assert.equal(await progressMeter.getAttribute("aria-valuenow"), "0");
        assert.equal(await allFaces.evaluate(element => element.open), false);
        const entries = highlights.locator("li");
        assert.ok(await entries.count() > 0 && await entries.count() <= 3);
        assert.ok((await roll.boundingBox()).y + (await roll.boundingBox()).height < 844);
        const lastHint = await entries.last().boundingBox();
        assert.ok(lastHint.y + lastHint.height < 844, `${name}: targets and hints fit ${width}×844`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        assert.doesNotMatch(await page.locator("body").innerText(), /current-quest|s[1-4]-\d|s3-loop-|試算件数|20,000/);
        await allFaces.locator("summary").click();
        assert.equal(await allFaces.locator("li").count(), 6);
        await allFaces.getByText(/プレゼント枠は先着/).waitFor();
        const firstFace = await allFaces.locator("li").nth(0).boundingBox();
        const secondFace = await allFaces.locator("li").nth(1).boundingBox();
        assert.ok(secondFace.x > firstFace.x && Math.abs(secondFace.y - firstFace.y) < 2);
        assert.ok(await allFaces.locator("li").nth(1).innerText().then(text => text.includes("プレゼントのかけら ＋1")));
        nextDie = 2;
        await roll.click();
        await page.locator('[class*="playFeedback"]').getByText(/出目 2.*プレゼントのかけら/).waitFor();
        assert.equal(player.psaFragments, 1);
        assert.equal(player.level, 2);
        assert.equal(await psaPanel.locator('img[data-filled="true"]').count(), 1);
        await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
      }
      await showState({}, { psaLimit: 0 });
      await allFaces.waitFor();
      assert.equal(await highlights.count(), 0);
      await showState({ normalGranted: 0 });
      await page.getByText("次の通常配布をお待ちください。", { exact: true }).waitFor();
      assert.equal(await roll.count(), 0);
      dueDice = 2;
      await page.reload();
      const receive = page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true });
      await receive.waitFor();
      assert.ok((await receive.boundingBox()).y < (await page.locator("[data-quest-map]").boundingBox()).y);
      await showState({ psaFragments: 4 });
      await highlights.getByText(/プレゼント枠を確保/).first().waitFor();
      nextDie = 2;
      await roll.click();
      await psaPanel.getByText(/プレゼント枠を確保済み/).waitFor();
      assert.equal(player.psaReserved, true);
      await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
      await showState({ psaFragments: 4 }, {}, 2);
      await psaPanel.getByText("プレゼント枠が埋まり、かけらの出現は終了しました。", { exact: true }).waitFor();
      assert.equal(await highlights.getByText(/プレゼントのかけら|プレゼント枠を確保/).count(), 0);
      await showState({ tileId: "s3-20", used: 12, starPoints: 60, reachedStages: [1, 2, 3], psaReserved: true }, {}, 1);
      await highlights.getByText(/次の舞台.*プレゼント枠失効/).first().waitFor();
      nextDie = 1;
      await roll.click();
      await psaPanel.getByText("第４ステージ到達により、かけら・プレゼント枠は失効しました。", { exact: true }).waitFor();
      assert.equal(player.psaReserved, false);
      assert.equal(player.psaFragments, 0);
      await page.waitForFunction(() => !document.querySelector('[data-overlay]'));
      await showState({ used: 14, tileId: "s3-15", starPoints: 60, reachedStages: [1, 2, 3] });
      await page.getByText("14回の旅を完了 · 現在は耐え", { exact: true }).waitFor();
      assert.equal(await roll.count(), 0);
      assert.equal(await allFaces.count(), 0);
      assert.doesNotMatch(await page.locator("body").innerText(), /次のサイコロは|ゴールまで最短あと/);
      for (const [baseTurns, kind] of [[8, "bulk"], [14, "bulk"], [14, "individual"]]) {
        run.extraReleased = 0;
        await showState({ used: baseTurns, normalGranted: baseTurns, tileId: "s1-01" },
          { maxTurns: baseTurns, extraTurns: 2, workCalendar: false, psaLimit: 0 });
        await page.getByText("追加サイコロの配布をお待ちください。", { exact: true }).waitFor();
        assert.equal(await roll.count(), 0);
        if (kind === "bulk") run.extraReleased = 2;
        else { player.extraGranted = 2; player.version++; }
        const checkDistribution = page.getByRole("button", { name: "配布を確認", exact: true });
        assert.equal(await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).count(), 0);
        const beforeCheck = calls.filter(call => call.action === "getQuest").length;
        questReloadDelay = 600;
        await checkDistribution.evaluate(button => { button.click(); button.click(); });
        await page.waitForFunction(() => [...document.querySelectorAll("button")]
          .find(button => button.textContent === "配布を確認")?.disabled);
        if (kind === "bulk") await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).waitFor();
        else await roll.waitFor();
        assert.equal(calls.filter(call => call.action === "getQuest").length, beforeCheck + 1);
        questReloadDelay = 0;
        if (baseTurns === 14 && kind === "bulk") {
          await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).click();
          await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).waitFor({ state: "detached" });
        }
        nextDie = 1;
        for (const extraTurn of [1, 2]) {
          await roll.click();
          await page.locator('[data-overlay="dice"][data-cutin="true"]').getByText(`追加${extraTurn}回目・残業星務`, { exact: true }).waitFor();
          await waitForPlayback();
          await page.locator('[class*="operationCounts"]').getByText(`${baseTurns + extraTurn}／${baseTurns}回`, { exact: true }).waitFor();
        }
        assert.equal(player.normalGranted, baseTurns);
        assert.equal(player.extraGranted, 2);
        assert.equal(player.used, baseTurns + 2);
        assert.equal(player.starPoints, 2);
        assert.equal(await roll.count(), 0);
        await page.getByRole("link", { name: "ランキングを見る", exact: true }).click();
        await Promise.all([
          page.waitForResponse(response => response.url().endsWith("/listQuestProgress") &&
            response.request().postDataJSON().data.turn === baseTurns + 2),
          page.getByLabel("比べる時点").selectOption(String(baseTurns + 2)),
        ]);
        assert.ok(calls.some(call => call.action === "listQuestProgress" && call.input.turn === baseTurns + 2));
      }
      run.extraReleased = 0;
      for (const mode of ["daily", "interval", "schedule"]) {
        const now = Date.now(), hour = 3600000, day = 24 * hour;
        await showState({ used: 14, normalGranted: 12, extraGranted: 2, tileId: "s1-01" },
          { extraTurns: 2, workCalendar: false, psaLimit: 0, distribution: { ...rules.distribution, mode,
            dailyStartHourJst: 6, intervalHours: 1, intervalCount: 1,
            releaseAt: mode === "schedule" ? [...Array(12).fill(now - 60000), now + hour, now + 2 * hour] : [] } });
        run.startsAt = now - (mode === "daily" ? 11 * day : mode === "interval" ? 11 * hour : 600000);
        run.endsAt = now + (mode === "daily" ? 3 * day : 3 * hour);
        await page.reload();
        await page.getByText(/次の通常サイコロは.*日本時間/).waitFor();
        await page.locator('[class*="operationCounts"]').getByText("14／14回", { exact: true }).waitFor();
        assert.equal(await page.getByText(/基本分を完了/).count(), 0);
        assert.equal(await roll.count(), 0);
        assert.equal(await page.getByRole("button", { name: "配布を確認", exact: true }).count(), 0);
      }
      for (const kind of ["bulk", "individual"]) {
        await showState({ used: 14, normalGranted: 12, extraGranted: 2, tileId: "s1-01",
          bulkGranted: kind === "bulk" ? 8 : 0 }, { extraTurns: 2, workCalendar: false, psaLimit: 0 });
        run.adminReleased = kind === "bulk" ? 8 : 0;
        await page.getByText("次の通常配布をお待ちください。", { exact: true }).waitFor();
        assert.equal(await page.getByText(/基本分を完了/).count(), 0);
        if (kind === "bulk") run.adminReleased = 10;
        else { player.normalGranted += 2; player.version++; }
        await page.getByRole("button", { name: "配布を確認", exact: true }).click();
        if (kind === "bulk") {
          await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).click();
          await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).waitFor({ state: "detached" });
        }
        await roll.waitFor();
        nextDie = 1;
        for (const used of [15, 16]) {
          await roll.click(); await waitForPlayback();
          await page.locator('[class*="operationCounts"]').getByText(`${used}／14回`, { exact: true }).waitFor();
        }
        assert.equal(player.normalGranted, 14); assert.equal(player.extraGranted, 2);
        assert.equal(await page.getByRole("button", { name: "配布を確認", exact: true }).count(), 0);
      }
      await showState({ used: 13, normalGranted: 12, extraGranted: 2, tileId: "s1-01" },
        { extraTurns: 2, workCalendar: false, psaLimit: 0,
          distribution: { ...rules.distribution, mode: "interval", intervalHours: 1, intervalCount: 1 } });
      run.startsAt = Date.now() - 11 * 3600000; run.endsAt = Date.now() + 1800000;
      await page.reload();
      await roll.waitFor(); nextDie = 1; await roll.click(); await waitForPlayback();
      assert.equal(player.used, 14);
      assert.equal(await page.getByText(/次の通常サイコロは/).count(), 0);
      assert.equal(await page.getByRole("button", { name: "配布を確認", exact: true }).count(), 0);
      await showState({ used: 14, normalGranted: 14, extraGranted: 2, tileId: "s1-01" },
        { extraTurns: 2, workCalendar: false, psaLimit: 0 });
      run.extraReleased = 2;
      await page.getByRole("button", { name: "進捗を更新", exact: true }).click();
      await roll.waitFor();
      assert.equal(player.extraGranted, 2);
      assert.equal(await page.getByRole("button", { name: "サイコロ2個を受け取る", exact: true }).count(), 0);
      for (const used of [15, 16]) { nextDie = 1; await roll.click(); await waitForPlayback(); assert.equal(player.used, used); }
      assert.equal(player.extraGranted, 2);
      await showState({ used: 14, normalGranted: 14, tileId: "s1-01" }, { extraTurns: 2 });
      run.endsAt = Date.now() - 1;
      await page.reload();
      await page.getByText("結果を集計中", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "配布を確認", exact: true }).count(), 0);
      await showState({ used: 3, normalGranted: 3, tileId: "s3-05", pending: { kind: "branch", steps: 0 }, lastDie: 2 }, { maxTurns: 3 });
      await page.getByRole("heading", { name: "進む道を選ぶ", exact: true }).waitFor();
      assert.equal(await page.getByText(/3回の旅を完了/).count(), 0);
      await page.getByRole("button", { name: "星の橋へ（塔を目指す）", exact: true }).click();
      await page.getByText("3回の旅を完了 · 現在は保証", { exact: true }).waitFor();
      assert.equal(player.used, 3);
      assert.equal(player.pending, null);
      assert.equal(await roll.count(), 0);
      await page.getByRole("link", { name: "ランキングを見る", exact: true }).click();
      await page.getByLabel("比べる時点").waitFor();
      assert.equal(await page.getByLabel("比べる時点").locator("option").count(), 4);
      await showState({ used: 5, normalGranted: 5, tileId: "s1-07", pending: { kind: "shortcut", steps: 0 },
        originalRolls: [1, 2, 1, 2, 1], shortcut: "offered", starPoints: 7, lastDie: 1 }, { maxTurns: 5 });
      await page.getByRole("button", { name: "抜け道を使って庭へ進む", exact: true }).waitFor();
      assert.equal(await page.getByText(/5回の旅を完了/).count(), 0);
      await page.getByRole("button", { name: "今回は見送る", exact: true }).click();
      await page.getByText("5回の旅を完了 · 現在は保証", { exact: true }).waitFor();
      assert.equal(player.used, 5);
      assert.equal(player.pending, null);
      await showState({ used: 10, tileId: questBoard("quest-board-v3").stages[3].tiles.find(tile => tile.kind === "finish").id,
        starPoints: 24, reachedStages: [1, 2, 3, 4] }, { extraTurns: 2 });
      await page.getByText("星見の塔に到着 · 現在はアド", { exact: true }).waitFor();
      assert.equal(await roll.count(), 0);
      assert.equal(await allFaces.count(), 0);
      assert.equal(await page.getByRole("button", { name: "配布を確認", exact: true }).count(), 0);
      assert.doesNotMatch(await page.locator("body").innerText(), /ゴールまで最短あと/);
      await showState({ used: 14, tileId: "s3-15", starPoints: 60, reachedStages: [1, 2, 3], psaFragments: 5, psaReserved: true }, {}, 1);
      run.state = "settling";
      await page.reload();
      await page.getByText("結果を集計中", { exact: true }).waitFor();
      await psaPanel.getByText("プレゼント枠を確保済み · 結果確定後に付与", { exact: true }).waitFor();
      assert.equal(await roll.count(), 0);
      player.result = questResult(player, run.rules);
      player.psaTicketIssued = true;
      run.state = "archived";
      await page.reload();
      await page.getByText("最終グループ：耐え", { exact: true }).waitFor();
      const ticketLink = psaPanel.getByRole("link", { name: "何かのPSAガチャの当選権利1回分を使う", exact: true });
      await ticketLink.waitFor();
      assert.equal(await ticketLink.getAttribute("href"), "/nanika-gacha");
      assert.equal(await roll.count(), 0);
      await showState({ tileId: "s3-loop-02", reachedStages: [1, 2, 3] });
      rankingOwnAbsent = true;
      await page.getByRole("link", { name: "ランキングを見る", exact: true }).click();
      await page.getByRole("button", { name: "続きを見る", exact: true }).waitFor();
      assert.equal(await page.locator('li[data-own="true"]').count(), 1);
      await page.getByText(/巡る花壇 3番/).first().waitFor();
      assert.doesNotMatch(await page.locator("body").innerText(), /s3-loop-/);
      await page.getByRole("button", { name: "続きを見る", exact: true }).click();
      await page.getByText("続きの補佐役", { exact: false }).waitFor();
      assert.equal(await page.locator('li[data-own="true"]').count(), 1);
      rankingOwnAbsent = false;
      run.rules = rules;
      player = createPlayer({ used: 14, tileId: "s3-15", starPoints: 60, rescueUsed: true });
      player.result = questResult(player, rules);
      assert.equal(player.result.group, "middle");
      const savedArchiveResult = structuredClone(player.result);
      const archiveCalls = calls.filter(call => call.action === "getQuest" && call.input.archive).length;
      await page.goto(`${base}/quest/archive`);
      await page.getByText("過去の開催を選ぶと、星務報告書とランキングを見られます。", { exact: true }).waitFor();
      await page.getByRole("button", { name: "この回の星務報告書を見る" }).waitFor();
      assert.equal(calls.filter(call => call.action === "getQuest" && call.input.archive).length, archiveCalls);
      await page.getByRole("button", { name: "この回の星務報告書を見る" }).click();
      await page.getByRole("heading", { name: "開催全体の星務報告" }).waitFor();
      await gradeCard.getByText("耐え", { exact: true }).first().waitFor();
      await gradeCard.getByText("評価点の内訳", { exact: true }).click();
      await gradeCard.getByText("月明かりの小径を利用しました。", { exact: true }).waitFor();
      const reportRows = page.getByRole("table").locator("tbody tr");
      assert.deepEqual(await reportRows.locator("th").allTextContents(), ["保証", "耐え", "アド", "爆アド"]);
      assert.deepEqual(await reportRows.allTextContents(), ["保証1枠1枠", "耐え2枠1枠", "アド0枠0枠", "爆アド0枠0枠"]);
      assert.deepEqual(player.result, savedArchiveResult, "Display labels must not alter stored result keys or scores");
      assert.ok(calls.filter(call => call.action === "getQuest" && call.input.archive).every(call => call.input.runId === archive.id));
      assert.equal(await page.getByRole("button", { name: "星のサイコロを振る", exact: true }).count(), 0);
      await page.goto(`${base}/quest/guide`);
      await page.getByRole("heading", { name: "ゆめつきクエストの遊び方" }).waitFor();
      await page.getByText(/「保証」「耐え」「アド」「爆アド」の４段階で評価します/).waitFor();
      await page.getByText(/最終評価が「保証」だった場合に「耐え」へ上がります/).waitFor();
      assert.doesNotMatch(await page.locator("body").innerText(), /最上位・上位・中間・下位/);
      assert.equal(await page.locator('img').evaluateAll(images => images.filter(image => decodeURIComponent(image.src).includes("/quest/")).length), 8);
      await showState({ psaFragments: 3, presentReward: { status: "issued", benefit: { kind: "shipping", name: "星のプレゼント" } } },
        { psaLimit: 1, psaRanking: true, presentReward: { winnerCount: 1, selection: "fragment_rank", benefit: { kind: "shipping", name: "星のプレゼント" } } });
      player.result = questResult(player, run.rules); run.state = "archived";
      await page.reload();
      await page.getByText("星のプレゼントの発送申請権を獲得", { exact: true }).waitFor();
      const shippingButton = page.getByRole("button", { name: "発送を申し込む", exact: true });
      page.once("dialog", dialog => dialog.dismiss());
      await shippingButton.click();
      assert.equal(questShippingClaims.length, 0);
      page.once("dialog", dialog => dialog.accept());
      await shippingButton.click();
      await page.getByRole("alert").filter({ hasText: "発送の応答を受け取れませんでした" }).waitFor();
      page.once("dialog", dialog => dialog.accept());
      await shippingButton.click();
      await page.getByText("発送申請を受け付けました。", { exact: true }).first().waitFor();
      assert.equal(questShippingClaims.length, 2);
      assert.deepEqual(questShippingClaims[0], questShippingClaims[1]);
      assert.equal(await shippingButton.count(), 0);
      await page.getByRole("link", { name: "受取画面へ", exact: true }).waitFor();
      adminRuns.push({ ...archive, xAccountList: [] });
      await page.goto(`${base}/admin/quest`);
      await page.getByRole("heading", { name: "新規開催の設定" }).waitFor();
      const past = page.locator("details").filter({ has: page.locator("summary").filter({ hasText: /^過去の開催（1件）$/ }) });
      assert.equal(await past.evaluate(element => element.open), false);
      assert.equal(await past.getByText(/過去の星務 ／/).isVisible(), false);
      await past.locator("summary").click();
      await past.getByRole("button", { name: "この開催を選択", exact: true }).click();
      await page.getByRole("button", { name: "新しい開催を作る", exact: true }).click();
      const settingsDetails = page.locator("#quest-settings details");
      assert.equal(await settingsDetails.filter({ has: page.locator("summary").filter({ hasText: /^星ポイント・評価境界（詳細）$/ }) }).evaluate(element => element.open), false);
      await settingsDetails.evaluateAll(details => details.forEach(detail => { detail.open = true; }));
      const rewardKind = page.getByLabel("プレゼントの報酬方式");
      assert.equal(await rewardKind.inputValue(), "");
      assert.equal(await page.getByLabel("アド以上の最低人数", { exact: true }).inputValue(), "0");
      assert.equal(await page.getByLabel("保証以下の最低人数", { exact: true }).inputValue(), "0");
      await page.getByText(/設定人数は上限ではありません/).waitFor();
      assert.equal(await page.getByLabel(/プレゼントの当選人数/).inputValue(), "0");
      await page.locator("summary").filter({ hasText: /^トップメニューの公開範囲$/ }).click();
      const menuSelect = page.getByRole("combobox", { name: "メニューのリンクを利用できる対象" });
      await menuSelect.selectOption("subscriber");
      await page.getByRole("button", { name: "メニューの表示設定を保存", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "トップメニューの表示設定を保存しました。" }).waitFor();
      assert.equal(menuAccess.mode, "subscriber");
      await menuSelect.selectOption("admin");
      await page.getByRole("button", { name: "メニューの表示設定を保存", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "トップメニューの表示設定を保存しました。" }).waitFor();
      const fields = ["１歩あたりの星ポイント", "１レベル上がる星ポイント", "レベル上昇ごとの評価加点", "達成率100%に相当する評価点",
        "達成率の小数桁（０〜２）", "中間の下限評価点", "上位の下限評価点", "最上位の塔進捗点（59〜66）", "最上位の必要レベル"];
      for (let index = 0; index < fields.length; index++) assert.equal(
        await page.getByLabel(fields[index], { exact: true }).inputValue(), String([1, 12, 2, 80, 1, 52, 68, 66, 6][index]));
      assert.equal(await page.getByLabel("最上位の必要レベル", { exact: true }).getAttribute("max"), "15");
      assert.equal(await page.getByLabel("配布方式").inputValue(), "");
      const calendarToggle = page.getByLabel("星務カレンダーを使う", { exact: false });
      assert.equal(await calendarToggle.isChecked(), true);
      assert.equal(await page.getByLabel("この開催での救済").inputValue(), "");
      await page.getByLabel("配布方式").selectOption("interval");
      assert.equal(await page.getByLabel("追加間隔（時間）", { exact: true }).inputValue(), "24");
      assert.equal(await page.getByLabel("１回の追加個数", { exact: true }).inputValue(), "1");
      await page.getByLabel("サイコロの使用上限", { exact: true }).fill("99");
      assert.equal(await calendarToggle.count(), 0);
      await page.getByLabel("配布方式").selectOption("schedule");
      assert.equal(await page.getByLabel("配布日時（日本時間）", { exact: true }).count(), 0);
      await page.getByRole("button", { name: "配布日時を追加", exact: true }).click();
      await page.getByLabel("配布個数", { exact: true }).fill("3");
      assert.equal(await page.getByLabel("配布日時（日本時間）", { exact: true }).count(), 1);
      await page.getByRole("button", { name: "この日時を削除", exact: true }).click();
      assert.equal(await page.getByLabel("配布日時（日本時間）", { exact: true }).count(), 0);
      await page.getByLabel("サイコロの使用上限", { exact: true }).fill("14");
      assert.equal(await calendarToggle.isChecked(), true);
      await page.getByLabel("配布方式").selectOption("");
      assert.equal(await page.getByRole("button", { name: "確定した設定で開催を公開する" }).count(), 0);
      await page.getByLabel("開催名", { exact: true }).fill("ローカル検証のみ");
      await page.getByLabel(/プレゼントの当選人数/).fill("2");
      await rewardKind.selectOption("nanika_right");
      await page.getByLabel("対象ガチャ").selectOption("universe");
      await page.getByLabel("開始日時（日本時間）").fill(new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16));
      await page.getByLabel("終了日時（日本時間）").fill(new Date(Date.now() + 33 * 3600000).toISOString().slice(0, 16));
      await page.getByLabel("配布方式").selectOption("admin");
      await page.getByLabel("上位の下限評価点", { exact: true }).fill("64");
      await page.getByLabel("１レベル上がる星ポイント", { exact: true }).fill("15");
      await page.getByLabel("この開催での救済").selectOption("yes");
      await page.getByLabel("管理者による救済付与を許可", { exact: true }).check();
      await page.getByLabel("小径を使える使用回数（開催の使用上限まで）", { exact: true }).fill("14");
      await page.getByLabel("対象評価点の上限（この値未満、中間下限以下）", { exact: true }).fill("52");
      await page.getByLabel("１人の救済付与上限（開催の使用上限まで）", { exact: true }).fill("1");
      assert.equal(await page.getByLabel("試算時の救済保有率（０〜100%）", { exact: true }).getAttribute("required"), null);
      const extraLimit = page.getByLabel("追加サイコロの上限（０で無効）", { exact: true });
      await extraLimit.fill("-1");
      const diceSettings = extraLimit.locator("xpath=ancestor::details[1]");
      await diceSettings.evaluate(details => { details.open = false; });
      await page.getByRole("button", { name: "下書きを保存", exact: true }).click();
      assert.equal(await diceSettings.evaluate(details => details.open), true, "Invalid folded settings must open before native focus");
      assert.equal(calls.filter(call => call.action === "adminSaveQuest").length, 0);
      await extraLimit.fill("0");
      await page.getByRole("button", { name: "下書きを保存", exact: true }).click();
      assert.equal(adminRuns[0].rules.workCalendar, true);
      assert.equal(adminRuns[0].rules.rescue.simulationRate, 0);
      assert.equal(adminRuns[0].rules.rescue.simulationTurn, 14);
      const publish = page.getByRole("button", { name: "確定した設定で開催を公開する", exact: true });
      await publish.waitFor();
      await page.getByRole("button", { name: "新しい開催を作る", exact: true }).click();
      assert.equal(await page.getByLabel("開催名", { exact: true }).inputValue(), "");
      assert.equal(await page.getByLabel(/プレゼントの当選人数/).inputValue(), "0");
      assert.equal(await page.getByLabel("１レベル上がる星ポイント", { exact: true }).inputValue(), "12");
      assert.equal(await page.getByLabel("上位の下限評価点", { exact: true }).inputValue(), "68");
      assert.equal(await publish.count(), 0);
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      await publish.waitFor();
      assert.equal(await rewardKind.inputValue(), "nanika_right", "Saved reward kind must be retained");
      assert.equal(await page.getByLabel("対象ガチャ").inputValue(), "universe");
      assert.equal(await calendarToggle.isChecked(), true);
      assert.equal(await page.getByLabel(/プレゼントの当選人数/).inputValue(), "2");
      assert.equal(await page.getByLabel("１レベル上がる星ポイント", { exact: true }).inputValue(), "15");
      assert.equal(await page.getByLabel("上位の下限評価点", { exact: true }).inputValue(), "64");
      assert.equal(await publish.isEnabled(), false);
      assert.equal(await page.getByText("最新版の設定で分布試算を行ってください。", { exact: true }).count(), 0);
      assert.equal(await page.getByLabel(/検討記録/).count(), 0);
      await page.getByText("下の設定確認にチェックしてください。", { exact: true }).waitFor();
      await page.getByLabel("参加対象・配布・報酬人数と方式・救済・評価境界を確認しました", { exact: true }).check();
      assert.equal(await publish.isEnabled(), true);
      assert.equal(calls.filter(call => call.action === "adminSimulateQuest").length, 0);
      assert.equal(await page.getByText("公開ボタンが無効になっている理由", { exact: true }).count(), 0);
      await publish.click();
      await page.getByRole("heading", { name: "サイコロの全体配布" }).waitFor();
      let acceptDialog = true;
      page.on("dialog", dialog => acceptDialog ? dialog.accept() : dialog.dismiss());
      await page.getByLabel("今回全体へ配る個数", { exact: true }).fill("2");
      await page.getByRole("button", { name: "全体へサイコロを配布する", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "全体配布の応答を受け取れませんでした" }).waitFor();
      assert.equal(bulkRequests.length, 1);
      await page.reload();
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      const resendBulk = page.getByRole("button", { name: "同じ配布IDで再送して確認", exact: true });
      await resendBulk.waitFor();
      assert.equal(await page.getByLabel("今回全体へ配る個数", { exact: true }).inputValue(), "2");
      assert.equal(await page.getByLabel("今回全体へ配る個数", { exact: true }).getAttribute("readonly"), "");
      await resendBulk.dblclick();
      await page.getByRole("status").filter({ hasText: "この配布IDは反映済みです。" }).waitFor();
      assert.equal(bulkRequests.length, 2);
      assert.deepEqual(bulkRequests[0], bulkRequests[1]);
      assert.equal(bulkSaves.size, 1);
      await page.getByText("全体への配布済み累計：2／14個（通常）", { exact: true }).waitFor();
      await page.locator("summary").filter({ hasText: /^個別付与$/ }).click();
      await page.getByLabel("利用者UID", { exact: true }).fill(uid);
      await page.getByLabel("付与数", { exact: true }).fill("1");
      await page.getByLabel("付与理由", { exact: true }).fill("画面検証のみ");
      await page.getByRole("button", { name: "新しい付与IDを発行" }).click();
      const grantId = await page.getByLabel("付与ID", { exact: true }).inputValue();
      await page.getByRole("button", { name: "この付与IDで付与・再送する" }).click();
      await page.getByRole("status").filter({ hasText: "付与を保存しました。" }).waitFor();
      assert.equal(await page.getByLabel("付与ID", { exact: true }).inputValue(), grantId);
      await page.getByRole("button", { name: "進行を停止して結果を集計", exact: true }).click();
      await page.getByRole("button", { name: "集計を続きから再開" }).click();
      await page.getByRole("status").filter({ hasText: "全員の結果を確定し" }).waitFor();
      for (const width of [360, 390, 1280]) {
        await page.setViewportSize({ width, height: 950 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: admin overflow at ${width}`);
      }
      assert.equal(await page.getByRole("button", { name: "全体へサイコロを配布する", exact: true }).count(), 0);
      await page.locator("summary").filter({ hasText: /^開催を完全削除$/ }).click();
      const deleteButton = page.getByRole("button", { name: "この開催を完全削除する", exact: true });
      await page.getByLabel("削除する開催名を入力").fill("別の開催");
      assert.equal(await deleteButton.isEnabled(), false);
      await page.getByLabel("削除する開催名を入力").fill(adminRuns[0].title);
      acceptDialog = false;
      await deleteButton.click();
      assert.equal(deleteRequests.length, 0);
      acceptDialog = true;
      await deleteButton.click();
      await page.getByRole("alert").filter({ hasText: "削除の応答を受け取れませんでした" }).waitFor();
      assert.equal(deleteRequests.length, 1);
      await page.reload();
      await page.getByRole("button", { name: "削除を再開・確認", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "完全削除しました" }).waitFor();
      assert.equal(deleteRequests.length, 2);
      assert.deepEqual(deleteRequests[0], deleteRequests[1]);
      assert.equal(deleteSaves.size, 1);
      assert.equal(adminRuns.length, 0);
      adminRuns.push({ ...run, id: "discarded-draft", title: "削除用下書き", state: "draft",
        xAccountList: [], simulation: null, simulatedVersion: null });
      await page.getByRole("button", { name: "一覧を更新", exact: true }).click();
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      await page.locator("summary").filter({ hasText: /^開催を完全削除$/ }).click();
      await page.getByLabel("削除する開催名を入力").fill("削除用下書き");
      await deleteButton.click();
      await page.getByRole("status").filter({ hasText: "「削除用下書き」を完全削除しました" }).waitFor();
      assert.equal(adminRuns.length, 0);
      assert.equal(deleteSaves.size, 2);
      const legacyRules = { ...run.rules, psaLimit: 2, psaRanking: false };
      delete legacyRules.presentReward;
      adminRuns.push({ ...run, id: "psa-rate-draft", title: "旧開催の試算表示確認", state: "draft",
        rules: legacyRules, xAccountList: [], simulation: null, simulatedVersion: null });
      await page.getByRole("button", { name: "一覧を更新", exact: true }).click();
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      await page.locator("summary").filter({ hasText: /^分布試算（任意）$/ }).click();
      assert.equal(await calendarToggle.isChecked(), false, "Saved legacy drafts must not gain calendar effects");
      await page.getByRole("button", { name: "保存した設定で分布を試算する", exact: true }).click();
      await page.getByText("各２万件、６条件の試算を保存しました。", { exact: false }).waitFor();
      await page.getByRole("columnheader", { name: "かけら５個達成（下位・中間）", exact: true }).waitFor();
      assert.equal(await page.getByRole("cell", { name: "20.00%", exact: true }).count(), 6);
      await calendarToggle.check();
      await page.getByLabel("配布方式").selectOption("interval");
      await page.getByLabel("追加間隔（時間）", { exact: true }).fill("3");
      await page.getByLabel("１回の追加個数", { exact: true }).fill("4");
      await page.getByRole("button", { name: "下書きを保存", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "下書きを保存しました。" }).waitFor();
      assert.equal(adminRuns[0].rules.distribution.intervalHours, 3);
      assert.equal(adminRuns[0].rules.distribution.intervalCount, 4);
      assert.equal(adminRuns[0].rules.workCalendar, true);
      await page.getByRole("button", { name: "新しい開催を作る", exact: true }).click();
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      assert.equal(await page.getByLabel("配布方式").inputValue(), "interval");
      assert.equal(await page.getByLabel("追加間隔（時間）", { exact: true }).inputValue(), "3");
      assert.equal(await page.getByLabel("１回の追加個数", { exact: true }).inputValue(), "4");
      await page.getByLabel("配布方式").selectOption("admin");
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/adminSaveQuest")),
        page.getByRole("button", { name: "下書きを保存", exact: true }).click(),
      ]);
      await page.getByRole("status").filter({ hasText: "下書きを保存しました。" }).waitFor();
      assert.equal(adminRuns[0].rules.distribution.mode, "admin");
      await settingsDetails.evaluateAll(details => details.forEach(detail => { detail.open = true; }));
      const psaRankToggle = page.getByLabel("プレゼントのかけらの順位で配布", { exact: true });
      await psaRankToggle.check();
      await page.getByLabel("アド以上の最低人数", { exact: true }).fill("3");
      await page.getByLabel("保証以下の最低人数", { exact: true }).fill("4");
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/adminSaveQuest")),
        page.getByRole("button", { name: "下書きを保存", exact: true }).click(),
      ]);
      await page.getByRole("status").filter({ hasText: "下書きを保存しました。" }).waitFor();
      assert.equal(adminRuns[0].rules.psaRanking, true);
      assert.equal(adminRuns[0].rules.upperSeats, 3);
      assert.equal(adminRuns[0].rules.lowerSeats, 4);
      await page.getByRole("button", { name: "新しい開催を作る", exact: true }).click();
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      assert.equal(await psaRankToggle.isChecked(), true);
      assert.equal(await page.getByLabel("アド以上の最低人数", { exact: true }).inputValue(), "3");
      assert.equal(await page.getByLabel("保証以下の最低人数", { exact: true }).inputValue(), "4");
      expectedBaseTurns = 18; expectedExtraTurns = 7;
      await page.getByLabel("サイコロの使用上限", { exact: true }).fill("18");
      await page.getByLabel("追加サイコロの上限（０で無効）", { exact: true }).fill("7");
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/adminSaveQuest")),
        page.getByRole("button", { name: "下書きを保存", exact: true }).click(),
      ]);
      await page.getByRole("status").filter({ hasText: "下書きを保存しました。" }).waitFor();
      assert.equal(adminRuns[0].rules.maxTurns, 18);
      assert.equal(adminRuns[0].rules.extraTurns, 7);
      assert.equal(adminRuns[0].rules.workCalendar, false);
      adminRuns[0].state = "published";
      adminRuns[0].rules.distribution.mode = "daily";
      await page.getByRole("button", { name: "一覧を更新", exact: true }).click();
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      await page.getByLabel("全体配布の種別").selectOption("extra");
      await page.getByLabel("今回全体へ配る個数", { exact: true }).fill("4");
      dropBulkResponse = true;
      await page.getByRole("button", { name: "全体へサイコロを配布する", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "全体配布の応答を受け取れませんでした" }).waitFor();
      const extraRequest = bulkRequests.at(-1);
      assert.equal(extraRequest.kind, "extra");
      assert.equal(extraRequest.count, 4);
      assert.equal(extraRequest.expectedTotal, 0);
      await page.reload();
      await page.getByRole("button", { name: "この開催を選択", exact: true }).click();
      await page.getByRole("button", { name: "同じ配布IDで再送して確認", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "この配布IDは反映済みです。" }).waitFor();
      assert.deepEqual(bulkRequests.at(-1), extraRequest);
      assert.equal(adminRuns[0].extraReleased, 4);
      await page.getByText("追加サイコロの全体公開累計：4／7個分", { exact: true }).waitFor();
      await page.getByRole("status").filter({ hasText: "公開数4個分・公開時累計4／7個分" }).waitFor();
      await page.getByText(/すでに上限まで受け取った枠の今回の受取は０個です/).waitFor();
      await page.locator("summary").filter({ hasText: /^個別付与$/ }).click();
      await page.getByRole("combobox", { name: /^種別/ }).selectOption("extra");
      await page.getByLabel("利用者UID", { exact: true }).fill(uid);
      await page.getByLabel("付与先の枠", { exact: true }).selectOption("2");
      await page.getByLabel("付与数", { exact: true }).fill("3");
      await page.getByLabel("付与理由", { exact: true }).fill("追加分の画面検証");
      await page.getByRole("button", { name: "新しい付与IDを発行" }).click();
      await page.getByRole("button", { name: "この付与IDで付与・再送する" }).click();
      await page.getByRole("status").filter({ hasText: "付与を保存しました。" }).waitFor();
      assert.equal(calls.filter(call => call.action === "grantQuest").at(-1).input.kind, "extra");
      assert.equal(calls.filter(call => call.action === "grantQuest").at(-1).input.count, 3);
      assert.equal(calls.filter(call => call.action === "grantQuest").at(-1).input.slotId, 2);
      await page.getByLabel("今回全体へ配る個数", { exact: true }).fill("3");
      await page.getByRole("button", { name: "全体へサイコロを配布する", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "追加サイコロ3個分を公開しました。各枠は残り上限まで受け取れます。" }).waitFor();
      await page.getByRole("status").filter({ hasText: "全体公開累計7／7個分" }).waitFor();
      await page.getByText("追加サイコロの全体公開累計：7／7個分", { exact: true }).waitFor();
      assert.equal(adminRuns[0].extraReleased, 7);
      assert.equal(await page.getByRole("button", { name: "全体へサイコロを配布する", exact: true }).isEnabled(), false);
      await page.setViewportSize({ width: 390, height: 950 });
      await page.goto(`${base}/`);
      const menu = page.getByRole("link", { name: /^ゆめつきクエスト/ });
      await menu.waitFor();
      assert.equal(await menu.getAttribute("href"), "/quest");
      assert.ok(decodeURIComponent(await menu.locator("img").getAttribute("src")).includes("/quest/menu-thumbnail-v2.jpg"));
      assert.deepEqual(await page.getByRole("region").filter({ has: page.locator("h3") }).locator("h3").allTextContents(),
        ["今日のニブイチ", "ガチャ", "ゆめつきクエスト", "何かの景品ガチャ", "クイズ", "ゆめつきの狙い撃ち", "ポイント関連", "アカウント"]);
      assert.ok(decodeURIComponent(await page.locator('a[href="/archive"] img').getAttribute("src")).includes("archive.webp?v=414dccbc1b0f"));
      for (const [mode, allowed] of [["admin", false], ["subscriber", false], ["subscriber", true], ["public", true], ["admin", true]]) {
        menuAccess = { ...menuAccess, mode, allowed };
        await page.reload();
        const section = page.getByRole("region", { name: "ゆめつきクエスト", exact: true });
        await section.waitFor();
        if (!allowed) {
          await section.getByText(mode === "admin" ? "現在は管理者向けに準備中です。" : "サブスク限定で公開しています。", { exact: false }).waitFor();
          await section.getByRole("button", { name: "ゆめつきクエストの詳細メニューを表示" }).click();
          assert.equal(await section.locator("a").count(), 0);
          assert.equal(await section.locator('[role="link"][aria-disabled="true"]').count(), 4);
          const disabledCard = section.getByRole("link", { name: /^ゆめつきクエスト/ });
          assert.equal(await disabledCard.evaluate(element => getComputedStyle(element).filter), "grayscale(1)");
          await disabledCard.evaluate(element => element.click());
          assert.equal(new URL(page.url()).pathname, "/");
          if (name === "chromium" && mode === "admin" && process.env.GUIDE_SCREENSHOT_DIR) {
            for (const [file, title] of [["home-menu", "ガチャ"], ["quest-menu", "ゆめつきクエスト"],
              ["nanika-menu", "何かの景品ガチャ"], ["neraiuchi-menu", "ゆめつきの狙い撃ち"]]) {
              const region = page.getByRole("region", { name: title, exact: true });
              await region.scrollIntoViewIfNeeded();
              await region.locator("img:visible").evaluateAll(images => Promise.all(images.map(image => image.decode())));
              await region.screenshot({ path: path.join(process.env.GUIDE_SCREENSHOT_DIR, `${file}.png`) });
            }
          }
        } else {
          await section.locator('a[href="/quest"]').waitFor();
          assert.equal(await section.locator('a[href="/quest"]').count(), 1);
        }
        assert.equal(await page.locator('a[href="/gacha/list"]').count(), 1);
      }
      menuFails = true;
      await page.reload();
      await page.getByRole("button", { name: "クエストの公開範囲を再確認" }).waitFor();
      assert.equal(await page.locator('a[href="/quest"]').count(), 0);
      menuFails = false;
      await page.getByRole("button", { name: "クエストの公開範囲を再確認" }).click();
      await page.locator('a[href="/quest"]').waitFor();
      assert.deepEqual(errors, [], `${name} page errors`);
      assert.ok(calls.some(call => call.action === "getQuest" && call.input.runId === run.id && !call.input.archive));
      assert.ok(calls.filter(call => call.action === "getQuest" && !call.input.archive)
        .every(call => !call.input.runId || [run.id, "not-current-quest"].includes(call.input.runId)));
      console.log(`${name}: 360/390×844 calendar weekdays, adjusted dice previews, tile rewards, reduced motion and saved settings; operation/completion, PSA, movement/retry/archive and admin flows passed (mock services only)`);
      await context.close();
    } finally { await browser.close(); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
