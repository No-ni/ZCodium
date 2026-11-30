import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(import.meta.dirname, "../../../../../../../..");
const src = join(root, "packages/ui/src");
const shared = join(root, "packages/shared/src");
const requireDesktop = createRequire(join(root, "packages/desktop/package.json"));
const requireWeb = createRequire(join(root, "packages/web/package.json"));
async function assertDirectPath(path) {
  assert.equal(
    relative(path, await realpath(path)),
    "",
    "Isolated test path resolves outside its expected location",
  );
  for (let ancestor = path; ancestor !== parse(ancestor).root; ancestor = dirname(ancestor)) {
    assert.ok(
      !(await lstat(ancestor)).isSymbolicLink(),
      "Isolated test path cannot be a link or junction",
    );
  }
}

async function prepareSandbox() {
  const tmp = join(root, ".tmp");
  await assertDirectPath(root);
  if (!existsSync(tmp)) await mkdir(tmp);
  await assertDirectPath(tmp);
  const sandbox = await mkdtemp(join(tmp, "request-records-live-"));
  const dirs = Object.fromEntries(
    ["home", "temp", "appdata", "localappdata", "cache", "profile"].map((key) => [
      key,
      join(sandbox, key),
    ]),
  );
  await Promise.all(Object.values(dirs).map((dir) => mkdir(dir)));
  await Promise.all(Object.values(dirs).map((dir) => assertDirectPath(dir)));
  Object.assign(process.env, {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    TEMP: dirs.temp,
    TMP: dirs.temp,
    TMPDIR: dirs.temp,
    APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata,
    XDG_CACHE_HOME: dirs.cache,
    XDG_CONFIG_HOME: dirs.appdata,
    XDG_DATA_HOME: dirs.home,
    CHROME_LOG_FILE: join(sandbox, "chrome.log"),
    BREAKPAD_DUMP_LOCATION: dirs.temp,
    NODE_DISABLE_COMPILE_CACHE: "1",
    DO_NOT_TRACK: "1",
    ZCODE_HOME: join(dirs.home, ".zcodium"),
    ZCODIUM_HOME: join(dirs.home, ".zcodium"),
  });
  if (process.platform === "win32") {
    process.env.HOMEDRIVE = parse(dirs.home).root.slice(0, 2);
    process.env.HOMEPATH = dirs.home.slice(2);
  }
  for (const env of [
    "NODE_OPTIONS",
    "NODE_COMPILE_CACHE",
    "NODE_V8_COVERAGE",
    "ESBUILD_BINARY_PATH",
    "PLAYWRIGHT_BROWSERS_PATH",
    "ELECTRON_OVERRIDE_DIST_PATH",
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_LOG_FILE",
    "ELECTRON_LOG_ASAR_READS",
  ]) {
    delete process.env[env];
  }
  assert.equal(relative(dirs.home, homedir()), "", "Node home isn't isolated");
  assert.equal(relative(dirs.temp, tmpdir()), "", "Node temp isn't isolated");
  return { sandbox, dirs };
}

function sourcePath(base) {
  const resolved = [base, `${base}.ts`, `${base}.tsx`].find((candidate) => existsSync(candidate));
  assert.ok(resolved, "Fixture alias could not be resolved");
  return resolved;
}

async function fixtureSources() {
  const { build } = requireDesktop("esbuild");
  const tailwindVite = createRequire(requireWeb.resolve("@tailwindcss/vite"));
  const { compile } = tailwindVite("@tailwindcss/node");
  const { Scanner } = tailwindVite("@tailwindcss/oxide");
  const fixture = join(import.meta.dirname, "request-records-live.fixture.tsx");
  const [{ outputFiles }, rawStyles, candidates] = await Promise.all([
    build({
      entryPoints: [fixture],
      bundle: true,
      write: false,
      jsx: "automatic",
      platform: "browser",
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [
        {
          name: "request-records-live-fixture",
          setup(builder) {
            builder.onResolve({ filter: /^@\// }, ({ path }) => {
              const local = path.slice(2).replace(/\.js$/, "");
              return local === "hooks/useZCodeTaskService"
                ? { path: "service", namespace: "fixture" }
                : { path: sourcePath(join(src, local)) };
            });
            builder.onResolve({ filter: /^@zcode\/shared$/ }, () => ({
              path: "locale",
              namespace: "fixture",
            }));
            builder.onResolve({ filter: /^@zcode\/shared\/model-request-records$/ }, () => ({
              path: join(shared, "model-request-records/contract.ts"),
            }));
            builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({
              contents:
                path === "service"
                  ? `export { useFixtureTaskService as useZCodeTaskService } from ${JSON.stringify(fixture)};`
                  : `export { DEFAULT_LOCALE } from ${JSON.stringify(join(shared, "protocol.ts"))}; export * from ${JSON.stringify(join(shared, "locale.ts"))};`,
              resolveDir: root,
            }));
          },
        },
      ],
    }),
    readFile(join(src, "styles.css"), "utf8"),
    Promise.all(
      [
        fixture,
        ...[
          "model-request-records/RequestRecordsPane.tsx",
          "components/ui/button.tsx",
          "components/ui/badge.tsx",
          "components/ui/tooltip.tsx",
          "ControlHintTooltip.tsx",
        ].map((file) => join(src, file)),
      ].map(async (file) => ({ extension: "tsx", content: await readFile(file, "utf8") })),
    ),
  ]);
  const styles = await compile(rawStyles, { base: src, onDependency() {} });
  const css = styles.build(new Scanner({ sources: [] }).scanFiles(candidates));
  return { script: outputFiles[0].text, css };
}

