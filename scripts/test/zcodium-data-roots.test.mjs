import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
const descriptionKey = "settings.dataBaseDirDescription";

async function readUiMessage(locale, key = descriptionKey) {
  const base = `packages/ui/src/i18n/locales/${locale}`;
  try {
    const source = await read(`${base}.ts`);
    const line = source.split(`"${key}":`)[1]?.trimStart();
    return line?.match(/^"([^"\n]*)"/u)?.[1];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return JSON.parse(await read(`${base}.messages.json`))[key];
  }
}

async function readSupportedLocales() {
  const protocol = await read("packages/shared/src/protocol.ts");
  const values = protocol.match(/SUPPORTED_LOCALES\s*=\s*(\[[^\]]+\])/u)?.[1];
  assert.ok(values, "SUPPORTED_LOCALES");
  return JSON.parse(values.replace(/,\s*\]$/u, "]"));
}

test("每个已支持的界面语言都说明自有固定应用数据后缀", async () => {
  const resolver = await read("packages/services/src/paths.ts");
  const root = resolver.match(/function getZCodeDataRootDir\(\)[^}]*?join\(getDataBaseDir\(\), "([^"]+)"\)/u)?.[1];
  const subdir = resolver.match(/function getAppConfigDir\(\)[^}]*?join\(getZCodeDataRootDir\(\), "([^"]+)"\)/u)?.[1];
  assert.equal([root, subdir].join("/"), ".zcodium/v2", "App 数据落点必须使用登记的固定后缀");
  for (const locale of await readSupportedLocales()) {
    const description = await readUiMessage(locale);
    assert.ok(description?.includes([root, subdir].join("/")), locale);
    assert.ok(!description.includes(".zcode/v2"), locale);
    assert.match(description, /\bCLI\b/u, locale);
  }
});

test("当前 CLI 浏览器登录态的默认路径在帮助与规格中一致", async () => {
  for (const file of [
    "apps/zcode-cli/packages/i18n/src/locales/en-US.ts",
    "apps/zcode-cli/packages/i18n/src/locales/zh-CN.ts",
    "apps/zcode-cli/docs/usage/02-cli-reference.md",
    "docs/browser-use/2026-11-17-cli-browser-state-spec.md",
  ]) {
    const source = await read(file);
    assert.ok(source.includes(".zcodium/cli/browser-state.json"), file);
    assert.ok(!source.includes(".zcode/cli/browser-state.json"), file);
  }
});

test("旧卸载器的递归保护同时识别自有和旧品牌数据目录", async () => {
  const installer = await read("packages/desktop/build/installer.nsh");
  const scan = installer.match(/Function ZCodeFindNestedDataDir\b([\s\S]*?)FunctionEnd/u)?.[1];
  assert.ok(scan);
  assert.ok(scan.includes('IfFileExists "$R9\\.zcodium\\*.*"'));
  assert.ok(scan.includes('IfFileExists "$R9\\.zcode\\*.*"'));
  assert.ok(scan.includes("Call ZCodeFindNestedDataDir"));
});

test("远端配置同步提示不假定目标设备的用户目录", async () => {
  for (const locale of await readSupportedLocales()) {
    for (const key of ["remoteSync.empty.description", "remoteSync.blocked.externalDirectory"]) {
      const description = (await readUiMessage(locale, key)) ?? (await readUiMessage("en-US", key));
      assert.ok(description, locale);
      assert.doesNotMatch(description, /~\/\.zcod(?:ium|e)\b/u, locale);
    }
  }
});

test("工作流路径预览区分项目兼容根和 CLI 全局根", async () => {
  const { savedWorkflowPathPreview } =
    await import("../../packages/ui/src/components/workflow-timeline/workflowRunSave.ts");
  const contracts = await read("apps/zcode-cli/packages/contracts/src/tools/saved-workflow.ts");
  for (const [scope, prefix] of [
    ["project", ""],
    ["global", "~/"],
  ]) {
    const owner = contracts.match(
      new RegExp(`SAVED_WORKFLOW_${scope.toUpperCase()}_DIR = "([^"]+)"`, "u"),
    )?.[1];
    assert.ok(owner, scope);
    assert.equal(savedWorkflowPathPreview(scope, "audit"), `${prefix}${owner}/audit.dwf.ts`);
  }
});

