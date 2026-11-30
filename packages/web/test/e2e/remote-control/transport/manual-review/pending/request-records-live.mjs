// ZC4-REQUESTS-02 浏览器候选：固定 TaskService seam，运行生产侧页的布局、查询和动画。
// 运行：node packages/web/test/e2e/remote-control/transport/manual-review/pending/request-records-live.mjs
// 只运行现有 Electron 二进制的隔离空壳；不启动产品 Electron、CLI、Vite 或外部网络。
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchRequestRecordsFixture } from "./request-records-live.launch.mjs";

const harness = await launchRequestRecordsFixture();
const results = [];
const rowSel = '[data-testid="session-request-record-row"]';
const scrollSel = '[data-testid="session-request-records-scroll"]';
const row = (page, n) => page.locator(`${rowSel}[data-request-record-id="req-${n}"]`);
const rows = (page) => page.locator(rowSel);
const summary = (page) => page.getByTestId("session-request-records-summary");
const newRequests = (page) => page.getByTestId("session-request-records-new");
const refresh = (page) => page.getByRole("button", { name: "Refresh request records" });
const showAuxiliary = (page) => page.getByRole("button", { name: "Show auxiliary requests" });
const hideAuxiliary = (page) => page.getByRole("button", { name: "Hide auxiliary requests" });
const fixture = (page, action, ...args) =>
  page.evaluate(({ action, args }) => window.requestRecordsFixture[action](...args), {
    action,
    args,
  });
const waitState = (page, n, state) =>
  page.waitForSelector(
    `${rowSel}[data-request-record-id="req-${n}"][data-request-record-outcome="${state}"]`,
  );
const waitCount = (page, count) =>
  page.waitForFunction(({ rowSel, count }) => document.querySelectorAll(rowSel).length === count, {
    rowSel,
    count,
  });
const ids = (page) =>
  rows(page).evaluateAll((values) => values.map((element) => element.dataset.requestRecordId));
const frames = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
const waitForRead = (page, query) =>
  page.waitForFunction(
    (query) =>
      window.requestRecordsFixture.requests.some((item) =>
        Object.entries(query).every(
          ([key, value]) => (key === "host" ? item.host : item.query[key]) === value,
        ),
      ),
    query,
  );
const reads = (page) => page.evaluate(() => window.requestRecordsFixture.requests);

async function run(name, options, exercise) {
  const page = await harness.page(options);
  const pageErrors = [];
  const onPageError = (error) => pageErrors.push(error.name);
  page.on("pageerror", onPageError);
  try {
    await exercise(page);
    assert.deepEqual(pageErrors, []);
    results.push({ name, passed: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, passed: false, error: error.name });
    await page
      .screenshot({ path: join(harness.sandbox, `${name}-failed.png`), timeout: 2000 })
      .catch(() => undefined);
    console.error(`FAIL ${name}: ${error.message}`);
  } finally {
    page.off("pageerror", onPageError);
  }
}

