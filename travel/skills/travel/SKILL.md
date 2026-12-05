---
name: travel
description: 在 Hostlet 旅行规划主题中调用真实地图与气象数据（高德 / Google Maps / Open-Meteo），维护结构化行程真源并同步交互地图、行程总表、5 泳道图与手机地图链接。
---

# 旅行与地图规划（Travel Plugin）

用 `host_apis({ group: "travel" })` 查看可用操作，用 `host_api_info` 查具体参数，再用 `host_invoke` 执行。所有写入操作自动绑定当前主题 `caller.topicId`。

## 核心铁律

1. **先调研核验，再落盘建模**：规划新目的地、比选路线、筛选吃住玩或评估安全/季节/开放政策前，先调用 `skill_read({ name: "travel-research" })` 执行安全与时效前置否决、分维度权威信源采集（禁用百度百科）及至少双源交叉核验；核验通过的点位与参考链接再回落到本插件工具落盘。
2. **先读现状，拒绝重来**：进入任何旅行子主题先调 `travel.trip_get`（返回当前激活方案、`plans` 候选方案列表、点位与 `prepItems` 行前清单），已建行程只在原真源上增量修改；人在地图上手动搜索添加或点击标记的点位、在泳道右侧编辑的备注、以及在行前清单勾选/新增的事项都会直接写入同一真源，读取后请尊重并衔接人的修改。
3. **同主题多方案优先**：当同一次出行需要对比多套路线（如方案 A / 方案 B）时，优先在同一主题内用 `travel.trip_upsert({ createNew: true, ... })` 创建备选方案，并用 `travel.trip_activate({ tripId })` 切换，不必另开子主题。
4. **显式出发点与显式 IANA 时区**：创建行程前若不知道**出发点（城市/站点/机场）**、**是否异地返程**、**出行日期**或**出行方式**，先向人确认；所有 `timezone` 必须传显式 IANA 时区（如 `Asia/Shanghai`、`Asia/Tokyo`、`America/Los_Angeles`），绝不假设宿主机器本地时区。首程（出发点 → Day 1 首站）与返程（末站 → 返程点）必须作为正式点位与路段起算。
5. **数据必须真实可验证**：景点、餐饮、住宿、补给、枢纽先调 `travel.search_poi` 查实 `coord` 与 `poiId`；驾车/摩旅/公交/步行/骑行里程耗时调 `travel.plan_route`；天气与海拔调 `travel.weather`。查不到真实数据的班次余票、临时禁限摩、索道实时停运风险须明确标注「需现场核验」，不要编造。
6. **全场景多模态覆盖**：摩旅、汽车自驾、单城探索、跨省多景点（高铁 + 城际公交 + 索道 + 步行）均通过每段 `leg` 的独立 `mode` 表达；高铁、航班、索道、摆渡车等非道路段用 `travel.leg_upsert` 录入班次、跨时区出发/到达当地时间与换乘缓冲（`transferBufferMinutes`）。

## 按行程核对出游条件

从下面的考虑项里挑与本次出行有关的内容，并补充会影响决定的条件。

- 确认出行日期和当地时区，核对目的地开放时间、预约要求和停留时间。
- 查路况、海拔和天气，为容易受下雨或大风影响的活动准备备选。
- 核对各段交通、换乘缓冲、体能负荷、返程与应急安排。
- 按同行者的饮食需求、补给间隔和住宿位置排布每天的行程。
- 根据场景补充入境、通信、停车、充电或无障碍需求。

- **行前筹备与外部参考**：提前购票、办签证或买装备等行前活动可直接用 `travel.stop_upsert({ kind: "prep", date: "YYYY-MM-DD", startTime, endTime, name, notes, references })` 写入日程时间轴（支持与出行日不连续，中间空窗天会自动折叠），并在 `references` 附上官方购票/预约/天气等真实外部参考链接。
- 用 `travel.prep_upsert` 将需要动手的准备物品/待办写成扁平清单，例如下载离线地图、核对预约或备齐证件。

## 标准规划与迭代流程

0. **前置调研与安全时效核验**：新目的地规划或跨区域方案比选前，先读 `travel-research` Skill，完成官方出行警告、季节路况、开放预约、餐饮住宿等多源交叉核验，并整理核验日期与可回查官方链接。
1. **初始化行程**：调 `travel.trip_upsert` 写入标题、区域（`cn`/`intl`/`mixed`）、`origin`（含坐标与时区）、可选 `returnPoint`、`homeTimezone`、默认 `primaryMode` 与装备安全总注。建议同步用 `topic_update({ view: { main: "travel.plan", panel: "chat" } })` 开启行程主视图（或在侧栏工作台打开「行程规划」）。
2. **查真实点位并落盘**。按这次出行涉及的条件核对实际安排。
   - 调 `travel.search_poi` 确认每个点位的真实坐标与高德/Google `poiId`；
   - 调 `travel.day_upsert` 写入每日标题、显式时区、途经多城（`cities`）、体能负荷（`physicalLoad`）、环境与安全提示；
   - 调 `travel.stop_upsert` 按顺序写入每天的出发/枢纽/景点/吃/住/补给/途经点（含营业时间、预约停车备注、风险提示、雨天备选点、已核验的 `references` 外部链接，以及适合窄日程色块展示的 2–4 字 `shortLabel`，如「住宿」「爬山」「参观」「饮食」「乘车」「索道」）。