test("开发和诊断工具默认定位自有目录，不回退旧品牌缓存", async () => {
  const doctor = await read("scripts/doctor-macos-release-app.sh");
  assert.match(doctor, /\/Applications\/ZCodium\.app/u);
  assert.match(doctor, /\.zcodium/u);
  assert.doesNotMatch(doctor, /\.zcode\b/u);
  const cua = await read("apps/zcode-cli/packages/zcode-cua-plugin/scripts/sync-cache.mjs");
  assert.match(cua, /\.zcodium\/cli\/plugins\/cache\//u);
  assert.doesNotMatch(cua, /\.zcode\/cli\/plugins/u);
});

test("技能路径兜底识别当前用户目录与兼容项目目录", async () => {
  const { resolveSkillSourceType } = await import("../../packages/ui/src/lib/skillSourceFilter.ts");
  for (const path of [
    "/home/example/.zcodium/skills/demo/SKILL.md",
    String.raw`C:\Users\example\.ZCodium\cli\plugins\cache\demo\SKILL.md`,
    "/work/project/.zcode/skills/demo/SKILL.md",
  ]) {
    assert.equal(resolveSkillSourceType(path), "glm");
  }
  assert.equal(
    resolveSkillSourceType("/home/example/.zcodium-old/skills/demo/SKILL.md"),
    "unknown",
  );
});

test("内置 /init 提示只禁止写入实际用户指令文件，保留项目发现路径", async () => {
  const source = await read("apps/zcode-cli/packages/bootstrap/src/builtin-prompt-command.ts");
  assert.match(source, /Do not write ~\/\.zcodium\/AGENTS\.md/u);
  assert.doesNotMatch(source, /~\/\.zcode\/AGENTS\.md/u);
  assert.ok(source.includes(".zcode/AGENTS.md or .agents/AGENTS.md"));
});

test("桌面共用本机夹具不绕过 runner 的隔离根", async () => {
  for (const name of [
    "provider-readiness-history-fixture.ts",
    "session-history-first-fixture.ts",
    "task-list-row-authority-fixture.ts",
    "extension-host-views.ts",
  ]) {
    const fixture = await read(`packages/desktop/test/e2e/helpers/${name}`);
    assert.match(fixture, /resolveE2EStorageRoot\(|getE2EAppDataPaths\(\)\.storageRoot/u, name);
    assert.doesNotMatch(fixture, /"\.zcode"\s*,\s*"(?:cli|v2)"|"\.zcode\/(?:cli|v2)\b/u, name);
  }
});

const CURRENT_PATH_SCOPE = [
  "packages/*/src/**",
  "apps/zcode-cli/packages/*/src/**",
  "apps/dev-docs/src/**",
  "packages/desktop/scripts/**",
  "packages/desktop/wdio.conf.ts",
  "packages/desktop/test/e2e/**",
  "scripts/dev*/**",
  "scripts/dev-*.mjs",
  "scripts/doctor-*.sh",
  "apps/zcode-cli/docs/usage/**",
  "apps/zcode-cli/docs/design/v2/**",
  "docs/specs/zcodium/network-and-storage.md",
  "docs/settings-directory-sources.md",
  "docs/automation-edit-status.md",
  "docs/browser-use/2026-11-17-cli-browser-state-spec.md",
  "docs/claude-code-marketplace-plugin-compat.md",
  "docs/claude-marketplace-triplet-plugin-compat.md",
  "docs/external-agent-commands-import.md",
  "docs/external-agent-mcp-import.md",
  "docs/external-agent-plugins-import.md",
  "docs/plugin-cdn-zip-source.md",
  "docs/runtime-tools/mcp-status-list-control-plane.md",
  "docs/security/deep-link-project-trust-boundary.md",
  "docs/task/task-sqlite-index.md",
  "docs/testing/conversation-session-automatic-e2e-ci.md",
  "docs/testing/conversation-session-goal-manual-review-e2e.md",
  "docs/testing/workspace-hook-trust-manual-acceptance.md",
  "docs/ui/settings-command-source-filter.md",
  "docs/ui/settings-personalization.md",
  "docs/web-remote-control/mobile-log-channel.md",
  "docs/workflow-debugger.md",
  "docs/workspace-hook-trust-user-guide.md",
  "docs/desktop/configurable-data-directory.md",
];

const privateSubdir = "(?:v2|cli|workspace|security|feedback|export-log(?:-stage)?|computer-use|backup)";
const userSubdir = "(?:AGENTS\\.md|skills|commands|agents|plugins|workflows)";
const e2eRoot = "packages/desktop/test/e2e/";
const pathEnd = "(?=$|[^\\w.-])";
const oldPrivateRoot = new RegExp(
  "\\.zcode(?:[/\\\\]+" + privateSubdir + pathEnd + "|[\"']\\s*,\\s*[\"']" + privateSubdir + "[\"'])",
  "giu",
);
const oldHomePathCall = new RegExp(
  "\\b(?:join|resolve)\\(\\s*(?:home(?:Dir|Directory)?|testHome|e2eHomeDir|homedir\\(\\)|process\\.env\\.HOME|getE2EAppDataPaths\\(\\)\\.homeDir)\\s*,\\s*[\"']\\.zcode[\"']\\s*,\\s*[\"']" + userSubdir + "[\"']",
  "giu",
);
const oldUserRoot = new RegExp(
  "(?:~|\\$HOME|\\$\\{HOME\\}|%USERPROFILE%|<home>|\\{home\\})[/\\\\]+\\.zcode[/\\\\]+" + userSubdir + pathEnd,
  "giu",
);

function isOwnedPathReferenceAllowed(file, line) {
  // 不给目录整段豁免：这些行只读旧库、使用旧行值或保护旧安装数据。
  if (file === "apps/zcode-cli/packages/restore-legacy-sessions-plugin/skills/restore-legacy-sessions/scripts/scan-legacy-sessions.mjs") {
    return /defaultLegacyDir\s*=/.test(line);
  }
  if (file === "packages/services/src/project-storage/default-workspace/migration.ts") {
    return /GLOB '\*\/\.zcode\/workspace\/default'/.test(line);
  }
  if (file === "packages/services/src/project-storage/migrate-projects.ts") {
    return /NOT GLOB '\*\/\.zcode\/workspace\/\*'/.test(line);
  }
  if (file === e2eRoot + "helpers/project-upgrade-order-fixture.ts" ||
      file === e2eRoot + "conversation-session/projects/conversation-session-project-upgrade-order.test.ts") {
    return /defaultPath\s*=|workspace_path:/.test(line) && /\.zcode["/].*workspace/.test(line);
  }
  if (file === e2eRoot + "helpers/live-bigmodel-profile.ts") {
    return /resolve\(sourceHome,/.test(line); // 显式的旧版只读来源，不是目标 profile。
  }
  if (file === "apps/zcode-cli/docs/usage/13-automation.md") {
    return /本次运行中位于隔离数据目录/.test(line); // 历史运行证据。
  }
  return false;
}

function findOwnedPathReferences(file, source) {
  if (!file.endsWith(".md")) {
    // 用空白填充整行注释以保留文件行号和跨行路径参数。
    source = source.replace(/^\s*(?:\/\/|\/\*|\*(?:\s|\/)).*$/gmu, (line) => line.replace(/[^\n\r]/gu, " "));
  }
  const positions = new Set();
  for (const re of [oldPrivateRoot, oldUserRoot, oldHomePathCall]) {
    for (const match of source.matchAll(re)) {
      const start = source.lastIndexOf("\n", match.index - 1) + 1;
      const end = source.indexOf("\n", match.index + match[0].length);
      const line = source.slice(start, end === -1 ? undefined : end);
      if (isOwnedPathReferenceAllowed(file, line)) continue;
      positions.add(source.slice(0, start).split("\n").length);
    }
  }
  return [...positions];
}

function isCurrentPathSurface(file) {
  if (!/\.(?:[cm]?[jt]sx?|json|md|sh)$/u.test(file)) return false;
  if (/\.(?:test|spec)\.[^/]+$/u.test(file) && !file.startsWith("packages/desktop/test/e2e/")) return false;
  if (file.startsWith("apps/zcode-cli/docs/design/v2/") && file.endsWith("-todo.md")) return false;
  if (file.startsWith(e2eRoot)) {
    // 外部 SSH/WSL/Docker 专用 case 与录制夹具不以本机数据根作为协议。
    if (file === e2eRoot + "conversation-session/remote/navigation/conversation-session-remote-project-policy.test.ts") return true;
    if (/\/(?:fixtures|remote)\//u.test(file) || /\/helpers\/(?:remote-|ssh-remote-)/u.test(file)) return false;
    if (file.endsWith("/conversation-session-plugin-remote-explicit-sync-workspace.test.ts")) return false;
  }
  return true;
}

test("存储根门禁区分旧本机路径、项目目录和远端协议", () => {
  const synthetic = [
    'join(home, ".zcode",',
    '  "cli", "config.json")',
    'const root = "C:\\\\Example\\\\.zcode\\\\v2";',
    'const instructions = "~/.zcode/AGENTS.md";',
    'const project = "<workspace>/.zcode/config.json";',
    'const remote = "$HOME/.zcode/server";',
    'const current = "~/.zcodium/cli/config.json";',
    'join(workspace, ".zcode", "skills")',
    'join(home, ".zcode", "skills")',
  ].join("\n");
  assert.deepEqual(findOwnedPathReferences("example.ts", synthetic), [1, 3, 4, 9]);
});

test("当前产品入口、常用工具和本机夹具不可引用旧数据根", async (t) => {
  const checkout = await realpath(new URL("../../", import.meta.url));
  const { stdout } = await promisify(execFile)(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...CURRENT_PATH_SCOPE],
    { cwd: checkout, maxBuffer: 2 ** 24 },
  );
  const files = [...new Set(stdout.split("\0").filter(isCurrentPathSurface))].sort();
  assert.ok(files.includes("packages/services/src/paths.ts"), "missing checkout data owners");
  assert.ok(files.includes("packages/ui/src/i18n/locales/zh-CN.ts"), "missing checkout locale files");
  const violations = [];
  for (const file of files) {
    const filename = join(checkout, file);
    try {
      const resolved = await realpath(filename);
      const fromCheckout = relative(checkout, resolved);
      assert.ok(!isAbsolute(fromCheckout) && !/^\.\.(?:[\\/]|$)/u.test(fromCheckout), file);
      for (const line of findOwnedPathReferences(file, await readFile(resolved, "utf8"))) {
        violations.push(file + ":" + line);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error; // 已在工作树删除的索引条目。
    }
  }
  t.diagnostic("扫描活跃路径表面文件：" + files.length);
  assert.equal(violations.length, 0, "旧数据路径候选：\n" + violations.join("\n"));
});
