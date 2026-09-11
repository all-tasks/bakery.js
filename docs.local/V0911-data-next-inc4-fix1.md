# INC-4 fix-1 核销报告

基线 commit `27ad7ed`；本报告与修复同处一条提交，未 push。判据：`docs.local/R0911-data-next-inc4-codex-review.md`、
任务书 `.local/R0911-data-next-inc4-fix1.brief.md`。半成品（Codex 中断留下的 4 个改动文件）经探针验证后**保留**，
未回退：其 async-await + token 方向正确，仅泛型与收尾项需要修（见下）。

## 逐条核销

| 评审项 | 结论 | 证据 |
| --- | --- | --- |
| BLOCKER-1 owner 等待 async settle + 句柄失效 | 已关闭 | `transaction.ts`：`run()` 先 `await operation(transaction)` 再 COMMIT，catch 中 ROLLBACK；句柄由 owner 用 per-run `Symbol` token 生成，`query`/`run`/statement 每次调用校验 token。独立探针 `bun .local/probe/inc4-fix1-probe.js`：async 回调 await 后抛错 → `rowsAfterAsyncThrow=0`、错误 `===` 原样透传；COMMIT 后 `statement.get()` / `handle.query()` / `handle.run()` 全为 `invalid_data: ... no longer active`；ROLLBACK 后句柄同样失效且 owner 可重入（`reentryAfterRollback:"reentered"`）。 |
| BLOCKER-1 模型写入与 native 共用同一 owner | 已关闭 | `open.ts` 只构造一个 `SqliteTransactionOwner`，同一实例注入 store（`bindModel`）并经 `session.transactionOwner()` 暴露为内部 seam（`index.ts` 不导出）。用例「routes model writes through the owner the session already injected」：owner 事务内 `store.insert()` 被同 owner 判为 `nested SQLite transactions are not supported`（若有第二份事务状态不会得到该错误），回滚后 store 仍可写。 |
| BLOCKER-2 空 catch | 已关闭 | `rollback(): boolean` 返回明确结果（成功 `return true`；失败 `console.warn` + `return false`），调用处按结果决定保留原始错误。两条钉死用例：BEGIN 失败时 `calls === ['BEGIN IMMEDIATE']`（不 ROLLBACK）+ owner 之后可用；ROLLBACK 失败时 `calls === ['BEGIN IMMEDIATE','ROLLBACK']`，回调错误原样透出、句柄清空、owner 之后仍可用。 |
| WARNING-1 真实并发 | 已关闭 | 新增 `sqlite-write-race.worker.js` + `sqlite-write-race.fixture.js`：`node:worker_threads` 双线程各自连接，`SharedArrayBuffer`+`Atomics` 两道栅栏（ready→go）后方可写。写竞争用例：`exit=[0,0]`、`gate.ready=2`、`gate.go=2`、outcome 恰为 `['conflict','updated']`、终态仅一行且 `revision=2 / updatedAt=2 / title=胜者`；删除竞争用例：先读 revision=1（`readDone`）→ 另一连接删除（`deleteDone`）→ 按旧 revision 更新得 `conflict`，终态 0 行。 |
| WARNING-2 判别力 / owner 一致性 | 已关闭 | 负路径改为 `captureDriverError()` 先单独捕获并断言（`instanceof Error`、`not instanceof DataError`、`SQLITE_CONSTRAINT_NOTNULL` / `SQLITE_CONSTRAINT_UNIQUE`、syntax `name==='SQLiteError'`）后再调 `sqliteError()`，自捕获通过路径消失；补 commit 后 handle+statement 失效、rollback 后失效、异常后可重入、以及异步提交前对第二连接不可见（`visibleDuringCallback=0`）。 |
| WARNING-3 README 链接 | 已关闭 | `README.md:4`、`README.zh-CN.md:4` 同改为 `docs.local/V0911-data-next-inc4-fix1.md`（中英同步）。 |
| NIT-1 `open.ts` 文件头 | 已关闭 | 头注释改为 store 已组合 prepare/read/write，仅 managed-native 仍 unsupported。 |

## 验证证据（命令 → 真实输出）

| 命令 | 输出摘要 |
| --- | --- |
| `bun test tests/modules/data-next` | exit 0；149 pass / 0 fail / 352 expect（7 files，新增 8 例） |
| `bun test tests/modules/data-next/sqlite-write.test.js` | exit 0；17 pass / 0 fail，两条 Worker 竞争用例 22 ms / 19 ms |
| `bun demos/18.data-next/index.js` | exit 0；`:memory:` database closed, no files left behind |
| `bun run typecheck` | exit 0（删除了条件类型泛型 `Params extends any[] ? Params : [Params]`，参数统一为 `SQLQueryBindings[]`；无 `as any` / `@ts-ignore` / `@ts-expect-error`） |
| `bun run biome:check` | exit 0；160 files，No fixes applied |
| `bun run size` | exit 0；151 files（134 excellent / 15 acceptable / 1 warning / 1 critical），超标仅两个既有 exempt |
| `bun run lang` | exit 0；209 files，0 violating |
| `bun test tests/architecture` | exit 0；18 pass / 0 fail |
| `bun run test` | exit 0；20 files passed；207 pass / 3 skip / 1 todo |
| `bun run test:all` | exit 0；349 pass / 156 skip / 0 fail / 1000 expect（505 tests / 26 files） |

## Concerns

- 保留 Codex 半成品中的 `await transactions.run(...)`：缺了它，owner 的 rejection 会绕过
  `write.ts` 的 `sqliteError()` 映射，属本次修复的一部分而非无关改动。
- 事务内抛出的语法错误带 `code === undefined`，不经 `isSqliteDriverError` 条件映射而原样透传；
  `write.ts` 的 catch 仍会把它映射为 `invalid_data`，对外行为不变，故未扩大改动范围。INC-5 直接消费
  owner 时需留意该分支。
- 公共 Model API 仍未实现；本轮未改变公开导出面（`index.ts` 无新增符号）。
