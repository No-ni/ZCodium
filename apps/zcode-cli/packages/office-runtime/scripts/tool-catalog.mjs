// 从仓库内 office-runtime 工具定义生成四个官方文档插件的静态工具目录。
//
// 约束：
// - 只读当前插件包与 office-runtime 源码，不启动外部 server、不读用户插件缓存/profile。
// - 通过 in-memory MCP transport 调 tools/list，得到与 live server 完全一致的 JSON Schema；
//   这不是"真实服务"，不拉起进程、不监听端口、不写用户目录。
// - 输出插件根目录的 tool-catalog.json；加载器会校验 plugin/version/server 与工具摘要，
//   版本不匹配时保持 eager，绝不猜造工具。
import { build } from "esbuild";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const officeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = resolve(process.cwd());
const check = process.argv.includes("--check");
// 只允许在仓库 packages/*-plugin 源目录生成；拒绝把 cwd 指到真实用户插件缓存
// 或其他位置，避免误写 ~/.zcodium。
if (
  dirname(target) !== resolve(officeRoot, "..") ||
  !target.split(/[\\/]/).at(-1)?.endsWith("-plugin")
)
  throw new Error(`${target}: tool catalog must be generated from an in-repo *-plugin package`);
const plugin = JSON.parse(await readFile(join(target, ".zcode-plugin", "plugin.json"), "utf8"));
const pkg = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
if (
  !plugin.name ||
  !plugin.version ||
  plugin.name !== pkg.name?.split("/").pop()?.replace(/-plugin$/, "")
) {
  throw new Error(`${target}: plugin.json name/version must match package name`);
}
const profile = {
  name: plugin.name,
  version: plugin.version,
  title: pkg.office?.title,
  kinds: pkg.office?.kinds,
};
if (
  typeof profile.title?.en !== "string" ||
  typeof profile.title?.["zh-CN"] !== "string" ||
  !Array.isArray(profile.kinds) ||
  profile.kinds.length === 0
)
  throw new Error(`${target}/package.json: "office" needs title.en, title.zh-CN and kinds`);

// 每个进程独立临时目录：四个插件的 catalog/catalog:check 可能被 pnpm 并行拉起，
// 共用一个目录会互相删除对方的 bundle。目录仍限定在工作树 packages/office-runtime 下。
const tempDir = await mkdtemp(join(officeRoot, ".tool-catalog-tmp-"));
const tempFile = join(tempDir, `${profile.name}.mjs`);

// 与 build.mjs 相同的 profile 替换：生成物描述的是这个插件，而不是默认的全格式测试 profile。
const officeProfile = {
  name: "office-profile",
  setup(builder) {
    builder.onLoad({ filter: /[\\/]src[\\/]profile\.ts$/ }, () => ({
      contents: `export const PROFILE = ${JSON.stringify(profile)};`,
      loader: "ts",
    }));
  },
};

const bundled = await build({
  stdin: {
    contents: `
import { createOfficeServer } from "#office/adapters/server.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

export async function listTools() {
  const server = createOfficeServer({
    owner: { session() { return {}; } },
    assetRoot: ${JSON.stringify(join(target, "dist", "ui"))},
    importer: {},
  });
  const registered = server._registeredTools;
  const client = new Client({ name: "tool-catalog", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const { tools } = await client.listTools();
    return tools.map((tool) => ({
      ...tool,
      ...(registered[tool.name]?._meta ? { _meta: registered[tool.name]._meta } : {}),
    }));
  } finally {
    await client.close();
  }
}
`,
    resolveDir: officeRoot,
    sourcefile: "tool-catalog-entry.ts",
  },
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node24",
  plugins: [officeProfile],
  write: false,
  logLevel: "silent",
}).catch(async (error) => {
  // build 失败也要清掉本次唯一临时目录，不能在仓库里留下半成品。
  await rm(tempDir, { recursive: true, force: true });
  throw error;
});

let tools;
try {
  await writeFile(tempFile, bundled.outputFiles[0].text);
  const module = await import(`${pathToFileURL(tempFile).href}?v=${Date.now()}`);
  tools = await module.listTools();
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

const catalog = {
  plugin: profile.name,
  version: profile.version,
  server: plugin.mcpServers?.[profile.name] ? profile.name : undefined,
  tools,
};
if (!catalog.server)
  throw new Error(`${target}: plugin.json must declare mcpServers.${profile.name}`);
const output = `${JSON.stringify(catalog, null, 2)}\n`;
const outputPath = join(target, "tool-catalog.json");
if (check) {
  const current = await readFile(outputPath, "utf8").catch(() => "");
  if (current !== output) {
    process.stderr.write(
      `${outputPath} is stale; run "pnpm --dir ${target} catalog" to regenerate.\n`,
    );
    process.exitCode = 1;
  }
} else {
  await writeFile(outputPath, output);
  process.stdout.write(`Wrote ${outputPath} (${tools.length} tools)\n`);
}
