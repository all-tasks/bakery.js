# INC-3 fix-1 核销报告

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| BLOCKER-1 | 已关闭 | `id TEXT PRIMARY KEY NOT NULL`；真实库覆盖 NULL id、缺 PK、双向 nullability drift。 |
| BLOCKER-2 | 已关闭 | catalog 验证 partial、表达式列、排序和 collation；partial 与 NOCASE 均为 `schema_drift`。 |
| BLOCKER-3 | 已关闭 | 长度前缀索引名消除碰撞；SAVEPOINT 包住 table 和全部 indexes，失败后无残留。 |
| BLOCKER-4 | 已关闭 | 新增 backend-neutral resolver 与显式 `op` 联合；错误均为带 `TypeError` cause 的 `invalid_data`。 |
| WARNING-1 | 已关闭 | 语义匹配消费实际索引名；完整自定义名 unique index 无 extra warning。 |
| WARNING-2 | 已关闭 | 真实 SQLite 分支测试覆盖 drift、锁、转义、NULL、类型错配与三个 unsupported 写占位。 |
| NIT-1 | 已关闭 | 中英文 README 各合并为一条同构状态说明。 |

## 实现范围

- `internal/query.ts` 将公开 where、orderBy、limit、offset 归一化；ports 中的 where 是已解析的显式联合。
- SQLite 编译层只消费 resolved query，不再按对象形状猜测操作符；codec 拒绝 boolean、非有限 number、非法 array/json 的静默转换。
- schema 校验比较每个声明字段的实际 nullability，验证 system id 的 PK 与 NOT NULL，并消费兼容的实际索引名。
- 缺表创建使用 SAVEPOINT；索引名编码 storage、unique 和完整字段序列。

## 验证证据

| 命令 | 真实输出摘要 |
| --- | --- |
| `bun test tests/modules/data-next` | 131 pass / 0 fail / 276 expect |
| `bun demos/18.data-next/index.js` | demo 完成，SQLite memory database cleanly closed |
| `bun run typecheck && bun run biome:check` | 均 exit 0；Biome 155 files 无问题 |
| `bun run size && bun run lang` | 146 files；仅两个既有 frozen；203 files / 0 violating |
| `bun test tests/architecture` | 18 pass / 0 fail |
| `bun run test` | 207 pass / 3 skip / 1 todo |
| `bun run test:all` | 331 pass / 156 skip / 0 fail / 924 expect |

## Concerns

- 无已知缺口；公共 Model API 仍未实现，未在本修复范围内改变。
