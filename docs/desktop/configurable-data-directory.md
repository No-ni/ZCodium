# 可配置数据存储目录

## 概述

应用数据默认存储在 `~/.zcodium/v2/`（`~` 即 `os.homedir()`）。用户可在「设置 → 常规 → 数据存储路径」选择父目录；固定的 `.zcodium/v2` 后缀由应用追加。保存只复制 App 数据，冷重启后才切换生效；不复制 CLI 会话库。没有显式存储配置时，CLI 的默认会话库也会指向新数据根，因此旧 CLI 会话不会随这次复制接续。

## 目录结构

```
<dataBaseDir>/.zcodium/v2/          ← 可配置的数据目录
  ├── logs/
  ├── perf/
  ├── sessions/
  ├── tasks-index.sqlite
  └── ...

<dataBaseDir>/.zcodium/workspace/default/  ← 非项目对话共享的真实工作目录

~/.zcodium/v2/setting.json          ← Bootstrap 指针（永远在默认 homedir 下）
```

## Bootstrap 机制

`setting.json` 始终且只存在于默认 `homedir()/.zcodium/v2/setting.json`，不跟随自定义目录迁移。它是整个路径切换的引导入口：

1. 主进程启动 → 从 `homedir()/.zcodium/v2/setting.json` 读取 `dataBaseDir`
2. 如果有值 → 调用 `setDataBaseDir(dir)` 切换由应用数据根派生的路径
3. 启动 host process 时通过环境变量 `ZCODE_DATA_BASE_DIR` 传递给子进程

路径解析优先级（`getDataBaseDir()`）：
1. `setDataBaseDir()` 设置的值（主进程 bootstrap）
2. `process.env.ZCODE_DATA_BASE_DIR`（host process 通过环境变量接收）
3. `os.homedir()`（兜底默认值）

## 复制行为

当用户更改数据目录时，会将旧目录的数据复制到新目录：

| 规则 | 说明 |
|------|------|
| **setting.json 及其瞬时文件不复制** | `setting.json` 是 bootstrap 指针，`setting.json.lock` 与 `setting.json.*.tmp` 是原子写入中间态，均只存在于默认 homedir 下；复制它们会导致迁移竞态或新旧目录冲突 |
| **已有文件不覆盖** | `force: false` — 如果目标目录已存在同名文件，保留目标版本。防止还原回旧目录时，新产生的数据被旧副本覆盖 |
| **新文件正常复制** | 源目录有、目标没有的文件会被复制过去 |
| **conversation workspace 暂未迁移** | 当前 `copyDataDirectory()` 只复制 `.zcodium/v2`；`.zcodium/workspace` 的非覆盖复制属于目标语义，待 CDD02/后续实现后再纳入数据目录迁移 |

### 场景示例

**正向迁移**（`/Users/example` → `/Users/example/test`）：
- `/Users/example/.zcodium/v2/` 下的所有文件（除 setting.json）复制到 `/Users/example/test/.zcodium/v2/`
- 目标目录如果不存在会自动创建

**还原**（`/Users/example/test` → `/Users/example`）：
- `/Users/example/test/.zcodium/v2/` 下的文件复制到 `/Users/example/.zcodium/v2/`
- 但 `/Users/example/.zcodium/v2/` 里这段时间新产生的文件不会被覆盖
- `setting.json` 始终不受影响

## Windows 安装目录保护

Windows 上禁止把数据根目录设置到 ZCodium 的安装目录或其子目录。原因是安装目录会被安装器和自动更新流程管理，若把 `<dataBaseDir>/.zcodium/v2/` 放进去，后续更新可能覆盖或清理用户数据。

拦截规则：

| 来源 | 示例 |
|------|------|
| 当前桌面应用安装目录 | `process.resourcesPath` 的上级目录，例如 `C:\Users\{UserName}\AppData\Local\Programs\ZCodium` |
| Program Files 安装目录 | `%ProgramFiles%`、`%ProgramFiles(x86)%`、`%ProgramW6432%` 下的 `ZCodium` / `ZCodium Preview` / 旧 `ZCode` |
| 用户 LocalAppData 安装目录 | `%LOCALAPPDATA%\Programs` 下的同名目录 |

`packages/desktop/src/main/desktopRuntimeEnv.ts` 会在 Windows 打包态把当前安装目录通过 `ZCODE_WINDOWS_APP_INSTALL_DIR` 传给 host process。`packages/services/src/paths.ts` 在服务层按 Windows 路径规则做大小写不敏感的“等于或位于其下”判断，`packages/services/src/setting/settingService.ts` 在复制数据前执行该校验。UI 只展示错误提示，不作为唯一安全边界。

### 安装器阻断保护

当旧卸载器不支持按安装清单保留文件时，NSIS assisted installer 递归检查最终安装目录中的 `.zcodium` 和旧品牌 `.zcode`。这是防止覆盖安装清掉用户数据的保护，不读取或迁移这两类数据。支持清单的既有覆盖路径不变。

