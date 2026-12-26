# MCP Minimal Integration

## Goal

Add a minimal Model Context Protocol integration that lets configured MCP servers expose tools to the agent loop. The first version is intentionally narrow:

- Transports: `stdio`, `http`, and `sse`.
- Model-facing tool names: `mcp__<server>__<tool>`.
- Runtime entry: tools are discovered before the first context build in a session.
- UI entry: `/mcp` shows server status and can connect or disconnect a configured server.

Prompts, resources, OAuth, server tool-list change notifications, and MCP server hosting are out of scope for this first version.

## Layering

MCP crosses process and network boundaries, so it is an adapter concern.

- `contracts`: defines MCP config, status, tool descriptors, call results, and the `McpPort` interface.
- `adapters`: owns the MCP SDK clients and transport implementations.
- `core`: converts `McpToolDescriptor` values into normal `ToolEntry` registrations. Core never imports the MCP SDK.
- `bootstrap`: wires config to the adapter and passes the `McpPort` to runtime.
- `cli`: exposes `/mcp` as a command-center command.
- `contextbuilder`: does not call MCP directly. It sees MCP tools only through the normal `ToolRegistry` and context usage accounting.

## Configuration

Config file shape:

```json
{
  "features": {
    "mcp": true
  },
  "mcp": {
    "servers": {
      "filesystem": {
        "type": "stdio",
        "command": "node",
        "args": ["server.js"],
        "cwd": ".",
        "env": {
          "EXAMPLE": "value"
        },
        "timeoutMs": 30000
      },
      "remote": {
        "type": "http",
        "url": "https://example.com/mcp",
        "headers": {
          "Authorization": "Bearer token"
        },
        "timeoutMs": 30000
      }
    }
  }
}
```

Plugin-provided MCP servers are specified by
[`plugin-compat.md`](plugin-compat.md). They are normalized into the same
`mcp.servers` config shape before runtime startup. Manual user/project MCP
servers win on server-name collisions. Plugin server configs may use Claude
Code's `.mcp.json` wrapper shape and may omit `type` when a `command` is
present; ZCode infers `stdio` in that case.

`features.mcp` defaults to `true`, but no server is connected unless `mcp.servers` is configured. Individual servers may set `enabled: false`.

MCP client initialize 的 `clientInfo.version` 必须使用和 CLI 相同的 app version 来源，即仓库根 `package.json` 注入的版本值。源码测试或未注入 bundle 的直接运行环境可以回退到 `0.0.0`，但不能读取 `packages/adapters/package.json` 之类的 workspace 子包版本。

MCP 协议版本协商必须服从 server 的连接预算：

- `auto` 模式允许 modern probe 失败后回退 legacy，因此 probe 继续使用 `min(5000ms, timeoutMs / 2)`，必须给 legacy initialize 留出预算。
- 显式 modern pin 没有 legacy 回退；probe 就是唯一可用的 initialize 路径，必须使用完整的 `timeoutMs`，不能再套通用 5 秒上限。否则冷启动超过 5 秒的合法 server 会被静默移出工具池，即使它已声明更长的连接预算。
- 外层 connect timeout 仍是总预算与取消边界；pin probe 使用完整预算不代表允许越过 connect timeout。

## Project-Level MCP Config Plan

### Config Model

配置模型的基本形态：

- 配置文件支持 global config 和 project config 合并；project config 会从当前目录向上查找到最近 Git worktree。
- `mcp` 是普通 config section，server name 是 map key，后加载的 config 覆盖同名 server。
- 本地 MCP 用 command array，不通过 shell 字符串；远程 MCP 用 URL / headers / OAuth。
- MCP 工具最终以 server name 为前缀进入 tool pool，并可通过 tool allow/deny pattern 控制。

ZCode 采用“config 先合并，MCP 后连接”的大方向，但 project MCP 有额外安全边界：project config 可能是仓库内容，不能让进入目录本身就静默启动本地进程或发起网络连接。

### Desired Behavior

ZCode CLI/TUI/headless prompt 应自动读取 project-level config，使仓库可以声明自己的 MCP servers。典型形态：

```json
{
  "$schema": "https://zcode.dev/config.json",
  "mcp": {
    "servers": {
      "repo-docs": {
        "type": "stdio",
        "command": "node",
        "args": ["scripts/mcp-docs.js"],
        "cwd": ".",
        "timeoutMs": 30000
      },
      "issue-tracker": {
        "type": "http",
        "url": "https://example.com/mcp",
        "enabled": false
      }
    }
  }
}
```

The first shipped slice should keep the existing global config path unchanged:

- user config: `~/.zcodium/cli/config.json`
- explicit project config path: existing `projectConfigPath` option, mostly for tests/embedding

Add automatic project discovery for local CLI/TUI/headless sessions:

1. Starting at `workingDirectory`, find the nearest worktree root by walking upward until a `.git` marker.
2. If no worktree root exists, only inspect `workingDirectory`.
3. Load project config files root-to-cwd, so deeper directory configs override ancestor configs.
4. Do not scan above the worktree root.

Candidate project files, per directory, in increasing precedence:

1. `<dir>/zcode.json`
2. `<dir>/.zcodium/config.json`

JSONC support is desirable because users expect comments in config files, but ZCode's current config adapter is JSON-only. Treat `zcode.jsonc` / `.zcode/config.jsonc` as Phase 2 unless the same implementation slice adds a JSONC parser and schema diagnostics.

### Merge Precedence

Effective config order should be:

1. system defaults
2. user config `~/.zcodium/cli/config.json`
3. discovered project config files, root-to-cwd
4. explicit project config path, if provided by embedding/tests
5. `ZCODE_*` environment config
6. CLI/session/runtime overrides

This preserves the current rule that env and CLI/session overrides win. It also means project config can override user config for normal preference fields.

Security-sensitive project MCP behavior needs stricter handling than a plain deep merge:

- If `features.mcp` is disabled by env or CLI/session override, project config cannot re-enable it.
- Project-origin MCP servers must carry source metadata internally: config path, scope, and config base directory.
- Relative `cwd` for project-origin MCP servers resolves relative to the project config base directory, not the shell's current directory. For `<dir>/zcode.json`, base is `<dir>`; for `<dir>/.zcodium/config.json`, base is `<dir>`.
- Same-name `mcp.servers` entries deep-merge by source order. A project can disable an inherited server with `enabled: false` when the full server type is known. A later slice may add tombstones such as `"server": false` or `{ "enabled": false }` without repeating `type`.

### Trust And Side Effects

Connecting an MCP server is itself a side effect: `stdio` starts a process, and `http` / `sse` can make network requests during connect and tool listing. Project config therefore needs a trust gate before auto-connect.

P0 policy:

- User-configured MCP servers may keep current behavior and auto-connect when MCP is enabled.
- Project-configured MCP servers are discovered and visible in `/mcp list`, but are marked `untrusted` and excluded from startup auto-connect.
- Headless non-interactive runs should fail closed for untrusted project MCP servers: list them as configured but do not connect; model-visible tools should not include them.
- An explicit `/mcp connect <server>` user command may connect a configured project server for the current process.
- A later slice should add a TUI trust prompt and store project MCP trust in local settings keyed by project id plus config file digest, so changing the checked-in config requires re-approval.
- Approval UI must show source path, server names, transport type, command/url, and whether env/header keys are present. It must not print secret values.

This trust gate is separate from normal MCP tool-call permission. Tool calls still go through `mcp` permission even after a server is connected.

### ZCode App-Server Boundary

ZCode app-server sessions are protocol-controlled and already accept `mcpServers` during session setup. Keep the current ZCode app-server rule:

- ZCode app-server `mcpServers` is the complete server set for that ZCode app-server session.
- ZCode app-server should not implicitly merge local user/project MCP config unless a future ZCode app-server option explicitly requests it.
- Empty ZCode app-server `mcpServers` means no MCP servers for that session.

This prevents a generic ZCode protocol client from accidentally enabling repository-local MCP servers.

### Implementation Plan

1. Config discovery
   - Add project config discovery to the config adapter or a small project-config resolver.
   - Reuse Node `path` APIs and worktree-root detection; no shell command is required for P0.
   - Preserve `projectConfigPath` as an explicit override/test hook.

2. Config provenance
   - Extend internal config loading results with source metadata.
   - Normalize project MCP server `cwd` relative to the project config base directory.
   - Keep public `RuntimeConfig` shape stable unless source metadata must cross module boundaries.

3. MCP trust gate
   - Add an internal effective MCP server state that can represent `trusted`, `untrusted`, `disabled`, and `configured`.
   - `/mcp list` should show configured-but-untrusted project servers.
   - P0 permits explicit `/mcp connect <server>` as the user action; a later slice should add persistent trust decisions before connecting.

4. Runtime wiring
   - Pass only trusted/enabled servers into `connectConfiguredServers`.
   - Keep untrusted project servers out of model tool schemas.
   - Log skipped project MCP servers with trace/project/source metadata.

5. CLI/TUI/ZCode app-server surfaces
   - TUI permission prompt for project MCP trust.
   - Headless output should explain why project MCP servers were skipped.
   - ZCode app-server keeps session-supplied MCP behavior unchanged.

