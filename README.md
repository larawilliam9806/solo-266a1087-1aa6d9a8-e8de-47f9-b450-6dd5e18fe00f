# 站内文档搜索 · 影子对照网关

换版前的值班核对工具：同一个搜索词同时打给**旧版**和**新版**搜索服务。
浏览器提交后**立刻拿到旧版响应**，新版请求在后台以「影子」方式发出，结果只用于逐条比对。

```
浏览器 ──► gateway (FastAPI, :8000)
              ├─► legacy-search    :8000  旧版排序，即时应答
              └─► candidate-search :8000  新版排序，可调延迟，影子调用
```

## 启动

```bash
docker compose up --build
```

打开 <http://localhost:8000/>。三个服务：

| 服务 | 宿主端口 | 说明 |
| --- | --- | --- |
| `gateway` | 8000 | 对照网关 + 网页 |
| `legacy-search` | 8101 | 旧版排序算法 |
| `candidate-search` | 8102 | 新版排序算法（compose 中基准延迟 600ms） |

新版延迟可以在网关上随时调整（0–60000ms），对**之后发起**的影子请求生效；
compose 里的 `SEARCH_DELAY_MS` 只是新版服务的基准延迟，网关的调节值会叠加在它之上。

## 使用流程

1. 页面打开时已自动开启第 1 轮；点「开启一轮对照」可随时换成新一轮（旧轮自动封存）。
2. 输入搜索词提交 —— 页面立即显示旧版返回的文档编号顺序，新版在后台比对。
3. 每条请求的状态：**进行中 / 一致 / 不一致 / 失败 / 跳过 / 未完成**。
   前 10 个文档编号按排名逐位并排展示，不一致的行标红。
4. 「封存本轮并另开一轮」把当前轮结果冻结，并立即开启新一轮。
   封存时仍在途的影子请求记为**未完成**，之后到达的响应会被丢弃，不会改动已封存结果。
5. 当本轮**至少 1 条请求且全部一致**时，顶部提示「可以切换」。

## 规则实现

- **在途上限 4**：所有轮次合计最多 4 个在途影子请求（`MAX_INFLIGHT_SHADOWS`）。
  已达上限时新提交照常拿到旧版响应，但影子请求被跳过，记为**跳过**并计入本轮。
  封存轮次的在途请求仍占用名额，直到它们真正结束（结束后才释放）。
- **迟到响应**：结果写回前检查轮次是否已封存；封存后一律丢弃，只释放名额。
- **切换判定**：只看本轮的请求记录；`null`/空轮次永远不可切换。
- **请求与阈值**：比对固定取前 `COMPARISON_LIMIT`（默认 10）条；超过长度的列表也会逐位标出差异。

## 增量刷新

页面不再每秒重拉整轮明细，轮次详情按版本号增量同步：

- 网关为每次可观察变更维护一个**单调递增版本号**；轮次有 `version`，每条记录有
  `revision`，两者取自同一个逻辑时钟，封存等一次变更涉及的多条记录共享同一修订号。
- **首次查看一轮**：`GET /api/rounds/{id}` 拉取该轮完整明细并在页面建缓存。
- **之后的轮询**：`GET /api/rounds/{id}/updates?since=<最后应用的版本>` 只返回
  `revision` 新于游标的条目；每条都带**当前完整结果**（不是部分字段），外加轮次摘要
  （状态计数、`can_switch` 切换提示、`blockers`）。无变化时 `changed` 为空数组。
- **短暂断线重连**：页面按最后应用的版本重新请求 `updates` 即可补齐，不会漏条目也不会重复。
- **乱序回包不倒退**：页面只接受版本更高的轮次载荷；单个条目的 `revision` 旧于本地
  缓存时跳过该条。记录状态与切换提示因此不可能被迟到的旧包改回去。
- **切换轮次隔离**：每次切换轮次都会使上一轮的在途请求失效（视图代号 + 请求代号双重
  守卫），上一轮的迟到回包不能把页面切回去，也不会污染当前轮缓存。