3. **算路、查天气与校验衔接**：
   - 道路段调 `travel.recompute_routes({ refreshWeather: true })` 自动算路、拉取折线、刷新每日天气与海拔；
   - 跨城高铁/航班/索道段调 `travel.leg_upsert` 录入准确班次、显式出发与到达时区时刻及换乘缓冲；
   - 再调 `travel.trip_get`，参考 `checklist` 和 `stats` 的移动时长、换乘和跨时区提醒，补充本次行程仍需核实的事项。
4. **同步手机地图与交付件**：每次定稿或路线调整后调 `travel.sync_phone`，自动刷新高德个人专属地图链接与 SVG 二维码（按天分区）、Google Maps 按天导航链接，并按方案隔离落盘至主题 `artifacts/plans/<tripId>/route.kml`、`route.gpx`、`itinerary.md` 与 `amap-personal-map-qr.svg`（互不覆盖），同时推送界面刷新。

## 响应用户调整路线

听到「先帮我标几个备选点/备选绕行路线看看」「先别改正式行程，在地图上画一下讨论」时：
- 用 `travel.draft_marker_upsert` 在地图上临时标出候选点位（虚线浅色 ◇ 标点，可填 `groupName`、`suggestedDay` 与取舍 `note`），用 `travel.draft_route_upsert` 绘制候选临时路线（传 `waypoints` 或已有 `markerIds`，默认自动算路画虚线），**不会污染正式日程、里程或手机导出**；
- 讨论拍板后，调 `travel.draft_marker_promote` 或 `travel.draft_route_promote` 一键纳入正式行程并重算路线；不再需要的候选调 `travel.draft_marker_remove` / `travel.draft_route_remove` 或 `travel.draft_clear` 清理。

听到「Day 2 换个山」「不去高速走省道」「加个晚上吃饭的地方」「删掉这个点」时：
- 用 `travel.stop_upsert` / `travel.stop_remove` / `travel.stop_reorder` / `travel.leg_upsert` 只改受影响的点位或路段；
- 必要时传 `recomputeAdjacent: true` 或调 `travel.recompute_routes({ dayIndex })` 重算该日路线；
- 最后调 `travel.sync_phone` 刷新手机端链接、二维码和主题交付文件，并简洁告知改动前后的里程/耗时变化。

## 操作速查

| `host_invoke` 操作 | 用途 |
| --- | --- |
| `travel.search_poi` | 查真实 POI、坐标与 `poiId`（支持按当前地图视野优先检索并自动外扩） |
| `travel.inspect_point` | 逆地理编码地图坐标并列出周边真实 POI |
| `travel.plan_route` | 算真实多模态里程、耗时、折线与导航链接 |
| `travel.weather` | 查 16 天天气预报与海拔（Open-Meteo / 高德） |
| `travel.trip_list` / `travel.trip_get` | 查全部行程或读取当前方案真源、`plans` 候选列表、核对提示与行前清单 |
| `travel.trip_upsert` / `trip_activate` / `trip_delete` | 创建/修改方案（`createNew: true` 增备选方案）、切换激活方案、删除指定方案 |
| `travel.day_upsert` | 维护每日时区、多城、体能负荷、天气与环境安全提示 |
| `travel.stop_upsert` / `stop_remove` / `stop_reorder` | 增量增删改与调序点位 |
| `travel.leg_upsert` | 手工录入高铁/航班/索道/跨时区段与换乘缓冲 |
| `travel.draft_marker_upsert` / `draft_marker_remove` / `draft_marker_promote` | 在地图上增删候选预标记点位（虚线 ◇，不污染正式行程），拍板后一键纳入正式行程 |
| `travel.draft_route_upsert` / `draft_route_remove` / `draft_route_promote` / `draft_clear` | 在地图上画/删/转正候选临时虚线路线（支持 `waypoints` 或 `markerIds` 自动算路）或一键清空候选 |
| `travel.prep_upsert` / `prep_delete` | 维护行前准备 Todo 清单（证件/电子/装备/药品/预订），人与成员共建 |
| `travel.recompute_routes` | 批量重算道路路段并刷新天气与海拔 |
| `travel.sync_phone` | 刷新高德个人专属地图二维码、Google 链接与 KML/GPX/Markdown |
