import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry = "/packages/ui/test/browser/manual-review/pending/sidebar-preferences.fixture.tsx";
let server, browser, origin, artifacts;

before(async () => {
  // 只接受调用方明确提供的浏览器和工作树内的隔离目录，不使用系统临时目录或既有浏览器 profile。
  const executablePath = process.env.ZCODIUM_TEST_BROWSER_EXECUTABLE;
  const requestedScratch = process.env.ZCODIUM_TEST_SCRATCH;
  assert.ok(executablePath && requestedScratch && isAbsolute(requestedScratch));
  const scratch = await realpath(requestedScratch);
  const nested = relative(await realpath(root), scratch);
  assert.ok(nested && !nested.startsWith("..") && !isAbsolute(nested));
  for (const name of ["TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    const scope = await realpath(process.env[name]);
    const rel = relative(scratch, scope);
    assert.ok(!rel.startsWith("..") && !isAbsolute(rel), `${name} must be inside scratch`);
  }
  artifacts = await mkdtemp(join(scratch, "sidebar-preferences-"));
  const fixture = relative(artifacts, join(root, entry)).replaceAll("\\", "/");
  await writeFile(
    join(artifacts, "index.html"),
    `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="${fixture}"></script></body></html>`,
  );
  const dist = join(artifacts, "dist");
  // 先构建，再用固定的 loopback 静态服务。不要在打开浏览器时扫描/预打包依赖。
  await build({
    root: artifacts,
    configFile: false,
    publicDir: false,
    base: "./",
    logLevel: "warn",
    cacheDir: join(artifacts, "vite"),
    plugins: [
      {
        name: "footer-fixture-boundaries",
        load(id) {
          if (id.endsWith("/hooks/usePlatform.tsx"))
            return "const p={executeDesktopCommand:async()=>{}}; export const usePlatform=()=>p; export const useOptionalPlatform=()=>p;";
          if (id.endsWith("/shortcuts/useShortcutBindings.ts"))
            return 'export const useShortcutCommandLabel=()=>"";';
          if (id.endsWith("/store/StoreProvider.tsx"))
            return 'export const useZCodeStore=(select)=>select({interfaceMode:"coding",setInterfaceMode:()=>{}});';
          if (id.endsWith("/WorkspaceWebRemoteControlTrigger.tsx"))
            return 'import React from "react"; export const WorkspaceWebRemoteControlTrigger=()=>React.createElement("button", {"data-testid":"fixture-remote"}, "Remote");';
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: { alias: { "@": join(root, "packages/ui/src") } },
    build: { outDir: dist, emptyOutDir: false },
  });
  server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const type =
      path === "/"
        ? "text/html"
        : {
            ".js": "text/javascript",
            ".css": "text/css",
            ".png": "image/png",
            ".svg": "image/svg+xml",
          }[path.match(/\.[^.]+$/)?.[0]];
    if (path !== "/" && !/^\/assets\/[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(path)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const data = await readFile(join(dist, path === "/" ? "index.html" : path.slice(1)));
      res.writeHead(200, { "Content-Type": type ?? "application/octet-stream" }).end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = new URL(`http://127.0.0.1:${server.address().port}/`);
  browser = await chromium.launch({
    executablePath,
    args: [
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--disable-background-networking",
      "--disable-sync",
      "--no-first-run",
    ],
  });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

for (const theme of ["light", "dark"]) {
  for (const mobile of ["0", "1"]) {
    test(`偏好设置、本机用量和品牌标识 ${theme} mobile=${mobile}`, async () => {
      const page = await browser.newPage({
        viewport: { width: mobile === "1" ? 390 : 960, height: 680 },
      });
      try {
        page.setDefaultTimeout(8000);
        const external = [];
        await page.route("**/*", async (route) => {
          if (new URL(route.request().url()).origin === origin.origin) await route.continue();
          else {
            external.push(route.request().url());
            await route.abort();
          }
        });
        const url = new URL(`?${new URLSearchParams({ theme, mobile })}`, origin);
        await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
        const trigger = page.getByRole("button", { name: "偏好设置", exact: true });
        await trigger.waitFor();
        await page.waitForFunction(() => {
          const imgs = document.querySelectorAll('img[src*="512x512"]');
          return (
            imgs.length >= 3 &&
            Array.from(imgs).every((img) => img.complete && img.naturalWidth === 512)
          );
        });
        assert.equal(await page.getByRole("img", { name: "ZCodium", exact: true }).count(), 1);
        assert.equal(await page.getByTestId("fixture-remote").count(), mobile === "1" ? 0 : 1);
        await trigger.click();
        const menu = page.getByRole("menu", { name: "偏好设置" });
        await menu.waitFor();
        assert.doesNotMatch(await menu.innerText(), /连接使用|登录|退出登录|套餐|奖励|ID:/);
        assert.equal(
          await menu.getByRole("menuitem", { name: "界面缩放", exact: true }).count(),
          mobile === "1" ? 0 : 1,
        );
        await page.screenshot({
          path: join(artifacts, `sidebar-${theme}-${mobile}.png`),
          animations: "disabled",
        });
        const usage = menu.getByRole("menuitem", { name: "使用统计", exact: true });
        await usage.click();
        assert.equal(await page.getByTestId("fixture-screen").innerText(), "usage");
        await page.getByTestId("task-settings-button").click();
        assert.equal(await page.getByTestId("fixture-screen").innerText(), "workspace");
        assert.deepEqual(external, []);
      } finally {
        await page.close();
      }
    });
  }
}
