# 桌面构建期可选能力

## 目标

下表是上游能力的构建配置。ZCodium 的上报关闭规则及 GitHub 更新的默认行为以[定制规格](../specs/zcodium/network-and-storage.md#自有更新)为准。

| 能力 | 配置项 | 关闭时的行为 |
| --- | --- | --- |
| ARMS RUM 上报 | `ZCODE_ARMS_RUM_ENDPOINT` | 主进程与渲染进程的 ARMS SDK 以 `enable: false` 初始化，不产生上报 |
| 事件上报（数仓） | `ZCODE_TELEMETRY_REPORT_ENDPOINT` | 遥测事件在发送前直接返回 |
| 免证书试用 | `ZCODIUM_CERTIFICATE_FREE_TRIAL=1`，同时要求生产环境、Preview 身份、无显式更新源 | 关闭；正式发布保持签名更新路径。详见[发行手册](../specs/zcodium/upstream-and-release.md#免证书试用构建)。 |
| 自有清单更新 | `ZCODE_AUTO_UPDATE`（`1`、`true`、`yes` 为启用）与 `ZCODIUM_UPDATE_ORIGIN` | 不使用显式清单更新器；没有显式源的 ZCodium 正式包走 GitHub |

这些配置不用于控制 ZCodium 正式包的 GitHub 检查，也不允许恢复官方上报或官方更新。

## 配置来源与优先级

1. 构建进程的环境变量。显式设置为空字符串表示关闭。
2. `config/private/build-defaults.json`。只存在于内部仓库，开源导出不包含。
3. 以上都没有时关闭。

## 所有者与数据流

```
环境变量 / config/private/build-defaults.json
        │ scripts/build-time-config.mjs（唯一解析入口）
        ▼
desktop tsup（main、host、preload）与 desktop vite（renderer）的 define
        │ __ZCODE_ARMS_RUM_ENDPOINT__ / __ZCODE_TELEMETRY_REPORT_ENDPOINT__ / __ZCODE_AUTO_UPDATE_ENABLED__
        ▼
@zcode/shared env 常量 ── 运行时代码只读这些常量
```

- 未注入 define 的环境（测试、其他 bundle）得到关闭值；vitest 为测试注入固定的事件上报端点，以便验证上报链路。
- Desktop Main 只对正式身份启用自有清单更新器；显式自有源加 `ZCODE_AUTO_UPDATE` 才能打开该路径。默认 GitHub 路径的入口和验收见定制规格。
- Agent 的 OTLP 遥测沿用既有机制，由打包环境的 `ZCODE_PACKAGED_AGENT_OTEL_*` 注入，不在本文件范围内。

## 验收

1. 在 ZCodium 中，私有默认配置或环境变量不能恢复官方上报。
2. 未指定自有源时不启用清单更新器或强更；目标平台正式包按定制规格检查 GitHub。
3. 显式自有源或构建开关无效时不访问对应清单；独立检查 Preview 和开发态。
4. 类型检查、Lint 与相关工程回归通过。
