import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";

const root = await realpath(resolve(import.meta.dirname, "../.."));
const binary = resolve(root, "node_modules/electron/dist/electron.exe");
const run = promisify(execFile);
const enabled = process.platform === "win32" && process.env.ZCODIUM_ABOUT_SMOKE === "1";

// 与下载 smoke 一样只启动独立 Electron 壳，不进入产品主进程或常驻服务。
const entry = String.raw`
import assert from "node:assert/strict";
import { app, BrowserWindow, nativeImage, nativeTheme, shell } from "electron";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { showAboutDialog } from "./src/main/about.ts";

(async () => {
const profile = process.env.ABOUT_FIXTURE_PROFILE;
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.setPath("crashDumps", profile);
app.setAppLogsPath(profile);
app.on("window-all-closed", () => {});
try {
  await app.whenReady();
  const mode = process.env.ABOUT_FIXTURE_MODE;
  if (mode !== "development") {
    Object.defineProperty(app, "isPackaged", { value: true });
    Object.defineProperty(process, "resourcesPath", { value: process.env.ABOUT_FIXTURE_RESOURCES });
  }
  nativeTheme.themeSource = mode === "development" ? "light" : "dark";
  const source = await readFile(process.env.ABOUT_FIXTURE_ICON);
  const expected = nativeImage.createFromBuffer(source).resize({ width: 128, height: 128, quality: "best" }).toDataURL();
  const opened = [];
  shell.openExternal = async (url) => { opened.push(url); };
  await showAboutDialog(undefined, mode === "development" ? "en-US" : "zh-CN");
  const win = BrowserWindow.getAllWindows()[0];
  assert(win);
  for (let n = 0; n < 100 && (!win.isVisible() || win.webContents.isLoading()); n++) await delay(50);
  assert(win.isVisible(), "About did not become visible");
  const state = await win.webContents.executeJavaScript(\`(async () => {
    const icon = document.querySelector("img.app-icon");
    const link = document.querySelector("a.github-link");
    const bounds = link?.getBoundingClientRect();
    const button = document.querySelector(".ok-button");
    if (icon) await icon.decode();
    return {
      title: document.querySelector("#about-title")?.textContent,
      src: icon?.getAttribute("src"),
      size: icon?.naturalWidth,
      legacyLogo: Boolean(document.querySelector("svg.app-logo")),
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
      profile: link?.href,
      linkVisible: bounds && bounds.height > 0 && bounds.bottom < button.getBoundingClientRect().top,
    };
  })()\`);
  assert.equal(state.legacyLogo, false, "legacy logo is still used inside the About content");
  assert.match(state.title, /ZCodium Desktop App/);
  assert(state.title.includes(app.getVersion()));
  assert.equal(state.dark, mode !== "development");
  if (mode === "missing") {
    assert.equal(state.src, undefined);
  } else {
    assert.equal(state.src === expected, true, "About image differs from the canonical ZCodium icon");
    assert.equal(state.size, 128);
  }
  const profileUrl = "https://github.com/No-ni";
  assert.equal(state.profile, profileUrl);
  assert.equal(state.linkVisible, true, "GitHub link is hidden or overlaps the OK button");
  assert.deepEqual(opened, []);
  const aboutUrl = win.webContents.getURL();
  await win.webContents.executeJavaScript('document.querySelector(".github-link").click()', true);
  for (let n = 0; n < 100 && opened.length < 1; n++) await delay(30);
  assert.deepEqual(opened, [profileUrl]);
  assert.equal(win.webContents.getURL(), aboutUrl);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  await win.webContents.executeJavaScript('document.querySelector(".github-link").focus()');
  win.focus();
  win.webContents.focus();
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
  for (let n = 0; n < 100 && opened.length < 2; n++) await delay(30);
  assert.deepEqual(opened, [profileUrl, profileUrl], "Enter must open the link, not close About");
  await win.webContents.executeJavaScript('Boolean(window.open("https://github.com/No-ni/ZCodium", "_blank"))', true);
  assert.deepEqual(opened, [profileUrl, profileUrl]);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  win.close();
  app.exit(0);
} catch (error) {
  console.error(error.message);
  app.exit(1);
}
})();
`.replaceAll("\\`", "`");

test(
  "isolated About renders the branded icon in dev and packaged layouts",
  {
    skip: !enabled,
    timeout: 90000,
  },
  async (t) => {
    assert.equal(await realpath(binary), binary);
    const scratch = join(root, ".tmp");
    assert.equal(await realpath(scratch), scratch);
    const directory = await mkdtemp(join(scratch, "about-icon-smoke-"));
    t.after(async () => {
      assert.equal(await realpath(directory), directory);
      assert.equal(dirname(directory), scratch);
      await rm(directory, { recursive: true });
    });
    const icon = join(root, "packages/desktop/build/icon.png");
    const appRoot = join(directory, "shell");
    const files = join(appRoot, "out/main");
    const shared = join(directory, "shared.mjs");
    await mkdir(files, { recursive: true });
    await mkdir(join(appRoot, "build"));
    await copyFile(icon, join(appRoot, "build/icon.png"));
    await writeFile(
      join(appRoot, "package.json"),
      '{"name":"isolated-about-icon","version":"99.0.0","type":"module","main":"out/main/entry.mjs"}',
    );
    await writeFile(
      shared,
      'export const DEFAULT_LOCALE="zh-CN", toZhOrEnLocale=(locale)=>locale==="zh-CN"?locale:"en-US", ZCODE_BUILD_TIME="fixture", ZCODE_COMMIT="fixture", ZCODE_ENV="production", ZCODE_VERSION="99.0.0";',
    );
    const code = await build({
      stdin: { contents: entry, resolveDir: join(root, "packages/desktop") },
      alias: { "@zcode/shared": shared },
      external: ["electron"],
      platform: "node",
      format: "esm",
      bundle: true,
      write: false,
    });
    await writeFile(join(files, "entry.mjs"), code.outputFiles[0].contents);
    for (const mode of ["development", "packaged", "missing"]) {
      await t.test(mode, async () => {
        const profile = join(directory, mode, "profile");
        const resources = join(directory, mode, "resources");
        await mkdir(profile, { recursive: true });
        await mkdir(resources);
        if (mode === "packaged") await copyFile(icon, join(resources, "icon.png"));
        const env = { ...process.env };
        for (const key of Object.keys(env)) {
          if (
            /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR)$/i.test(
              key,
            )
          )
            delete env[key];
        }
        Object.assign(env, {
          ELECTRON_ENABLE_LOGGING: "1",
          HOME: profile,
          USERPROFILE: profile,
          APPDATA: profile,
          LOCALAPPDATA: profile,
          TEMP: profile,
          TMP: profile,
          TMPDIR: profile,
          ABOUT_FIXTURE_MODE: mode,
          ABOUT_FIXTURE_PROFILE: profile,
          ABOUT_FIXTURE_RESOURCES: resources,
          ABOUT_FIXTURE_ICON: icon,
        });
        await run(
          binary,
          [
            appRoot,
            `--user-data-dir=${profile}`,
            `--disk-cache-dir=${profile}`,
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-gpu",
            "--disable-crash-reporter",
            "--host-resolver-rules=MAP * ~NOTFOUND",
          ],
          { cwd: profile, env, windowsHide: true, timeout: 20000 },
        );
      });
    }
  },
);
