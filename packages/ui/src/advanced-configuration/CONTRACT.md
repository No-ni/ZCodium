# 高级配置

SettingsPage 把设备 Host 的已提交快照和原子提交回调注入本分区。分区只持有草稿，不读写设置服务，不直接改会话。各功能区独立布局和提交。图片契约见[图片处理](../../../../docs/specs/zcodium/image-request-policy.md)。辅助模型使用 SettingsPage 注入的同一 Host 模型目录，按用途单独提交；默认与旧值继承见[总结模型](../../../../docs/specs/zcodium/summary-model.md)。