1. 按 electron-builder assisted installer 的 `${APP_FILENAME}` 目录补齐规则计算最终安装目录
2. 递归检查最终目录及其子目录
3. 命中后展示阻断页，提示安装目录或其子目录包含当前或旧品牌数据，继续安装或更新会让安装器清理历史会话和配置
4. 阻断页禁用“下一步”，并把“上一步”按钮加宽、文案改为“重选目录”
5. 用户点击“重选目录”后回到目录选择页，必须选择其他安装目录才能继续安装
6. 用户仍可取消安装器退出；不提供“忽略并继续”入口
7. 保护函数在静默模式下命中时返回失败，不展示交互页面；是否走该保护由安装入口决定

该阻断保护只面向安装包流程，不替代设置页的数据迁移校验。

## UI 交互流程

1. 只读路径框默认显示当前生效路径（已配置的路径或 homedir）
2. 点击「选择文件夹」，通过系统目录弹窗选择新的根目录
3. 确认无误后点击「保存」
4. 按钮显示加载动画，选择按钮禁用，提示"正在复制数据，请勿关闭应用…"
5. 复制完成 → 提示"数据已保存，重启应用后生效。"
6. 复制失败 → 提示"数据复制失败，路径未更改。"（红色），可重新选择后重试
7. Windows 上若选择了 ZCodium 安装目录或其子目录 → 提示"不能选择 ZCodium 安装目录作为数据存储路径"，路径不写入配置
8. 用户重启应用后新路径生效

## 已确认的迁移边界

用户于 2026-08-10 确认以下目标语义：

1. App `.zcodium/v2` 与非项目对话 `.zcodium/workspace` 一并迁移。
2. 只允许在当前 conversation 已空闲时发起迁移。
3. 保存成功后进入待重启状态；目标产品态应阻止继续向旧 App 数据目录写入。
4. 目标目录已有 ZCodium 数据时拒绝迁移，不做逐文件或 SQLite 合并。
5. 完整冷重启后，迁移前任务历史仍可见，并且可以在同一任务中继续对话。
6. 历史目标是只改变 App 目录；项目 `.zcode/*` 仍保持原路径。当前 v4 会同时传递自选数据根给 CLI，改变其默认存储与默认会话库，不改变显式配置优先级，也没有迁移 CLI 库。CLI 未显式固定会话库时的接续策略待另行确认。

首个自动化 case `CDD01`（见[本机数据路径验收](../specs/zcodium/acceptance.md)）不修改上述产品行为，只验证当前可安全执行的代表路径：Desktop
本地 `desktop-continuous`、任务已空闲、目标目录为空、保存后不再执行任何业务操作并立即完整
重启 Electron、Host 与 Agent。runner 与用例的 App 数据夹具共用隔离 HOME 下的 `.zcodium` 解析；夹具把 CLI 存储与会话库显式固定在原隔离 HOME，项目 canary 仍在项目 `.zcode`。该用例不覆盖 CLI 默认路径切换。

读取本机夹具时，Desktop E2E 用 `getE2EAppDataPaths()` 或 `resolveE2EStorageRoot(profileDir)` 取得 runner 的隔离路径，不自行从进程主目录拼旧品牌数据根。配置路径切换用例应显式传入其自选父目录；项目目录和远端协议目录仍各按自己的路径契约。仅有聊天输入框时，工作区就绪探针只为 runner 传入的默认对话路径启用兜底，不按目录后缀猜测。

```text
old App root + idle task
          |
          | choose empty target + save
          v
restart-required UI
          |
          | no more writes in the old process
          | immediate full cold restart
          v
new App root
          +--> old task history is visible
          +--> same task accepts a follow-up
          +--> App task-index writes stay under the new root
          +--> explicit CLI DB remains under <HOME>/.zcodium/cli
```

`CDD01` 的 idle 与立即重启是测试前置/时序约束，不代表当前产品已经机械阻止 busy 迁移或保存后的
继续写入；非空目标拒绝也不由该 case 证明。当前 `copyDataDirectory()` 只复制 `.zcodium/v2`，尚未
实现本 spec 要求的 `.zcodium/workspace` 迁移，因此 workspace 断言单独记录为 bug candidate，不能
把 `CDD01` 的通过解释为完整满足第 1 条。

## 相关代码

| 文件 | 职责 |
|------|------|
| `packages/services/src/paths.ts` | `setDataBaseDir` / `getDataBaseDir` / `getAppConfigDir` / `copyDataDirectory` / Windows 安装目录校验 |
| `packages/services/src/setting/settingService.ts` | `updateDataBaseDir()` — 校验 + 复制 + 持久化 |
| `packages/services/src/setting/setting.ts` | `ISettingService` 接口定义 |
| `packages/shared/src/protocol.ts` | `AppSettings.dataBaseDir` 类型 |
| `packages/shared/src/validation.ts` | zod schema |
| `packages/desktop/build/installer.nsh` | 旧卸载器保护分支递归识别 `.zcodium` 和 `.zcode` |
| `packages/desktop/src/main/index.ts` | 主进程 bootstrap 读取 |
| `packages/desktop/src/main/desktopRuntimeEnv.ts` | `buildHostProcessEnv` 传递环境变量 |
| `packages/ui/src/settingsPageHelpers.tsx` | UI 输入框 + 保存状态管理 |
| `packages/ui/src/SettingsPage.tsx` | 页面级状态 + 服务调用 |
