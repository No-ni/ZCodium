# GitHub 桌面更新源

接收当前版本、目标平台/架构和独立更新网络出口，默认只读取 No-ni/ZCodium 的最新正式 Release 与命名匹配的附件清单；构建时授权的 Preview 试用目标只接受同仓库 `trial-vX.Y.Z` 预发行及对应试用资产。返回净化的稳定版本、标题、正文、日期、固定发布页和可选的已验证下载描述。对未匹配目标不返回可下载安装包；包体必须由下载器按描述校验。

Desktop Main 的现有更新器唯一持有检查、取消、下载中、已校验与安装阶段；此模块提供 GitHub 源、网络约束与只下载文件的适配（正式 macOS DMG、Windows/macOS 试用包），不持有窗口或安装状态。GitHub 模式不复用自有清单的预览或强更。详见[自有更新](../../../../../docs/specs/zcodium/network-and-storage.md#自有更新)。
