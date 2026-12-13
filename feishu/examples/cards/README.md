# 飞书卡片示例

这些文件由 `npm run cards` 从实际渲染函数生成。

| 卡片 | 什么时候出现 | 样式 |
| --- | --- | --- |
| [approval-detail.json](approval-detail.json) | PA 在给老王发邮件前请求确认 | 橙色标题栏列出操作，正文依次展示收件人、主题和正文摘要。灰色脚注写明 30 分钟内没回复就先不做。`同意`和`不同意`使用等宽大按钮。 |
| [approval-compact.json](approval-compact.json) | 同一审批，设置 `card.style: "compact"` 时 | 默认只显示一行操作摘要、查看详情和两个等宽大按钮。展开可查看完整邮件字段和超时说明。 |
| [approval-decided.json](approval-decided.json) | 同意发邮件后 | 绿色标题显示“✅ 已同意 · 14:02”，正文保留收件人、主题和摘要，按钮移除。 |
| [approval-rejected.json](approval-rejected.json) | 选择不同意后 | 红色标题显示“已拒绝 · 14:02”，保留邮件摘要供核对。 |
| [approval-expired.json](approval-expired.json) | 30 分钟内没有答复 | 灰色标题显示“已过期 · 14:30”，正文说明这次先不做，保留邮件摘要。 |
| [reply.json](reply.json) | PA 开始输出可更新的回复 | 无标题栏，文字靠左。后续内容在原消息更新。 |
| [topic-reply.json](topic-reply.json) | PA 引用项目讨论中的原消息时 | 无标题栏，重点加粗。引用由发送请求里的 `replyTo` 决定，可在飞书会话中看到引用关系。 |
| [notice.json](notice.json) | 开会前 10 分钟的主动提醒 | 蓝色轻标题，正文只写补充信息，底部并排放“知道了”和“稍后提醒”。 |

## 在卡片搭建工具里预览

1. 打开飞书开放平台的卡片搭建工具，选新版卡片（JSON 2.0）。[卡片搭建工具](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/feishu-card-cardkit/feishu-cardkit-overview)
2. 打开示例文件，复制完整的 JSON 对象。把它粘贴到工具提供的 JSON 编辑区，在预览区切换到手机宽度查看。若当前界面提供的是「导入卡片」，按页面提示导入文件。[搭建工具的 JSON 编辑和导入说明](https://open.larksuite.com/document/ukTMukTMukTM/uYzM3QjL2MzN04iNzcDN/message-card-builder)
3. 检查两个审批按钮是否同排，正文是否被截断。折叠面板属于 JSON 组件，官方搭建工具的可视化编辑器尚未支持它。若工具无法预览 `approval-compact.json`，在测试租户由 PA 发这张卡后，用 7.20 或更新的飞书客户端查看折叠和按钮效果。[JSON 2.0 组件总览](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/component-json-v2-overview?lang=en-US)
