# PA IM Gateway

[OpenPA](https://github.com/Tobi1chi/DSH-OpenPA) 的消息网关和五个通道适配器共用本仓库，各包保留原有入口和依赖。

| 目录 | 功能 |
| --- | --- |
| [gateway](gateway/) | 核心、DSH 插件、CLI 和适配器一致性测试 |
| [app](app/) | 手机消息、配对与通话邀请 |
| [feishu](feishu/) | 飞书与 Lark |
| [telegram](telegram/) | Telegram |
| [wecom](wecom/) | 企业微信 |
| [weixin](weixin/) | 微信 |

## 开发

在 OpenPA 主仓递归检出后，根目录构建会使用这里的 gateway、app、feishu 和 telegram。微信和企微按需单独安装。独立开发时，在对应目录使用 Node.js 24.9 或更新版本执行以下命令。

```sh
cd gateway
npm ci --ignore-scripts
npm run build
npm test
cd ../app
npm ci --ignore-scripts
npm test
```

适配器从相邻的 `gateway/` 读取一致性套件。各目录保留原有许可、第三方声明与开发文档。参见 [Gateway guide in English](gateway/README.en.md)。