### Tests

Minimum coverage for the first implementation slice:

- Config discovery loads `zcode.json` and `.zcode/config.json` from cwd upward to worktree root, root-to-cwd.
- Project config does not scan above the worktree root.
- Project `mcp.servers` merges with user config by server key and later project config wins.
- Relative MCP `cwd` in project config resolves against the config base directory.
- Env/CLI/session `features.mcp: false` prevents project config from enabling MCP.
- Untrusted project MCP servers are listed but not connected or exposed to the model.
- Later trust slice: trusted project MCP servers connect and register tools normally.
- ZCode app-server session `mcpServers` remains a complete override and does not merge project config.
- Later diagnostics slice: invalid project config reports diagnostics with source path and does not silently drop unrelated config.

## Tool Contract

Each MCP tool is projected as a normal tool:

- `name`: `mcp__<normalized-server>__<normalized-tool>`.
- `inputSchema`: MCP `inputSchema`, forced to an object schema if absent.
- `outputSchema`: a stable wrapper containing `content`, optional `structuredContent`, optional `_meta`, and optional `isError`.
- `sideEffectScope`: defaults to `network`.
- `needsApproval`: defaults to `true`.
- `readOnly`: follows MCP `annotations.readOnlyHint`.
- `destructive`: follows MCP `annotations.destructiveHint`.
- `timeout`: defaults to the server config `timeoutMs` when present, otherwise the MCP default. Long-running
  local MCP servers such as simulator/build automation must not be forced into a generic short tool timeout.

This keeps unknown remote behavior visible to permission review. A later version may support project-level allowlists for specific MCP tools.

MCP result content uses the same provider-neutral model content path as built-in tools:

- `text` blocks stay model-visible text.
- `image` blocks with base64 `data` and `mimeType` are projected as model-visible image content blocks, so screenshots from MCP servers can be inspected by vision-capable models.
- unsupported binary blocks such as audio remain short textual placeholders unless a dedicated media pipeline is added.
- For every MCP tool, including MCP Apps app-provided tools, use `content` whenever it
  produces model-visible blocks. This preserves the server's text, images and resources.
- When `content` produces no model-visible blocks, serialize `structuredContent` as the
  fallback. All JSON values are supported, including `null`, empty objects and arrays,
  `false` and zero. An absent or `undefined` field provides no fallback.
- Select one representation for each result. Selection depends on available content,
  regardless of server names, tool names or JSON equality.
  If a server supplies a summary in `content` and detailed data only in `structuredContent`,
  the model receives the summary. Application consumers can still read the detailed data.
- Apply this projection before the existing result budget. Store the projected model content
  through the existing runtime history path. Previously stored model content remains readable
  under its original representation. Desktop and remote sessions use the same CLI projection.

