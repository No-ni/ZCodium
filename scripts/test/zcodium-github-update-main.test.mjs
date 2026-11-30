import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { resolve, join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// 运行真实 Electron Main + electron-updater 的检查/事件；网络和下载使用替身，校验真实下载文件和系统隔离标记，不运行安装器。
const smokeSource = String.raw`
import assert from 'node:assert/strict';
import { app, ipcMain, shell } from 'electron';
import pkg from 'electron-updater';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { initAutoUpdater, getAutoUpdaterState, downloadAvailableUpdate, cancelDownloadingUpdate, refreshAutoUpdaterReleaseChannel, applyGitHubAutoDownloadPreference } from './src/main/autoUpdater.ts';
import { GitHubManualFileUpdater } from './src/main/github-release-check/provider.ts';
import { PlatformChannels } from '@zcode/shared';
(async () => {
const mode = process.env.FIXTURE_MODE;
const profile = join(FIXTURE_DIR, mode);
app.setPath('userData', join(profile, 'user'));
app.setPath('sessionData', join(profile, 'session'));
app.setAppLogsPath(join(profile, 'logs'));
Object.defineProperty(app, 'isPackaged', { value: true });
const version = '99.9.9';
const asset = { version, platform: 'win', arch: process.arch, name: 'ZCodium-'+version+'-win-'+process.arch+'.exe', size: 8, sha512: createHash('sha512').update('FAKE-PKG').digest('base64') };
const file = join(profile,asset.name);
let requests = [];
let starts = 0;
let installs = 0;
let reveal;
const revealed = [];
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (name, listener) => { if (name === PlatformChannels.QuitAndInstallUpdate) reveal = listener; handle(name, listener); };
shell.showItemInFolder = (path) => { revealed.push(path); };
shell.openPath = () => { assert.fail("must never open the downloaded file"); };
let preference = mode === 'auto';
const { autoUpdater } = pkg;
await app.whenReady();
autoUpdater.netSession.fetch = async (url, init) => {
 requests.push(url);
 assert.equal(init.credentials,'omit');
 if(url.endsWith('/releases/latest')) {
  assert.equal(init.redirect,'error');
  return Response.json({draft:false,prerelease:false,tag_name:'v'+version,name:'Synthetic release',body:'## Changes',assets:[{name:asset.name,size:asset.size,state:'uploaded'},{name:asset.name.replace(/exe$/,'update.json'),size:200,state:'uploaded'}]});
 }
 assert.match(url,/update\.json$/);
 return Response.json(asset);
};
GitHubManualFileUpdater.prototype.quitAndInstall = () => { installs++; };
GitHubManualFileUpdater.prototype.downloadUpdate = async function(token) {
 starts++;
 this.emit('download-progress',{percent:50,transferred:4,total:8,bytesPerSecond:50});
 if (mode === 'manual' && starts === 1) {
  return new Promise((_, reject) => token.onCancel(() => reject(new Error('cancelled'))));
 }
 const bad = mode === 'manual' && starts === 2;
 await writeFile(file, bad ? 'BAD--PKG' : 'FAKE-PKG');
 this.emit('update-downloaded',{version,downloadedFile:file});
 return [file];
};
async function until(test) {
 for(let i=0;i<300;i++){if(test(getAutoUpdaterState())) return; await wait(10);}
 assert.fail('did not reach expected phase: '+getAutoUpdaterState().kind);
}
await initAutoUpdater({ settingService: {get:async () => ({autoDownloadAndInstallUpdates:preference,receivePreviewUpdates:true,skippedElectronUpdateVersions:{}}),update:async()=>{}} });
if (mode === 'manual') {
 await until(s=>s.kind==='update-available');
 await wait(50);
 const offer=getAutoUpdaterState();
 assert.equal(offer.releaseNotes.markdown,'## Changes');
 assert.equal(offer.githubRelease.delivery,'manual-file');
 assert.equal(offer.channel,'stable');
 assert.equal(starts,0);
 refreshAutoUpdaterReleaseChannel(true);
 assert.equal(requests.length,2);
 assert.equal(downloadAvailableUpdate(),true);
 await until(s=>s.kind==='download-progress');
 cancelDownloadingUpdate();
 await until(s=>s.kind==='update-available');
 await wait(50);
 assert.equal(downloadAvailableUpdate(),true);
 await until(s=>s.kind==='update-available'&&s.downloadFailed===true);
 await wait(50);
 preference=true;
 applyGitHubAutoDownloadPreference(true);
 assert.equal(starts,2);
 assert.equal(downloadAvailableUpdate(),true);
}
await until(s=>s.kind==='update-downloaded');
assert.equal(revealed.length,0);
assert.match(await readFile(file+':Zone.Identifier','utf8'), /ZoneId=3/);
assert.equal(typeof reveal,'function');
await reveal();
assert.deepEqual(revealed,[file]);
await writeFile(file,'BAD--PKG');
await assert.rejects(reveal());
assert.deepEqual(revealed,[file]);
assert.equal(installs,0);
assert.equal(starts,mode==='auto'?1:3);
assert.equal(requests.length,2);
process.stdout.write('fixture-ok ' + mode + '\n');
app.exit(0);
})().catch(error => { process.stderr.write(String(error.stack || error)); app.exit(1); });
`;

const root = fileURLToPath(new URL("../../", import.meta.url));
const isolatedBase = resolve(root, ".zcodium-validation") + sep;
const validation = process.env.ZCODIUM_VALIDATION_DIR;

test(
  "isolated Windows Main: stable startup offer, staged download, integrity retry, auto-download and reveal only",
  {
    skip:
      process.platform !== "win32" || !validation
        ? "requires Windows and a workspace-local ZCODIUM_VALIDATION_DIR"
        : false,
    timeout: 70_000,
  },
  async () => {
    const location = resolve(validation);
    assert(location.startsWith(isolatedBase) && (await realpath(location)) === location);
    for (const key of ["TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USERPROFILE"]) {
      const path = resolve(process.env[key] ?? "");
      assert(
        path.startsWith(isolatedBase) && (await realpath(path)) === path,
        key + " must be inside the isolated workspace",
      );
    }
    const fixture = await mkdtemp(join(location, "github-update-main-"));
    const entry = join(fixture, "main.mjs");
    await writeFile(
      join(fixture, "package.json"),
      JSON.stringify({
        name: "isolated-update-fixture",
        version: "4.1.0",
        type: "module",
        main: "main.mjs",
      }),
    );
    for (const mode of ["manual", "auto"]) {
      for (const key of ["user", "session", "logs"])
        await mkdir(join(fixture, mode, key), { recursive: true });
    }
    const bundle = await build({
      stdin: { contents: smokeSource, resolveDir: join(root, "packages", "desktop"), loader: "ts" },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "esm",
      write: false,
      external: ["electron", "electron-updater", "semver"],
      alias: { "@zcode/shared": join(root, "packages", "shared", "src", "index.ts") },
      define: {
        FIXTURE_DIR: JSON.stringify(fixture),
        __ZCODE_ENV__: '"production"',
        __ZCODE_PRODUCT_FLAVOR__: '"production"',
        __ZCODIUM_UPDATE_ORIGIN__: '""',
      },
      plugins: [
        {
          name: "isolated-update-fixture",
          setup(api) {
            api.onResolve({ filter: /\.\/logger\.js$|powershell-command\.mjs$/ }, (args) =>
              args.importer.endsWith("autoUpdater.ts")
                ? { path: args.path, namespace: "fixture" }
                : undefined,
            );
            api.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
              contents: args.path.includes("logger")
                ? "export const logger={info(){},warn(){},error(){}};"
                : "export async function verifyWindowsAuthenticodeSignature(){return null;}",
            }));
          },
        },
      ],
      banner: {
        js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);',
      },
    });
    await writeFile(entry, bundle.outputFiles[0].text);
    const executable = join(root, "node_modules", "electron", "dist", "electron.exe");
    assert.equal(await realpath(executable), executable);
    for (const mode of ["manual", "auto"]) {
      const env = { ...process.env, FIXTURE_MODE: mode, ELECTRON_ENABLE_LOGGING: "1" };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      const child = spawn(
        executable,
        [
          fixture,
          "--disable-background-networking",
          "--disable-component-update",
          "--disable-crash-reporter",
          "--host-resolver-rules=MAP * ~NOTFOUND",
        ],
        {
          cwd: fixture,
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        output += chunk.toString();
      });
      const status = await new Promise((done, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error("fixture timed out: " + mode));
        }, 25_000);
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          done(code);
        });
      });
      assert.equal(status, 0, output);
      assert.match(output, new RegExp("fixture-ok " + mode));
    }
  },
);