try {
  await run(
    "live-top-motion-and-in-place-terminal",
    { seed: ["current", "A", 38, false] },
    async (page) => {
      await waitState(page, 38, "ok");
      assert.equal(await rows(page).count(), 30);
      assert.equal(await page.locator(scrollSel).evaluate((el) => el.scrollTop), 0);
      assert.equal(
        await page
          .locator(`${rowSel} summary`)
          .first()
          .evaluate((el) => el.closest("li").getAnimations().length),
        0,
      );
      await page.evaluate(
        ({ rowSel, scrollSel }) => {
          const animations = [];
          window.fixtureAnimations = animations;
          const saved = Element.prototype.animate;
          Element.prototype.animate = function (keyframes, timing) {
            const id = this.querySelector(rowSel)?.dataset.requestRecordId;
            const animation = saved.call(this, keyframes, timing);
            if (id) animations.push({ id, keyframes, frame: document.timeline.currentTime });
            return animation;
          };
          const bar = document.querySelector('[data-testid="session-request-records-summary"]');
          const old = document.querySelector(`${rowSel}[data-request-record-id="req-38"]`);
          const read = () => ({
            top: old.getBoundingClientRect().top,
            bar: bar.getBoundingClientRect().top,
            scroll: document.querySelector(scrollSel).scrollTop,
          });
          window.fixtureInitial = read();
          const observer = new MutationObserver(() => {
            if (!document.querySelector(`${rowSel}[data-request-record-id="req-40"]`)) return;
            window.fixtureDuring = read();
            observer.disconnect();
          });
          observer.observe(document.querySelector(scrollSel), { childList: true, subtree: true });
        },
        { rowSel, scrollSel },
      );
      await fixture(page, "put", "current", "A", [
        [39, "pending"],
        [40, "pending"],
      ]);
      await waitState(page, 40, "pending");
      assert.deepEqual((await ids(page)).slice(0, 3), ["req-40", "req-39", "req-38"]);
      assert.equal(await rows(page).count(), 30);
      assert.match(await summary(page).innerText(), /Finished: 38[\s\S]*In flight: 2/);
      assert.deepEqual(await row(page, 40).getByText("Requesting", { exact: true }).count(), 1);
      const observed = await page.evaluate(() => ({
        animations: window.fixtureAnimations,
        before: window.fixtureInitial,
        during: window.fixtureDuring,
      }));
      const entered = observed.animations.filter((entry) => entry.keyframes[0].opacity === 0);
      assert.deepEqual(
        entered.map((entry) => entry.id),
        ["req-40", "req-39"],
      );
      assert.equal(entered[0].frame, entered[1].frame, "new rows did not enter together");
      const shifted = observed.animations.find((entry) => entry.id === "req-38");
      assert.ok(parseFloat(shifted.keyframes[0].transform.slice("translateY(".length)) < -20);
      assert.equal(shifted.keyframes.at(-1).transform, "translateY(0)");
      assert.ok(
        Math.abs(observed.during.top - observed.before.top) <= 2,
        "history jumped before its first animation frame",
      );
      assert.equal(
        observed.during.bar,
        observed.before.bar,
        "summary moved with the card animation",
      );
      assert.equal(observed.during.scroll, 0);
      await row(page, 40).locator("summary").focus();
      await page.keyboard.press("Enter");
      assert.equal(await row(page, 40).evaluate((element) => element.open), true);
      await row(page, 40).evaluate((element) => {
        window.fixtureOriginalRow = element;
        window.fixtureAnimations.length = 0;
      });
      await fixture(page, "put", "current", "A", [
        [39, "cancelled"],
        [40, "ok"],
      ]);
      await waitState(page, 40, "ok");
      await waitState(page, 39, "cancelled");
      assert.equal(
        await row(page, 40).evaluate(
          (element) => element === window.fixtureOriginalRow && element.open,
        ),
        true,
      );
      assert.equal((await ids(page)).filter((id) => id === "req-40").length, 1);
      assert.equal(await page.evaluate(() => window.fixtureAnimations.length), 0);
      assert.match(await summary(page).innerText(), /Finished: 40/);
      assert.doesNotMatch(await summary(page).innerText(), /In flight/);
      const readsWithRevision = (await reads(page)).filter((read) => read.query.ifNoneMatch);
      assert.ok(readsWithRevision.length >= 2);
      assert.equal(readsWithRevision[0].query.workspaceIdentity, "synthetic-identity");
    },
  );

  await run(
    "reading-anchor-filter-and-paging",
    { seed: ["current", "A", 117, true] },
    async (page) => {
      await waitState(page, 117, "ok");
      const firstPage = await ids(page);
      assert.equal(firstPage.length, 30);
      assert.match(await summary(page).innerText(), /Finished: 117/);
      assert.equal(await showAuxiliary(page).getAttribute("aria-pressed"), "false");
      const [filterBox, refreshBox] = await Promise.all([
        showAuxiliary(page).boundingBox(),
        refresh(page).boundingBox(),
      ]);
      assert.ok(filterBox.x < refreshBox.x);
      assert.deepEqual([filterBox.width, filterBox.height], [refreshBox.width, refreshBox.height]);
      const anchor = row(page, 112);
      await anchor.locator("summary").focus();
      await page.keyboard.press("Enter");
      await page.locator(scrollSel).evaluate((el) => {
        el.scrollTop = 240;
      });
      await frames(page);
      const position = () =>
        anchor.evaluate((el, scrollSel) => {
          const scroll = el.closest(scrollSel);
          return [
            scroll.scrollTop,
            Math.round(el.getBoundingClientRect().top - scroll.getBoundingClientRect().top),
            el.open,
          ];
        }, scrollSel);
      const before = await position();
      assert.ok(before[0] > 6 && before[2]);
      await fixture(page, "put", "current", "A", [
        [120, "ok"],
        [121, "http-error"],
      ]);
      await newRequests(page).waitFor();
      assert.equal((await newRequests(page).innerText()).trim(), "2 new requests");
      assert.deepEqual(await position(), before);
      assert.deepEqual(await ids(page), firstPage);
      await page.getByRole("button", { name: "Older", exact: true }).click();
      await waitState(page, 87, "ok");
      const older = await ids(page);
      assert.equal(older.length, 30);
      assert.deepEqual(
        older,
        Array.from({ length: 30 }, (_, i) => `req-${87 - i}`),
      );
      assert.ok(
        older.every((id) => !firstPage.includes(id)),
        "older page duplicated rows visible before freezing",
      );
      await newRequests(page).click();
      await waitState(page, 121, "http-error");
      assert.equal(await page.locator(scrollSel).evaluate((el) => el.scrollTop), 0);
      await showAuxiliary(page).focus();
      await page.keyboard.press("Space");
      await waitState(page, 119, "ok");
      assert.equal(await hideAuxiliary(page).getAttribute("aria-pressed"), "true");
      assert.match(await summary(page).innerText(), /Finished: 121/);
      assert.match(await row(page, 119).innerText(), /Memory/);
      assert.match(await row(page, 118).innerText(), /Title/);
      assert.equal(await rows(page).count(), 30);
      assert.equal(
        await row(page, 119).evaluate((element) => element.closest("li").getAnimations().length),
        0,
      );
      await page.getByRole("combobox", { name: "Per page" }).selectOption("50");
      await waitCount(page, 50);
      await page.getByRole("combobox", { name: "Per page" }).selectOption("100");
      await waitCount(page, 100);
      await hideAuxiliary(page).focus();
      await page.keyboard.press("Enter");
      await waitState(page, 121, "http-error");
      assert.equal(await row(page, 119).count(), 0);
      assert.equal(await rows(page).count(), 100);
      assert.match(await summary(page).innerText(), /Finished: 119/);
    },
  );

  await run(
    "mobile-reduced-motion-visibility-and-reconnect",
    {
      viewport: { width: 390, height: 610 },
      controls: { dark: true },
      seed: ["current", "A", 31, false],
    },
    async (page) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await waitState(page, 31, "ok");
      assert.equal(
        await page.locator(scrollSel).evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
      );
      await page.evaluate(() => {
        const realAnimate = Element.prototype.animate;
        window.fixtureAnimated = 0;
        Element.prototype.animate = function (...args) {
          if (this.querySelector('[data-testid="session-request-record-row"]'))
            window.fixtureAnimated++;
          return realAnimate.apply(this, args);
        };
      });
      await fixture(page, "put", "current", "A", [[32, "pending"]]);
      await waitState(page, 32, "pending");
      assert.equal(await page.evaluate(() => window.fixtureAnimated), 0);
      await fixture(page, "fail", "current", true);
      await page.getByText(/Live updates paused/).waitFor();
      await waitState(page, 32, "pending");
      await fixture(page, "fail", "current", false);
      await page.getByText(/Live updates paused/).waitFor({ state: "hidden" });
      await waitState(page, 32, "pending");
      await fixture(page, "configure", { visible: false });
      await page.getByTestId("session-request-records-pane").waitFor({ state: "hidden" });
      const count = (await reads(page)).length;
      await fixture(page, "put", "current", "A", [
        [32, "ok"],
        [33, "ok"],
      ]);
      // 跨过当前 700ms 跟踪周期，在整个观察区间均无新查询。
      await page
        .waitForFunction((count) => window.requestRecordsFixture.requests.length > count, count, {
          timeout: 900,
        })
        .then(
          () => assert.fail("hidden pane still queried"),
          (error) => assert.equal(error.name, "TimeoutError"),
        );
      await fixture(page, "configure", { visible: true });
      await waitState(page, 33, "ok");
      assert.equal(await page.evaluate(() => window.fixtureAnimated), 0);
      assert.equal(
        await page.evaluate(() => document.documentElement.classList.contains("dark")),
        true,
      );
      await fixture(page, "configure", { locale: "zh-CN" });
      const filter = page.getByRole("button", { name: "显示辅助请求" });
      await filter.focus();
      await page.getByRole("tooltip", { name: "显示辅助请求" }).waitFor();
      await page.keyboard.press("Enter");
      assert.equal(
        await page.getByRole("button", { name: "隐藏辅助请求" }).getAttribute("aria-pressed"),
        "true",
      );
    },
  );

  await run(
    "first-read-recovery-and-unsupported-host",
    { controls: { visible: false }, seed: ["current", "A", 2, false] },
    async (page) => {
      await fixture(page, "fail", "current", true);
      await fixture(page, "configure", { visible: true });
      await page.getByText("Couldn't read request records. Try refreshing.").waitFor();
      assert.equal((await reads(page)).filter(({ host }) => host === "current").length, 1);
      await fixture(page, "fail", "current", false);
      await waitState(page, 2, "ok");
      assert.ok((await reads(page)).filter(({ host }) => host === "current").length >= 2);

      await fixture(page, "configure", { host: "unsupported" });
      await page.getByText("Couldn't read request records. Try refreshing.").waitFor();
      // 超过首轮退避间隔，明确缺少接口的旧连接不能继续发送查询。
      await new Promise((resolve) => setTimeout(resolve, 3400));
      assert.equal((await reads(page)).filter(({ host }) => host === "unsupported").length, 1);
    },
  );

  await run(
    "legacy-and-late-response-isolation",
    { seed: ["legacy", "A", 31, true], controls: { host: "legacy" } },
    async (page) => {
      await waitState(page, 31, "ok");
      await page.getByText(/Older host: auxiliary requests hidden/).waitFor();
      assert.equal(await row(page, 33).count(), 0);
      assert.equal(await rows(page).count(), 30);
      const firstReads = (await reads(page)).length;
      await page
        .waitForFunction(
          (count) => window.requestRecordsFixture.requests.length > count,
          firstReads,
          { timeout: 1600 },
        )
        .then(
          () => assert.fail("legacy endpoint auto-polled"),
          (error) => assert.equal(error.name, "TimeoutError"),
        );
      await showAuxiliary(page).click();
      await waitState(page, 33, "ok");
      assert.match(await summary(page).innerText(), /Finished: 33/);
      await refresh(page).click();
      await page.waitForFunction(
        (count) => window.requestRecordsFixture.requests.length === count + 2,
        firstReads,
      );
      await fixture(page, "seed", "current", "A", 1, false);
      await fixture(page, "hold", "current", "A");
      await fixture(page, "configure", { host: "current" });
      await waitForRead(page, { host: "current", taskId: "A" });
      await fixture(page, "configure", { task: "Fork-B" });
      await page.getByText("No requests in this view yet.").waitFor();
      await fixture(page, "release", "current");
      await frames(page);
      assert.equal(await rows(page).count(), 0, "parent's late response entered new task");
      await fixture(page, "put", "current", "Fork-B", [[901, "ok"]]);
      await waitState(page, 901, "ok");
      await fixture(page, "hold", "current", "Fork-B");
      await page.waitForFunction(() =>
        window.requestRecordsFixture.requests.some(
          ({ host, query }) =>
            host === "current" &&
            query.taskId === "Fork-B" &&
            query.ifNoneMatch?.includes("current:Fork-B:1:"),
        ),
      );
      await fixture(page, "put", "replacement", "Fork-B", [[902, "ok"]]);
      await fixture(page, "configure", { host: "replacement" });
      await waitState(page, 902, "ok");
      await fixture(page, "release", "current");
      await frames(page);
      assert.deepEqual(
        await ids(page),
        ["req-902"],
        "old connection returned into new service identity",
      );
      assert.equal(await showAuxiliary(page).getAttribute("aria-pressed"), "false");
    },
  );
} finally {
  await writeFile(join(harness.sandbox, "results.json"), JSON.stringify(results, null, 2));
  await harness.close();
  console.log(`Evidence: ${harness.sandbox}`);
}
if (results.some(({ passed }) => !passed)) process.exitCode = 1;
