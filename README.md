# 会员空间平台 · 埋点 SDK 本地缓冲、批量上报与失败重试（S3-TRK-006）

本仓库是会员空间平台「埋点与采集」模块的 SDK 侧与服务端侧实现：

- **SDK（`sdk/`，TypeScript，零运行时依赖）**：事件先写内存队列并持久化到本地存储键 `trk_queue`（上限 500 条，溢出丢弃最旧并把累计丢弃数写入 `trk_dropped`，重启后继续累加）；满 20 条、每 10 秒、小程序进入后台三个时机批量上报；失败按 2/4/8/16/32/60 秒退避，429 按 `Retry-After` 等待；只有服务端 2xx 才从缓冲删除；小程序被关闭后下次启动先补报残留事件。
- **服务端（`server/`，FastAPI + SQLAlchemy 2 + PostgreSQL 16 + Redis）**：`POST /api/v1/track/events` 用单个 Redis 有序集合 `trk:dedup:z` 维护真正的 24 小时滑动窗口，重复事件计入 `accepted` 但不重复入库。

端侧生命周期与本地存储通过 `KeyValueStorage` / `Transport` / `Scheduler` 三个适配接口注入：小程序里分别用 `wx.getStorageSync` 一族、`wx.request`、全局定时器；测试里用内存实现与手动时钟，因此 SDK 的全套用例不依赖微信运行时，也不需要网络。

## 目录结构

```
sdk/
  src/types.ts        队列事件、存储/传输/调度适配接口
  src/storage.ts      MemoryStorage、WxStorage（wx.getStorageSync / setStorageSync / removeStorageSync）
  src/buffer.ts       trk_queue 持久化、trk_dropped 计数、500 条上限、丢弃最旧与计数
  src/backoff.ts      2/4/8/16/32/60 秒退避序列、Retry-After（秒数或 HTTP-date）解析
  src/tracker.ts      flush 触发（20 条/10 秒/进后台/冷启动）、重试调度、成功删除、重启补报
  src/transport.ts    HttpTransport（fetch）与 WxTransport（wx.request）
  tests/              4 个 spec、27 个用例（vitest）
server/
  app/main.py         create_app（注入 engine 与去重存储）、POST/GET /api/v1/track/events
  app/models.py       tracking_event 表：id、event_id、name、org_id、site_id、ts、props 与统一审计字段
  app/dedup.py        InMemoryDedupStore（仅测试替身）与 RedisZSetDedupStore（单 ZSET 滑窗）
  app/service.py      逐事件去重判定与入库，返回 accepted/stored/duplicates
  app/config.py       只从环境变量读取 TRACK_DATABASE_URL / TRACK_REDIS_URL
  tests/              15 个用例（pytest），支持 SQLite/内存离线运行，也支持真实 PostgreSQL 16 + Redis
docs/checks/          真实测试输出、类型检查输出、AC 台账
scripts/run-all.ps1   Windows 下一键复跑全部检查并落日志
```

## 运行与测试

### SDK

```powershell
cd sdk
npm install
npx vitest run
npx tsc --noEmit
```

真实输出（`docs/checks/sdk-test.log`，其中本机工程绝对路径归一化为 `<repo>`，其余逐字保留）：

```text
 RUN  v2.1.9 <repo>/sdk

 ✓ tests/backoff.test.ts (6 tests) 10ms
 ✓ tests/buffer.test.ts (8 tests) 15ms
 ✓ tests/exactly-once.test.ts (3 tests) 60ms
 ✓ tests/tracker.test.ts (10 tests) 147ms

 Test Files  4 passed (4)
      Tests  27 passed (27)
   Duration  4.83s
```

类型检查（`docs/checks/sdk-typecheck.log`）：`tsc --noEmit` 无诊断，退出码 0。

### 服务端：离线模式（SQLite + InMemoryDedupStore）

不设置任何环境变量即可跑：

```powershell
cd server
python -m pip install -r requirements.txt
python -m pytest -q
```

真实输出（`docs/checks/server-test-offline.log`）：

```text
12 passed, 3 skipped in 0.58s
```

离线运行只覆盖 API 契约、参数校验与事务行为；`InMemoryDedupStore` 是测试替身，服务端进程内的窗口不共享，**离线结果不代表 AC4**。3 个 skipped 就是仅面向真实 Redis 的去重用例（`server/tests/test_redis_store.py`），未配置 `TRACK_REDIS_URL` 时按设计跳过。

### 服务端：真实 PostgreSQL 16 + Redis（AC4 证据来源）

把 `TRACK_DATABASE_URL` 设为 PostgreSQL 16 的 SQLAlchemy URL（驱动使用 `psycopg`，形如 `postgresql+psycopg://<用户>:<密码>@<主机>:<端口>/<库名>`），把 `TRACK_REDIS_URL` 设为 Redis URL（建议独立 db）：