- **封存原子性**：封存把在途条目标为**未完成**与封存动作记为同一次版本变更，状态计数、
  切换提示、条目内容在同一个增量载荷里一起更新，不存在半更新状态。
- **网关重启**：状态只在内存中，重启后旧轮次不存在，详情与增量接口都返回 `404`；
  页面收到 `404` 后丢弃该轮缓存，改取当前轮的完整结果重新锚定。
- **提交只回传本条**：`POST /api/search` 的响应只序列化本次提交的那一条记录
  （`request` 字段）和 `round_version`，不再回传整轮；页面把这一条并入本地缓存。
- 已封存轮次不会再变化，页面首次完整加载后不再轮询它。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 网页 |
| GET | `/api/state` | 当前轮摘要 + 全部轮次摘要 + 在途数（不含逐条明细） |
| GET | `/api/rounds` | 轮次摘要列表（新→旧） |
| GET | `/api/rounds/{id}` | 单轮完整明细（首次查看时使用） |
| GET | `/api/rounds/{id}/updates?since=N` | 增量同步：只返回 `revision > N` 的条目及轮次摘要 |
| POST | `/api/rounds` | 封存当前轮（如有）并开启新一轮 |
| POST | `/api/rounds/{id}/seal` | 封存指定轮次；若为当前轮则同时开新轮（`?open_new=false` 可关闭） |
| POST | `/api/shadow-delay` | `{"delay_ms": 0..60000}` |
| POST | `/api/search` | `{"query": "...", "round_id": "可选"}`，立即返回旧版结果与本条记录 |
| GET | `/api/health` | 网关与两版搜索服务的连通性 |

`POST /api/search` 响应示例（只含本次提交，不含整轮）：

```json
{
  "round_id": "r1-79f905a9",
  "round_version": 3,
  "seq": 1,
  "query": "部署",
  "request": {
    "id": "r1-79f905a9-q3",
    "seq": 1,
    "revision": 3,
    "status": "pending",
    "legacy": { "ok": true, "doc_ids": ["DOC-002"], "results": [], "error": null },
    "shadow": { "status": "pending", "candidate_doc_ids": null, "error": null },
    "comparison": null
  },
  "legacy": { "doc_ids": ["DOC-002"], "results": [], "error": null },
  "shadow": { "status": "pending", "launched": true }
}
```

`GET /api/rounds/{id}/updates?since=2` 响应示例：

```json
{
  "since": 2,
  "version": 3,
  "round": {
    "id": "r1-79f905a9",
    "version": 3,
    "state": "open",
    "request_count": 1,
    "counts": { "matched": 1, "pending": 0 },
    "can_switch": true,
    "blockers": []
  },
  "changed": [
    { "id": "r1-79f905a9-q3", "revision": 3, "status": "matched", "...": "完整条目" }
  ]
}
```

轮次不存在（如网关重启后）时，详情与增量接口均返回 `404`。
向已封存轮次提交返回 `409`。

## 本地开发 / 测试

```bash
pip install -r gateway/requirements.txt fastapi 'uvicorn[standard]' httpx pytest
pytest tests -q          # 网关端到端测试（含增量同步、版本守卫、重启 404 等）
npm test                 # 页面增量合并/乱序守卫的纯逻辑检查（无需安装依赖，仅需 node）
```

不依赖 Docker 直接跑（三个终端）：

```bash
cd services/search_service && SEARCH_RANK_VARIANT=legacy    uvicorn app.main:app --port 8101
cd services/search_service && SEARCH_RANK_VARIANT=candidate SEARCH_DELAY_MS=600 uvicorn app.main:app --port 8102
cd gateway && LEGACY_SEARCH_URL=http://127.0.0.1:8101 CANDIDATE_SEARCH_URL=http://127.0.0.1:8102 uvicorn app.main:app --port 8000
```

## 说明

- 状态保存在网关进程内存里，重启即清空；`uvicorn` 必须以单 worker 运行（Dockerfile 已固定）。
- 两版搜索服务共用 `services/search_service/app/data/documents.json`，
  排序算法由 `SEARCH_RANK_VARIANT` 区分，所以同一批词会稳定地出现一致 / 不一致两类结果。