The MCP specification recommends returning serialized structured results in a text block for
backward compatibility. The official SDK documents `content` as model-facing and
`structuredContent` as application-facing. The raw MCP result remains available to existing
application consumers. Producers put model-required recovery details in `content`.
[MCP structured content](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#structured-content)
[MCP SDK client guide](https://github.com/modelcontextprotocol/python-sdk/blob/77001c96f9507be0f4d009b83210a384a5e08bda/docs/client/index.md#calling-a-tool)

## Command Surface

`/mcp` and `/mcp list` return configured server status:

```text
MCP servers:
- filesystem: connected (2 tools)
- remote: failed (Connection timed out)
- repo-docs: untrusted (Project MCP server requires explicit connection before use.)
```

`/mcp connect <server>` reconnects one configured server. For project-origin MCP servers in P0, this explicit user command is the connection approval for the current process; persistent project trust is a later slice.

`/mcp disconnect <server>` closes one connected server and removes its current tool registrations from future sessions. Dynamic unregistering from the already-built context is not required in the first version.

## TUI Sidebar Projection

The TUI right sidebar shows the same configured MCP server status as `/mcp list`
through the app-level `listMcpServers()` interface:

- The TUI layer treats MCP status as read-only display data. It does not import
  the MCP SDK or adapter implementation and does not connect, disconnect, or
  trust servers from sidebar rendering.
- The sidebar includes configured, disabled, disconnected, connecting,
  connected, failed, and untrusted servers so users can see why MCP tools are or
  are not available.
- The status projection must include server name, transport, status, tool count,
  and a short sanitized error when present. It must not expose header values,
  environment values, tokens, or other secrets.
- Refresh is best-effort and bounded. A refresh failure should not clear the last
  successful server snapshot.
- `/mcp connect <server>` and `/mcp disconnect <server>` remain the command
  surface for state changes; the sidebar only reflects the resulting status.

## On-Demand Official Document Plugins

> **ZCodium customization, not upstream behavior.** The product boundary is recorded in the [ZCodium customization table](../../../../../docs/specs/zcodium/product-boundaries.md) and its [resource-lifecycle spec](../../../../../docs/specs/zcodium/network-and-storage.md#本机运行时与文档-mcp-资源生命周期).

四个已登记官方文档插件 `documents`、`pdf`、`presentations`、`spreadsheets` 的 MCP server
（`plugin:<name>:<name>`，`isolation: "workspace"`）附有有效静态目录时，普通会话首载不建立连接。
其他 MCP server（用户、项目、第三方插件、宿主内建）保持原有 eager 策略；不引入全局 broker。

### 静态工具目录

启动和热更新经同一插件装配入口读取插件根 `tool-catalog.json`。加载器检查：

- `loaded.marketplace` 为 `zcode-plugins-official`，`loaded.manifest.name` 命中四个文档插件名之一，且 manifest 有版本。
- JSON 的 `plugin`、`version` 与该 manifest 一致，`server` 必须等于 manifest 名称；只有同 key 的已解析 stdio server 会附加目录。
- `tools` 必须是数组，原始工具名非空且唯一，每项 `inputSchema` 是对象；工具 descriptor 经现有归一化规则处理。

装配成功后添加内部 `activation: "on-demand"` 与 `staticToolCatalog`。`staticToolCatalog.key`
含已加载插件 id、manifest 版本、server key 及对归一化定义派生的 SHA-256。它用于配置身份，
不校验包声明的目录摘要，也不序列化整份工具明细作为连接键。用户／项目配置不能直接声明这两个内部字段。

加载器只读取已解析的插件根，不使用进程内旧工具缓存补目录。对已可加载的插件，目录缺失、
读取失败、版本或结构不匹配均不附加目录，server 留在原 eager 路径。随包播种是独立门禁：
CLI SEA、桌面 agent bundle 和远端插件资产须携带该文件；文件系统 seed 在四个插件的 definition
上通过 `runtimeTopLevelPaths` 收录、由 `requiredSeedPaths` 检查，不扩大全局顶层资产白名单。
缺必需文件的随包 seed 不可用，不能把 loader 的 eager 降级解释成 seed 仍可激活。
四个插件包的 `catalog` 从本包工具定义生成目录；`catalog:check` 只检查生成结果一致性，不能替代交付清单核对。

### 冷启动与首次使用

```text
插件 manifest + tool-catalog.json → host-only staticToolCatalog
普通会话 runtime → connectConfiguredServers(deferredServerNames 含四插件)
模型请求 → 静态目录（catalogOnly）→ 首次调用该插件工具
        → core 按同一配置 connectServer → pool 单飞启动 → 等连接 → 执行 → 结果
空闲 5 分钟且无保护 → pool 释放连接（保留配置与静态目录）→ 下次调用透明重连
```

- 模型发现：对有资格的按需 server，当前视图没有 live 工具列表时才使用静态目录。有效的空 live 列表也优先，不回退静态目录或旧缓存。`catalogOnly: true` 不授予执行或权限，真正调用必须复检 live descriptor。借用子 agent 只投影其作用域内的 parent live 工具，不能靠静态目录获得启动能力。
- 首次真实工具调用才连接对应 server。并发的首次调用合并为同一次启动；同一 CLI、同一
  workspace、同一配置与授权边界内复用连接，不跨 workspace 或 CLI 全局共享。
- caller 取消（工具调用/资源请求的 signal）只结束本次等待，不取消 pool 已提交的 lease 或
  adapter 的共享启动任务；其他 caller 复用同一启动任务，不会产生第二次连接。
- 资源读取、`resources/list`、资源模板列表和资源订阅同样按需启动对应 server；它们和执行
  共用 adapter 的路由、OAuth、elicitation、sampling、通知与重连路径。
- 单次启动失败只影响本次请求；后续调用仍可重试。禁用、未配置或不受信任的 server 不投影
  静态目录，也不会因静态目录而绕过原信任 guard 和权限审批。

### 空闲释放

pool 对按需连接的 server 维护 `lease + server` 级活动时间：

- 连续 5 分钟没有工具调用、资源读取、资源列表、资源订阅、待处理授权、elicitation、
  sampling 或其他 server→client 请求后，释放本 lease 对该连接的引用并真正关闭连接；不会在
  5 分钟后再叠加原 30 秒 idle grace。仅首次/实际连接或资源、工具活动更新计时；同配置的无关
  配置重载只复用租约，不能延长空闲窗口。
- 活跃调用（inflight）、成功建立且仍有效的资源订阅、待处理授权/elicitation/sampling、后台恢复或
  其他驻留工作持有保护；失败的 subscribe 请求只在途期间阻塞，不会留下永久订阅记录。连接若
  返回 connecting/授权等待也会先挂起空闲检查，blocker 存在时续期，状态收口后可释放。
- shared 启动任务归 adapter；caller 在握手中取消后，pool 仍以 `waitForServer(reconnect:false)`
  观察同一个启动任务，成功或失败收口后都挂活动计时并结束 pending 事实。失败记录同样按空闲
  回收，下一次请求从池中重新启动。connecting、待授权、订阅和在途调用期间 idleCheck 只续期，
  不释放连接。
- 每个观察绑定启动时的 entry/lease generation；配置换代后旧 observer 只结束原 entry 的 pending，
  不能刷新新连接的空闲窗口。单次观察窗口到期只表示共享任务仍在运行，继续观察并保留 pending、
  connecting 与授权保护，不把超时当作 settle。
- 共享 workspace 连接按 lease 分别计时；释放一个会话的引用不会破坏其他会话的 lease，
  只有最后一个引用释放后才关闭共享连接。配置、目录与 `staticToolCatalog` 保留，下一次
  调用按原权限、工作区路由和公开端口透明重连。
- 空闲释放后 pool 不再报告该 lease 的 live 状态。设置页有独立探测来源，不能把连接池事实与历史检测混用。
- 这是 App 协议入口的共享 pool 路径；TUI／headless 的原始 adapter 可以接收首载推迟名单，但不因此拥有 pool 的空闲释放策略。

### 验收

- 无缓存普通代码会话不启动四文档 server，模型仍发现正确版本的工具；首次调用 Word 只启动
  Word，并发首次调用只连接一次。
- 目录/连接与插件版本、server 配置、启停、信任和工作区身份绑定；变化后旧目录和旧连接不能
  回填新 generation。
- 活跃调用、查看器资源订阅、sampling/elicitation 或 OAuth 待处理跨 5 分钟不关闭；空闲释放
  后再次调用透明重连，失败重连不重复执行工具。
- 首次调用在握手中取消后，共享任务晚到成功与晚到失败都进入空闲回收；另一 caller 复用同一
  连接/启动任务，不产生第二次启动；取消的资源请求不执行资源读取。
- 四文档按需 server 的生产默认 5min 实钟回归（viewer 协议轮询在途保护、空闲释放、透明重连）
  由 [packages/adapters/tests/mcp-on-demand-docs-idle.test.ts](../../../packages/adapters/tests/mcp-on-demand-docs-idle.test.ts)
  承担，默认单测跳过，仅在
  `ZCODE_TEST_MCP_DOCS_IDLE=1` 时运行。该变量是显式执行开关，无配置优先级、无默认值回退：
  未设置或非 `1` 时整组 skip（不算失败），设置为 `1` 时按真实时钟执行。数据根不固定日期
  目录：显式参数优先，复用仓库既有 artifact 根约定 `ZCODE_E2E_ARTIFACT_DIR`（取
  `<该目录>/mcp-docs-idle`），未提供时回退
  repo 内 `.zcodium-validation/mcp-docs-idle`；两种来源都必须留在获准工作树内并通过
  containment 与逐级链接/重解析点校验。清理只删除测试自己创建的 owned run 目录，小型
  净化证据固定写 `<数据根>/artifacts/docs-idle-evidence.json`（成功与失败都写，不被
  清理清空），不扩大写盘范围。
- 其他 MCP 仍按原 eager 策略启动，第三方插件或旧版本官方插件不因为本节改变行为。

## Stdio Runtime Fallback

When the agent runs on Electron Node (desktop), stdio servers that start `node`, `npm` or `npx`
fall back to Electron Node and a bundled npm if the machine has none. The user's own commands win.
See [mcp-node-fallback.md](mcp-node-fallback.md) for the shim directory, env contract and limits.

## Error Handling

- A failed server connection marks only that server as `failed`; other servers may still connect.
- Tool calls against disconnected or failed servers return structured tool errors.
- Adapter errors preserve the original error message for logs and status, but do not expose secrets from configured headers or environment values.
- Timeouts apply to connect, tool listing, and tool calls.

## Tests

Minimum coverage:

- Config parser accepts `stdio`, `http`, and `sse` server shapes.
- Core bridge registers MCP tools with `mcp__server__tool` names and executes through `McpPort`.
- `/mcp list` formats status without submitting a model prompt.
- TUI sidebar renders configured MCP servers and their status through the
  app-level status interface.