```powershell
cd server
$env:TRACK_DATABASE_URL = "<PostgreSQL 16 连接串>"
$env:TRACK_REDIS_URL = "<Redis 连接串>"
python -m pytest -q
```

真实输出（`docs/checks/server-test-pg-redis.log`，2026-12-06 在本机 PostgreSQL 16.16 与 Redis 3.0.504 上实跑）：

```text
15 passed in 25.88s
```

只跑 Redis 去重与滑窗用例（`docs/checks/server-test-redis-window.log`）：

```text
tests/test_redis_store.py::test_markers_live_in_one_sorted_set_with_a_window_ttl PASSED [ 33%]
tests/test_redis_store.py::test_sliding_window_dedupes_until_24h_then_accepts_again PASSED [ 66%]
tests/test_redis_store.py::test_api_stores_one_row_while_the_window_is_open PASSED [100%]
======================== 3 passed, 1 warning in 4.47s =========================
```

去重窗口用例不真的等 24 小时：存储接受可注入时钟，用例把时钟推进 23 小时、24 小时与 25 小时，验证窗口内判重、窗口后重新接收。滑窗用例通过 HTTP 接口上报同一 `event_id`：首次入库，23 小时与 24 小时重复，25 小时重新入库，并断言前三次只入库 1 行、窗口后共 2 行。

### 服务端启动（本地演示）

```powershell
cd server
$env:TRACK_DATABASE_URL = "<PostgreSQL 16 连接串>"
$env:TRACK_REDIS_URL = "<Redis 连接串>"
$env:TRACK_CREATE_TABLES = "1"     # 首次演示时建表；生产由平台迁移任务负责
python -m uvicorn app.asgi:app --port 8081
```

采集接口契约：

```text
POST /api/v1/track/events
{"events":[{"event_id":"<uuid>","name":"page_view","ts":1700000000000,"props":{},"org_id":null,"site_id":null}]}
-> 200 {"accepted":1,"stored":1,"duplicates":0,"duplicate_event_ids":[],"request_id":"<uuid>"}
```

同一批重放时返回 `accepted` 不变、`stored` 为 0、`duplicates` 等于批大小。`GET /api/v1/track/events?limit=50` 返回入库总数与明细，供集成方核对；`GET /healthz` 供探活。

## 安全说明

- 服务端配置（数据库与 Redis 连接串）只从环境变量读取，代码与仓库内不含任何密钥、口令或令牌；
- `InMemoryDedupStore` 只是测试替身，生产部署使用 Redis 后端，窗口由所有 API 进程共享。

## 关键实现说明

1. **缓冲与持久化**：`EventBuffer` 每次变更立即写回 `trk_queue`，载荷是 `{"v":1,"dropped":<累计丢弃数>,"events":[...]}`；累计丢弃数另外写入独立键 `trk_dropped`，队列载荷损坏或清空时仍能读回，重启后从该值继续累加。超过 500 条时从队头丢弃并累加计数。存储损坏（非 JSON）时清空队列并重建，不抛异常。
2. **三个上报时机**：`track()` 后队列长度达到 20 立即 flush；`start()` 注册 10 秒周期定时器；小程序 `onHide` 调 `handleAppHide()` 立即 flush。`start()` 时若缓冲非空，先补报再进入周期。
3. **退避与 429**：`backoffDelay(1..n)` 返回 2/4/8/16/32/60 秒，第 6 次后保持 60 秒；`SendResult.retryAfterMs` 非空时（来自 429 的 `Retry-After`，支持秒数与 HTTP-date）直接按该值等待。重试复用同一批 `event_id`，服务端去重保证不重复入库。
4. **服务端单 ZSET 滑窗**：键为 `trk:dedup:z`，`ZADD key NX score=now+86400000 member=event_id`，返回 1 表示窗口内首次出现、0 表示重复；每次调用先用 `ZREMRANGEBYSCORE key -inf (now` 清理严格过期的成员，再对键 `EXPIRE` 25 小时兜底。`ZADD NX` 是原子操作，多进程并发写同一 `event_id` 只有一个赢家。因清理是开区间，恰好 24 小时整点仍判重复，严格超过 24 小时才重新接收。
5. **入库字段**：`tracking_event` 含 `id/event_id/name/org_id/site_id/client_ts/props/created_at/created_by/updated_at/deleted_at`，满足平台统一字段约定（`ts` 为端侧毫秒时间戳，服务端落库为 `client_ts`）。

## 逐条 AC 与证据

