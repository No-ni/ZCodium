// 自托管/LAN 扫码入口：401 文案、失败保留授权、同一标签页新 fragment 重载后重新 exchange。
// 启动：pnpm --filter @zcode/web exec vite --host 127.0.0.1 --port 5178 --strictPort
// 运行：node packages/web/test/e2e/remote-control/transport/manual-review/pending/remote-qr-rescan.mjs
// 此用例保持 pending，不替代真机微信/Safari/Chrome 扫码验收。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const origin = process.env.REMOTE_LOGIN_E2E_ORIGIN || "http://127.0.0.1:5178";
const artifacts = resolve(".tmp/remote-qr-rescan-e2e");
const oldGrant = "A".repeat(43);
const newGrant = "B".repeat(43);
const session = "S".repeat(43);
const exchanges = [];
await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route("**/api/v1/remote/zcodium/exchange", async (route) => {
    const body = route.request().postDataJSON();
    exchanges.push(body);
    // 第一次模拟二维码已消费/过期；重扫后签发新授权。
    if (exchanges.length === 1)
      return route.fulfill({ status: 401, json: { code: 401, msg: "", data: null } });
    return route.fulfill({ status: 200, json: { code: 0, msg: "", data: { session } } });
  });
  await context.route("**/api/v1/remote/token", (route) =>
    route.fulfill({
      status: 200,
      json: { code: 0, msg: "", data: { token: "T".repeat(43), expires_in: 60 } },
    }),
  );
  await context.routeWebSocket(/\/api\/v1\/remote\/ws2/, (socket) => {
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === "auth_init")
        socket.send(
          JSON.stringify({
            type: "auth_ack",
            device_sid: message.device_sid,
            terminal_sid: "t_fixture",
            pair_status: "matched",
          }),
        );
    });
  });

  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/remote/v4?sid=e2e-device&mid=e2e-mid&name=E2E#pair=${oldGrant}`, {
    waitUntil: "domcontentloaded",
  });
  await page
    .getByText("当前二维码已使用或已过期。请在桌面端重新生成二维码后再扫描。")
    .waitFor({ timeout: 15_000 });
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0].grant, oldGrant);
  assert.equal(new URL(page.url()).hash, `#pair=${oldGrant}`);
  await page.screenshot({ path: resolve(artifacts, "expired-qr.png"), fullPage: true });

  // 同一标签页只改 fragment 不会重新执行入口；新 #pair 必须触发整页重载和第二次 exchange。
  await page.evaluate((grant) => {
    window.location.hash = `pair=${grant}`;
  }, newGrant);
  for (let attempt = 0; attempt < 150 && exchanges.length < 2; attempt++)
    await new Promise((done) => setTimeout(done, 100));
  assert.equal(exchanges.length, 2, "new #pair did not trigger a second exchange");
  assert.equal(exchanges[1].grant, newGrant);
  assert.equal(exchanges[1].sid, "e2e-device");
  await page.waitForFunction(() => window.location.hash === "", undefined, { timeout: 15_000 });

  await writeFile(
    resolve(artifacts, "results.json"),
    JSON.stringify(
      {
        result: "passed",
        exchanges: exchanges.map(({ sid, grant }) => ({ sid, grantPrefix: grant[0] })),
        errors,
      },
      null,
      2,
    ),
  );
  console.log(`Passed QR rescan checks; evidence: ${artifacts}`);
} finally {
  await browser.close();
}
