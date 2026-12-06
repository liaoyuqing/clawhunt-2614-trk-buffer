# 证据索引

| 文件 | 内容 |
| --- | --- |
| `docs/checks/sdk-test.log` | `npx vitest run` 原始输出：4 个 spec、27 个用例通过，4.83 秒 |
| `docs/checks/sdk-typecheck.log` | `npx tsc --noEmit` 无诊断、退出码 0 |
| `docs/checks/server-test-offline.log` | 无中间件环境（SQLite + 进程内去重替身）12 passed、3 skipped，0.58 秒；只验证 API/事务，不代表 AC4 |
| `docs/checks/server-test-pg-redis.log` | PostgreSQL 16.16 + Redis 3.0.504 上 15 passed，25.88 秒 |
| `docs/checks/server-test-redis-window.log` | 仅 Redis 去重与滑窗 3 个用例，4.47 秒（AC4 直接证据） |
| `docs/checks/ac-states.log` | 逐条 AC 的检查项、期望、实测与证据路径 |

日志中的本机工程绝对路径已归一化为 `<repo>`，测试计数、耗时与断言值均为原始输出。复跑方式见仓库根目录 README。