export async function launchRequestRecordsFixture() {
  const { sandbox, dirs } = await prepareSandbox();
  const executablePath = requireDesktop("electron");
  assert.ok(
    existsSync(executablePath),
    "This fixture requires the workspace's existing Electron executable",
  );
  const executableRelativePath = relative(root, executablePath);
  assert.ok(
    !isAbsolute(executableRelativePath) && !executableRelativePath.startsWith(`..${sep}`),
    "Electron executable must be inside the working tree",
  );
  await assertDirectPath(executablePath);
  const { script, css } = await fixtureSources();
  const { chromium } = requireDesktop("playwright-core");
  const main = join(sandbox, "fixture-main.cjs");
  // 只借工作树内的 Chromium 二进制；不加载桌面 app、Host、CLI 或任何真实配置。
  // 系统 Chrome 在非交互 Windows 会话无法解析默认目录，因而拒绝开放隔离 CDP。
  await writeFile(
    main,
    `
    const { app, BrowserWindow, session } = require('electron');
    app.setPath('appData', ${JSON.stringify(dirs.appdata)});
    app.setPath('userData', ${JSON.stringify(dirs.profile)});
    app.setPath('sessionData', ${JSON.stringify(dirs.profile)});
    app.setPath('temp', ${JSON.stringify(dirs.temp)});
    app.setAppLogsPath(${JSON.stringify(join(sandbox, "logs"))});
    app.whenReady().then(() => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
      const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
      void window.loadURL('about:blank');
    });
  `,
  );
  const chrome = spawn(
    executablePath,
    [
      "--headless",
      "--disable-gpu",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--disable-sync",
      "--no-proxy-server",
      "--no-first-run",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${dirs.profile}`,
      `--disk-cache-dir=${dirs.cache}`,
      main,
    ],
    { env: process.env, cwd: sandbox, stdio: "ignore", windowsHide: true },
  );
  let spawnError;
  chrome.once("error", (error) => {
    spawnError = error;
  });
  let browser;
  let context;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError || chrome.exitCode !== null)
        throw new Error("Isolated Chromium failed to start");
      const portFile = await readFile(join(dirs.profile, "DevToolsActivePort"), "utf8").catch(
        (error) => {
          if (error.code !== "ENOENT") throw error;
          return "";
        },
      );
      const port = Number(portFile.split(/\r?\n/)[0]);
      if (port > 0 && port <= 65535) {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 7500 });
        break;
      }
      await delay(100);
    }
    assert.ok(browser, "Isolated Chromium did not write its DevTools port");
    context = browser.contexts()[0];
    await context.setOffline(true);
    await context.route("**/*", (route) => route.abort());
  } catch (error) {
    await browser?.close();
    chrome.kill();
    throw error;
  }
  return {
    sandbox,
    async page({ viewport, seed, controls } = {}) {
      const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 6500 }));
      await page.goto("about:blank");
      await page.emulateMedia({ reducedMotion: null });
      page.setDefaultTimeout(6500);
      await page.setViewportSize(viewport ?? { width: 1040, height: 560 });
      await page.setContent(
        '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div></body></html>',
      );
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: script });
      await page.evaluate(
        ({ seed, controls }) => {
          const fixture = window.requestRecordsFixture;
          if (seed) fixture.seed(...seed);
          fixture.configure(controls ?? {});
        },
        { seed, controls },
      );
      await page.getByTestId("session-request-records-pane").waitFor({
        state: controls?.visible === false ? "attached" : "visible",
      });
      return page;
    },
    async close() {
      try {
        await browser.close();
      } finally {
        chrome.kill();
      }
    },
  };
}
