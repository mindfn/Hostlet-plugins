# Hostlet 旅行与地图规划插件（`travel`）

为 Hostlet 提供真实地图数据接入、控制台交互式地图渲染、结构化行程真源管理、行程总表与 5 泳道时间轴可视化、以及手机地图一键同步能力。

## 能力概览

- **一期地图与气象服务**：高德地图（Web API v5/v3 + 官方 MCP 个人专属地图链接与本地 SVG 二维码 + 可选 JS API 2.0 原生交互底图）、Google Maps Platform（Places API New + Routes API v2 + Maps JS API + 多途经点直达链接与 Google My Maps KML/GPX）、Open-Meteo（免 Key 全球 16 天预报与海拔）。二期预留百度地图。
- **全出行方式与领域模型**：同等支持摩旅、汽车自驾、单城探索、跨省多城/多景点混合行程；强制显式出发点/返程点起算与显式 IANA 时区（支持跨时区航班/陆路偏移显示）。
- **Hostlet 主题视图（`travel.plan`）**：支持主视图与工作台面板双模式，通过 `seg` 分段切换 **交互地图与手机同步**、**行程总表**、**5 泳道时间轴**、**8 维度核对** 4 个分区。
- **零外部运行时依赖**：纯 Node 24（`node:sqlite` + 内置坐标转换 + 内置 ISO 18004 QR SVG 编码器 + 自包含交互式瓦片/矢量地图岛屿）。

## 开发与校验

```bash
npm run typecheck
npm test
```