| AC | 判据 | 实现与证据 | 实测 |
| --- | --- | --- | --- |
| AC1 断网恢复后全部事件只送达一次 | 模拟断网期间事件留在缓冲，恢复后只入库一次 | `sdk/tests/exactly-once.test.ts`：断网 4 次失败（0/2/6/14 秒）→ 恢复后第 5 次成功；`server/tests/test_ingest_api.py::test_replayed_batch_is_accepted_but_stored_once` 重放同一批只入库一次 | 20 个事件、5 次尝试、成功批 20 个唯一 id、缓冲清零；重放批 `accepted=3 / stored=0 / duplicates=3`、库中 3 行 |
| AC2 缓冲超 500 条丢弃最旧并计数 | 第 501 条挤掉第 1 条，计数 +1 且跨重启保留 | `sdk/tests/buffer.test.ts` 的溢出、上限、`trk_dropped`、损坏恢复用例；`sdk/tests/tracker.test.ts` 的上限与重启用例 | 500 条时 `dropped=0`；再进 1 条后 `dropped=1`、队首由 `seed-0000` 变为 `seed-0001`；连进 3 条后 `dropped=3`、队首 `seed-0003`；新实例读取 `trk_dropped` 后仍为 1，再溢出一次变为 2，`trk_dropped=2` |
| AC3 退避序列与 429 Retry-After | 失败间隔严格为 2/4/8/16/32/60 秒；429 按响应头等待 | `sdk/tests/backoff.test.ts` 的序列断言；`sdk/tests/tracker.test.ts` 记录每次尝试的虚拟时间戳 | 尝试时刻 `0, 2000, 6000, 14000, 30000, 62000, 122000` 毫秒；429 带 `Retry-After: 7` 时下一次尝试恰在 7000 毫秒 |
| AC4 同一 event_id 只入库一次（真实 Redis） | 单 ZSET 滑窗判重，重复计入 accepted 但不入库；窗口后重新接收 | `server/tests/test_ingest_api.py` 的批次重放、批内重复、窗口过期用例；`server/tests/test_redis_store.py` 的 ZSET 结构、滑窗与接口级入库行数用例 | 重放批 `accepted=3, stored=0, duplicates=3`；批内重复 `accepted=3, stored=2, duplicates=1`；滑窗 H0 入库、H23 与 H24 重复、H25 重新入库，前三次库中 1 行、窗口后 2 行；键类型 `zset`、成员分值等于首次时间 + 24 小时、TTL 不超过 90000 秒 |

逐条状态台账见 `docs/checks/ac-states.log`（固定字段：AC、检查项、期望、实测、证据）。

## 真实实测值汇总

- SDK：4 个 spec、27 个用例全部通过，退出码 0，耗时 4.83 秒；`tsc --noEmit` 无诊断、退出码 0。
- 服务端离线：12 passed、3 skipped，退出码 0，耗时 0.58 秒（仅 API/事务，不代表 AC4）。
- 服务端 PostgreSQL 16.16 + Redis 3.0.504：15 passed，退出码 0，耗时 25.88 秒；其中 Redis 去重 3 个用例 4.47 秒。
- 以上数字来自 `docs/checks/` 下五份原始日志，未做人工修饰（仅把本机工程绝对路径替换为 `<repo>`）。

## 与 S3-MINI 的对接点（当前用适配层桩住）

- 小程序入口创建 `Tracker`：`storage` 用 `new WxStorage(wx)`，`transport` 用 `new WxTransport(wx)`，`endpoint` 指向采集接口；`batchSize=20`、`flushIntervalMs=10000` 为默认值，可按平台配置覆盖。
- 埋点调用点：业务页面调用 `tracker.track("<事件名>", { ... })`，`org_id`/`site_id` 从登录态传入构造参数；`app.onHide` 调 `tracker.handleAppHide()`。
- 采集接口：`POST /api/v1/track/events`，字段见上；事件到达后由数据中台消费 `tracking_event`，本仓库不实现下游 ETL。
- 鉴权/网关：采集接口未内置鉴权，按平台约定由网关补齐，SDK 侧预留 `HttpTransport` 的额外请求头参数。

## 已知边界

- 去重窗口是 24 小时单 ZSET 滑窗：恰好 24 小时整点仍判重复，严格超过 24 小时后同一 `event_id` 才会被重新接收，这是需求「24 小时窗口」的直接含义，因此 `tracking_event.event_id` 只建普通索引，不建唯一约束。
- `event_id` 去重依赖 Redis 的可用性；Redis 被清空后窗口内可能重复入库，需以 Redis 持久化策略兜底，本仓库不实现本地补偿。
- 服务端单批最多 500 个事件；SDK 默认每 100 个一批顺序发送，超大批次不会一次打满接口。
- 本地 Redis 为 3.0 版本，不支持 `HELLO` 握手；`build_redis_client` 显式使用 RESP2，并在驱动不支持 `protocol` 参数时回退。
- 小程序后台定时器会被系统节流，SDK 以 `onHide` 主动 flush 覆盖该场景；未实现后台定时唤醒。
- 数据库迁移：本单交付用 `metadata.create_all`（`TRACK_CREATE_TABLES=1`）建表，正式并入平台时由平台基线 Alembic 统一生成迁移脚本。