# Hostlet 外部插件

每个目录是一份可独立安装的插件包。把本仓和 `hostlet` 放在同一父目录，先在 `hostlet` 中执行 `npm run build`，再到各插件目录运行类型检查和测试。

- [浏览器](browser/)提供共享浏览器。先在插件目录执行 `npm ci --omit=dev --no-bin-links`。
- [桌面控制](computer-use/)读取 macOS 当前窗口并按批审批桌面输入，安装包内含原生程序。
- [飞书 / Lark](feishu/)和[微信个人号](weixin/)在 IM 和 Hostlet 主题之间收发消息。分别在插件目录执行 `npm ci` 和 `npm pack`，再上传生成的离线包。
- [GitHub 协作](github/)用于查看、登记和跟踪 GitHub 条目。
- [Atlas](memory-atlas/)提供认知图谱记忆引擎。
- [本地语义检索](memory-embed/)提供可选的本地向量记忆引擎。
- [语音输入与朗读](voice/)提供录音转文字（带术语校准）和朗读。
- [协作开发](software-dev/)提供跨系列复核签名与本地 Git 合入门禁，原宿主内置 review 插件迁出至此。
- [旅行与地图规划](travel/)接入高德地图、Google Maps 与 Open-Meteo，提供交互地图、行程总表、5 泳道图与手机地图同步。

在 Hostlet 的「能力扩展」中选择「从目录安装」，选中对应的插件目录。配置和密钥由宿主管理。目录安装可从原路径更新。
