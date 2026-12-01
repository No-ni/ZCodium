import { execFileSync, spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { patchNsisExtractSource } from "../../packages/desktop/scripts/patch-nsis-install-section.mjs";
import {
  WINDOWS_INSTALL_MANIFEST_NAME,
  WINDOWS_NSIS_ELEVATE_FILE,
  verifyWindowsInstallManifest,
  writeWindowsInstallManifest,
} from "../zcodium/windows-install-manifest.mjs";

const root = resolve(import.meta.dirname, "../..");
const tools = ["NSIS_SIM_MAKENSIS", "NSIS_SIM_PLUGINS", "NSIS_SIM_7Z", "NSIS_SIM_CSC"];
const manifestName = WINDOWS_INSTALL_MANIFEST_NAME;
const manifestText = "ZCodium.exe\r\nresources\\app.asar\r\n";

test("Windows payload ownership is complete with or without optional helpers", async (t) => {
  const scratch = join(root, ".tmp");
  assert.equal(await realpath(scratch), scratch);
  const work = await mkdtemp(join(scratch, "win-manifest-test-"));
  t.after(async () => {
    assert.equal(await realpath(work), work);
    assert.equal(dirname(work), scratch);
    await rm(work, { recursive: true });
  });
  const dir = join(work, "resources");
  await mkdir(dir);
  await writeFile(join(work, "ZCodium.exe"), "app");
  await writeFile(join(dir, "app.asar"), "payload");
  const manifest = join(work, manifestName);
  await assert.rejects(verifyWindowsInstallManifest(work), /missing or unreadable/);
  await writeWindowsInstallManifest(work, [WINDOWS_NSIS_ELEVATE_FILE]);
  await verifyWindowsInstallManifest(work, [WINDOWS_NSIS_ELEVATE_FILE]);
  const elevateEntry = WINDOWS_NSIS_ELEVATE_FILE.replaceAll("/", "\\");
  assert.equal(await readFile(manifest, "utf8"), manifestText + elevateEntry + "\r\n");
  await writeFile(join(dir, "cua.exe"), "optional payload");
  await assert.rejects(
    verifyWindowsInstallManifest(work, [WINDOWS_NSIS_ELEVATE_FILE]),
    /does not match/,
  );
  await writeWindowsInstallManifest(work, [WINDOWS_NSIS_ELEVATE_FILE]);
  await verifyWindowsInstallManifest(work, [WINDOWS_NSIS_ELEVATE_FILE]);
  assert.equal(
    await readFile(manifest, "utf8"),
    manifestText + "resources\\cua.exe\r\n" + elevateEntry + "\r\n",
  );
  await assert.rejects(
    writeWindowsInstallManifest(work, ["..\\outside.exe"]),
    /safe relative path/,
  );
  assert.equal((await readFile(manifest, "utf8")).includes(manifestName), false);
});

const helper = String.raw`
using System;
using System.IO;
using System.Linq;
internal class Fixture {
  public static int Main(string[] args) {
    string root = Environment.GetEnvironmentVariable("NSIS_SIM_CASE");
    if (String.IsNullOrEmpty(root)) return 99;
    if (args.Length == 0) return 99;
    string mode = args[0].StartsWith("--", StringComparison.Ordinal) ? args[0] : "stop";
    string target = Path.Combine(root, "app", "ZCodium.exe");
    string running = Path.Combine(root, "running");
    File.AppendAllText(Path.Combine(root, "steps"), mode + "\n");
    switch (mode) {
      case "--lock":
        using (File.Open(target, FileMode.Open, FileAccess.Read, FileShare.Read)) {
          Console.WriteLine("ready");
          Console.ReadLine();
        }
        return 0;
      case "--probe":
        if (File.Exists(Path.Combine(root, "probe-error"))) return 2;
        return args[1] == target && File.Exists(running) ? 3 : 0;
      case "--confirm": return File.Exists(Path.Combine(root, "decline")) ? 3 : 0;
      case "stop":
        if (args[0] != target) return 99;
        File.Delete(running);
        return 0;
      case "--verify":
        if (!args[1].StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase) ||
            !args[2].StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase)) return 98;
        if (args[2].EndsWith("app.asar", StringComparison.OrdinalIgnoreCase) &&
            File.Exists(Path.Combine(root, "mismatch"))) File.WriteAllText(args[2], "bad asar");
        return File.Exists(args[2]) && File.ReadAllBytes(args[1]).SequenceEqual(File.ReadAllBytes(args[2])) ? 0 : 2;
      default: return 99;
    }
  }
}`;

// 模拟旧卸载器返回成功；不执行真正的卸载器，也不写注册表或快捷方式。
const fixture = String.raw`
Unicode true
Name "ZCodium installer simulation"
OutFile "@@{OUT}"
InstallDir "$TEMP\simulation"
RequestExecutionLevel user
SilentInstall silent
!addincludedir "@@{INCLUDES}"
!addincludedir "@@{BUILDER_INCLUDES}"
!addplugindir /x86-unicode "@@{PLUGINS}"
!include LogicLib.nsh
!include StrContains.nsh
!define PRODUCT_NAME "simulation"
!define APP_ID "dev.zcodium.install-simulation-never-registered"
!define APP_FILENAME "ZCodium"
!define APP_EXECUTABLE_FILENAME "ZCodium.exe"
!define APP_DESCRIPTION "fixture"
!define INSTALL_REGISTRY_KEY "Software\ZCodiumInstallSimulationNeverRegistered"
!define UNINSTALL_REGISTRY_KEY "Software\ZCodiumInstallSimulationNeverRegistered"
!define isUpdated @@T1 == 0@@T
!define ZCODE_INSTALLER_IS_ELEVATED_INNER @@T1 == 0@@T
!define ZCODE_INSTALLER_PROCESS_HELPER "@@{HELPER}"
Var installMode
Var installationDir
Var appExe
Var launchLink
Var keepShortcuts
Var newStartMenuLink
Var newDesktopLink
!macro GetInQuotes OUT STR
  StrCpy @@{OUT} ""
!macroend
!include "@@{SRC}"
!define UNINSTALL_FILENAME "NeverExecUninstaller.exe"
!insertmacro customHeader
!include "@@{EXTRACT}"
LangString appCannotBeClosed 1033 "fixture copy failed"
Function .onInit
  !insertmacro preInit
FunctionEnd
Section
  ReadEnvStr $0 NSIS_SIM_CASE
  StrCmp "$0\app" "$INSTDIR" +3
    SetErrorLevel 99
    Quit
  StrCpy $installMode "current"
  StrCpy $installationDir "$INSTDIR"
  IfFileExists "$0\interactive" 0 +2
    SetSilent normal
  !insertmacro customInstallProcessPreflight
  SetSilent silent
  !insertmacro customOldUninstallPrepare
  StrCpy $R0 "0"
  !insertmacro customUnInstallCheck
  SetOutPath "$PLUGINSDIR"
  ReadEnvStr $0 NSIS_SIM_CASE
  IfFileExists "$0\missing-staged-asar" 0 FullPayload
  File /oname=payload.7z "@@{ARCHIVE_MISSING_ASAR}"
  Goto PayloadReady
  FullPayload:
  File /oname=payload.7z "@@{ARCHIVE}"
  PayloadReady:
  SetOutPath "$INSTDIR"
  !insertmacro extractUsing7za "$PLUGINSDIR\payload.7z"
  FileOpen $1 "$INSTDIR\completion" w
  FileClose $1
SectionEnd
`
  .replaceAll("@@{", "${")
  .replaceAll("@@T", "`");

test(
  "patched NSIS executes with isolated payload and fault injection",
  {
    skip: process.platform !== "win32" || !tools.every((key) => process.env[key]),
    timeout: 90000,
  },
  async (t) => {
    const scratchRoot = join(root, ".tmp");
    assert.equal(await realpath(scratchRoot), scratchRoot);
    const work = await mkdtemp(join(scratchRoot, "nsis-install-sim-"));
    t.after(async () => {
      assert.equal(await realpath(work), work);
      assert.equal(dirname(work), scratchRoot);
      await rm(work, { recursive: true });
    });
    const env = { ...process.env, TEMP: work, TMP: work, TMPDIR: work };
    const runTool = (exe, args, cwd = work) =>
      execFileSync(exe, args, { cwd, env, windowsHide: true, encoding: "utf8" });
    await t.test("locked makensis /WX rejects the old install template but compiles both fixed branches", async () => {
      const installer = await readFile(join(root, "packages/desktop/build/installer.nsh"), "utf8");
      const hook = installer.match(/^!ifndef BUILD_UNINSTALLER\r?\n(?:.*\r?\n)*?^!endif\s*$/mu);
      assert(hook?.[0].includes("!macro customCheckAppRunning"));
      const include = join(root, "node_modules/app-builder-lib/templates/nsis/include");
      const entry = join(work, "process-hook-check.nsi");
      const out = join(work, "process-hook-check.exe");
      const compile = async (header, section) => {
        await writeFile(entry, [
          "Unicode true", 'Name "ZCodium template check"', `OutFile "${out}"`,
          "RequestExecutionLevel user", `!addincludedir "${include}"`, header,
          '!include "allowOnlyOneInstallerInstance.nsh"', section,
        ].join("\n"));
        return spawnSync(env.NSIS_SIM_MAKENSIS, ["/WX", "/V3", "/INPUTCHARSET", "UTF8", entry],
          { cwd: work, env, windowsHide: true, encoding: "utf8" });
      };
      const install = 'Section\nDetailPrint "fixture"\nSectionEnd';
      const before = await compile("", install);
      assert.notEqual(before.status, 0);
      assert.match(before.stdout + before.stderr, /warning 6010: install function "_GetProcessInfo"/u);
      const after = await compile(hook[0], install);
      assert.equal(after.status, 0, after.stdout + after.stderr);
      const uninstall = await compile(`!define BUILD_UNINSTALLER\n${hook[0]}`, [
        "Section", 'WriteUninstaller "$TEMP\\unused-fixture.exe"', "SectionEnd",
        'Section "Uninstall"', "${GetProcessInfo} 0 $pid $1 $2 $3 $4", "SectionEnd",
      ].join("\n"));
      assert.equal(uninstall.status, 0, uninstall.stdout + uninstall.stderr);
    });
    const helperPath = join(work, "fixture-helper.exe");
    const helperSource = join(work, "fixture-helper.cs");
    await writeFile(helperSource, helper);
    runTool(env.NSIS_SIM_CSC, ["/nologo", "/target:exe", `/out:${helperPath}`, helperSource]);

    const payload = join(work, "payload");
    const archive = join(work, "payload.7z");
    const incompleteArchive = join(work, "no-asar.7z");
    await mkdir(join(payload, "resources"), { recursive: true });
    await writeFile(join(payload, "ZCodium.exe"), "new exe");
    await writeFile(join(payload, "resources", "app.asar"), "new asar");
    runTool(env.NSIS_SIM_7Z, ["a", "-t7z", archive, "ZCodium.exe", "resources"], payload);

    runTool(env.NSIS_SIM_7Z, ["a", "-t7z", incompleteArchive, "ZCodium.exe"], payload);

    const builder = join(root, "node_modules/app-builder-lib/templates/nsis/include");
    const extract = join(work, "verified-extract.nsh");
    const patched = patchNsisExtractSource(
      await readFile(join(builder, "extractAppPackage.nsh"), "utf8"),
    );
    const copy = '    CopyFiles /SILENT "$PLUGINSDIR\\7z-out\\*" $OUTDIR';
    assert(patched.includes(copy));
    // 模拟第一次复制失败，目标进程趁重试间隔启动；第二次不得写入新版文件。
    await writeFile(
      extract,
      patched.replace(
        copy,
        String.raw`
    ReadEnvStr $9 NSIS_SIM_CASE
    IfFileExists "$9\restart-on-copy" 0 SimulatedCopy
    Delete "$9\restart-on-copy"
    FileOpen $8 "$9\running" w
    FileClose $8
    SetErrors
    Goto SimulatedCopyResult
    SimulatedCopy:
` +
          copy +
          "\n    SimulatedCopyResult:",
      ),
    );
    const entry = join(work, "fixture.nsi");
    const executable = join(work, "fixture.exe");
    await writeFile(entry, fixture);
    runTool(env.NSIS_SIM_MAKENSIS, [
      "/V1",
      "/INPUTCHARSET",
      "UTF8",
      `/DOUT=${executable}`,
      `/DHELPER=${helperPath}`,
      `/DINCLUDES=${join(dirname(env.NSIS_SIM_MAKENSIS), "Include")}`,
      `/DBUILDER_INCLUDES=${builder}`,
      `/DPLUGINS=${env.NSIS_SIM_PLUGINS}`,
      `/DSRC=${join(root, "packages/desktop/build/installer.nsh")}`,
      `/DEXTRACT=${extract}`,
      `/DARCHIVE=${archive}`,
      `/DARCHIVE_MISSING_ASAR=${incompleteArchive}`,
      entry,
    ]);

    for (const item of [
      { name: "fresh install", fresh: true, status: 0 },
      { name: "closed old app", status: 0 },
      { name: "process status unknown fails closed", probeError: true, status: 2 },
      { name: "missing staged ASAR cannot write the new executable", missingAsar: true, status: 2 },
      {
        name: "cancel preserves both files",
        active: true,
        interactive: true,
        decline: true,
        status: 2,
      },
      { name: "confirmed force stop before copies", active: true, interactive: true, status: 0 },
      { name: "silent running app fails without force stop", active: true, status: 2 },
      { name: "failed verification restores both old files", mismatch: true, status: 2 },
      { name: "Windows file lock fails without false completion", locked: true, status: 2 },
      {
        name: "application restart during copy retry prevents further writes",
        restart: true,
        status: 2,
      },
    ]) {
      await t.test(item.name, async () => {
        const workCase = await mkdtemp(join(work, "case-"));
        const app = join(workCase, "app");
        assert.equal(basename(executable), "fixture.exe");
        await mkdir(join(app, "resources"), { recursive: true });
        await writeFile(join(app, "unrelated.txt"), "preserved");
        if (!item.fresh) {
          await writeFile(
            join(app, ".zcode-install-manifest"),
            "ZCodium.exe\r\nresources\\app.asar\r\n",
          );
          await writeFile(join(app, "ZCodium.exe"), "old exe");
          await writeFile(join(app, "resources", "app.asar"), "old asar");
        }
        for (const [enabled, name] of [
          [item.active, "running"],
          [item.decline, "decline"],
          [item.interactive, "interactive"],
          [item.mismatch, "mismatch"],
          [item.restart, "restart-on-copy"],
          [item.probeError, "probe-error"],
          [item.missingAsar, "missing-staged-asar"],
        ]) {
          if (enabled) await writeFile(join(workCase, name), "");
        }
        const caseEnv = {
          ...env,
          TEMP: workCase,
          TMP: workCase,
          TMPDIR: workCase,
          NSIS_SIM_CASE: workCase,
        };
        let lock;
        try {
          if (item.locked) {
            lock = spawn(helperPath, ["--lock"], {
              env: caseEnv,
              cwd: workCase,
              windowsHide: true,
            });
            const ready = await Promise.race([
              once(lock.stdout, "data").then(([chunk]) => chunk),
              once(lock, "exit").then(([code]) => {
                throw new Error(`fixture lock helper exited early: ${code}`);
              }),
            ]);
            assert.match(ready.toString(), /ready/);
          }
          const result = spawnSync(executable, [`/D=${app}`], {
            cwd: workCase,
            env: caseEnv,
            windowsHide: true,
            timeout: 18000,
          });
          assert.ifError(result.error);
          const stages = await readFile(join(workCase, "ZCode-installer.log"), "utf8");
          const steps = await readFile(join(workCase, "steps"), "utf8");
          assert.equal(result.status, item.status, stages);
          assert.equal(existsSync(join(app, "completion")), item.status === 0, stages);
          assert.equal(await readFile(join(app, "unrelated.txt"), "utf8"), "preserved");
          assert.equal(
            await readFile(join(app, "ZCodium.exe"), "utf8"),
            item.status === 0 ? "new exe" : "old exe",
            stages,
          );
          assert.equal(
            await readFile(join(app, "resources", "app.asar"), "utf8"),
            item.status === 0 ? "new asar" : "old asar",
            stages,
          );
          if (item.interactive) assert.match(steps, /--confirm/);
          if (item.status === 0 && item.active) assert.match(steps, /--confirm\nstop\n/);
          if (item.active && item.status !== 0) assert.doesNotMatch(steps, /(?:stop|--verify)/);
          if (item.probeError || item.missingAsar) assert.doesNotMatch(steps, /(?:stop|--verify)/);
          if (item.mismatch) assert.match(stages, /previous-files-recovery failed=0/);
          if (item.locked || item.restart) assert.doesNotMatch(stages, /installed-files-verified/);
          if (item.restart) {
            assert.doesNotMatch(steps, /(?:stop|--verify)/);
            assert.match(stages, /previous-files-recovery-deferred/);
            assert.doesNotMatch(stages, /previous-files-recovery failed=/);
          }
        } finally {
          if (lock && lock.exitCode === null) {
            const exited = once(lock, "exit");
            lock.stdin.end("release\n");
            await exited;
          }
        }
      });
    }
  },
);
