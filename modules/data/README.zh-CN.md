# Data 模块

`modules/data` 为应用提供一个 `Data` 实例：一个已配置的后端资源（目前为 SQLite、PostgreSQL 和
MongoDB），它具有显式、可 await 的 `open()`/`close()` 生命周期、同步模型声明，以及受管理的
native API + raw-driver 逃生出口。构造绝不执行 I/O，只有 `open()` 会执行。

SQLite 适配器不需要任何驱动（`bun:sqlite` 随 Bun 提供）；PostgreSQL 与 MongoDB 通过动态
`import()` 加载各自驱动，因此使用方只需安装自己用到的那一个。

## 设计目标

- **一个 `Data` 实例 = 一个后端资源。** 不是连接注册表。
- **显式生命周期。** 没有自动或惰性连接；`open()`/`close()` 是唯一的进入和退出方式。
- **可移植的模型契约。** 声明在不同后端上保持相同；每个适配器负责在自己的 driver 上实现该契约。
- **受管理的 native API + 最终 raw 逃生出口**，用于可移植契约无法表达的需求。
- **适配器是纵向切片。** 每个后端拥有自己的 driver、schema 检查和 codec；在第二个关系型适配器真正需要之前，
  不会预先构建共享的“通用 SQL”层。

## PostgreSQL

请在消费应用中安装可选驱动：

```sh
bun add pg
```

```js
const data = new Data({ name: 'events', dialect: 'postgres', url: process.env.DATABASE_URL });
```

`pg` 通过动态 import 加载，因此 SQLite 消费者不需要它。缺少驱动时，`open()` 会失败并给出安装命令。PostgreSQL
schema 会在首次 model 使用时验证；不兼容的已有表会以 `schema_drift` 被拒绝，绝不自动迁移。可移植的 `startsWith`
仅承诺 ASCII 范围内的大小写不敏感匹配；不承诺非 ASCII 大小写折叠。可移植行会被冻结，`orderBy` 升序时将 null
置前、降序时将 null 置后。

直接运行 PostgreSQL 演练（需要一个可达的服务器——启动命令见该 demo 自身的错误提示）：

```bash
bun demos/16.data/postgres.js
```

## MongoDB

请在消费应用中安装可选驱动：

```sh
bun add mongodb
```

```js
const data = new Data({
  name: 'events',
  dialect: 'mongo',
  url: process.env.MONGO_URL,
  database: 'app',
});
```

`mongodb` 通过动态 import 加载，因此 SQLite/PostgreSQL 消费者不需要它。缺少驱动时，`open()` 会失败并给出
安装命令（`bun add mongodb`）。MongoDB 没有列/表目录可用于校验声明，因此 schema 校验改为在每个 database 内
保存一份自描述的元数据快照（集合 `__data_schema`），记录上一次被接受的声明，并在每次 `prepare()` 时比对；
声明的索引（含唯一性）还会额外对照 MongoDB 自身的实时 `listIndexes()` 目录进行交叉校验，独立于该元数据——
单独 drop 或修改一个真实索引，即使不改动元数据，也会以 `schema_drift` 让校验失败。只要该元数据文档还在，
两条校验路径都绝不会自行迁移或修复任何东西——发现不一致只会报告，不会修好。这份保护恰好有一个漏洞，而且
它不是一条"修复"路径：MongoDB 没有实时列目录，所以一旦元数据文档丢失或被手动删除，下一次 `prepare()` 就
无法区分"从未 prepare 过"与"曾经 prepare 过但记录没了"，会把它当作首次使用，静默接受新的声明作为全新基线——
并（重新）创建该声明要求的任何索引，包括那个其实是被真实 drift 掉的索引。因此丢失元数据确实会让被 drop 掉
的索引重新出现，但那只是"忘记了 drift 曾经发生过"的副作用，而不是一项刻意提供的保证。请勿手动删除
`__data_schema` 文档。框架拥有的 `id` 是一个普通字符串，以 MongoDB 自身的 `_id` 存储
（绝不以 `ObjectId` 暴露）；`updateById()` 使用单次原子 `findOneAndUpdate`——绝不是先读后写。这一原子性是在
两个真实连接的并发调度下证明的，不是在同一事件循环上互相竞争的两个 `Promise`——但与 SQLite/PostgreSQL 适配器
自己的并发测试不同，本适配器不声称服务端存在可观察的物理重叠（一个可观察的锁等待窗口）：这是一个没有副本集
的单机 MongoDB 实例，因此人为制造这种窗口的唯一手段 `session.startTransaction()` 不可用；而单次原子
`findOneAndUpdate` 本身也不存在"先读后写"的窗口可供重叠。本适配器自己的并发测试证明的结论更窄，但依然真实：
在两个独立连接的并发调度下，这次原子 CAS 的*顺序结果*是正确的（一次写入获胜，另一次得到 `conflict`，
失败一方的数据原封不动）——但这并不等于物理重叠本身。这项特性的物理重叠证据由 SQLite/PostgreSQL 适配器提供
（完整论证与负控见 `tests/modules/data/mongo-adapter.test.js`）。

本适配器与 SQLite、PostgreSQL 适配器钉死同样三条可移植语义：

- 可移植的 `startsWith` 仅承诺 ASCII 范围内的大小写不敏感匹配；不承诺非 ASCII 大小写折叠。
- `orderBy` 升序时将 null 置前、降序时将 null 置后。
- 可移植行会被冻结。

直接运行 MongoDB 演练（需要一个可达的服务器——启动命令见该 demo 自身的错误提示）：

```bash
bun demos/16.data/mongo.js
```

## 当前状态

当前可用：

- `new Data(config)`：同步、零 I/O。SQLite 的 `config` 为 `{ name, dialect: 'sqlite', file? }`（`file` 默认为
  `:memory:`）；PostgreSQL 为 `{ name, dialect: 'postgres', url, options? }`（见上文“PostgreSQL”）；MongoDB
  为 `{ name, dialect: 'mongo', url, database, options? }`（见上文“MongoDB”）。
- `await data.open()`：建立后端会话。
- `await data.close()`：幂等且终结；已关闭的 `Data` 实例不能重新打开。始终可用，包括 `open()` 调用仍在进行时。
- `data.model(name, definition)`：同步、零 I/O，可在 `open()` 前后调用。它返回一个公开的 `Model` 句柄。一个模型
  名称只能在每个 `Data` 实例上声明一次；重复声明（即使完全相同）会同步抛错。句柄会在首次命令时绑定并准备其 store，
  因此在 `open()` 前调用命令会以 `not_connected` 拒绝。
- `data.context({ as? })`：返回一个注入已冻结、仅命令模型视图的 Step。默认 key 为 `data.name`；`as` 选择另一个安全、
  非保留 key。请求 context 中已经存在的 key 会被拒绝，而不会被静默替换。
- `data.native` / `data.raw`：仅在 `open()` 后可用；在 open 前、close 后或 open/close 进行中会抛出
  `DataError('not_connected')`。读取 `data.native` 会返回一个稳定的、由生命周期拥有的 facade，其每个方法都会在每次
  调用时重新检查相同 gate——在 `open` 时读取的引用在 `close()` 开始后会和新的读取一样继续受 gate 约束，而不是只有
  产生该引用的读取受约束。对于 SQLite，`data.raw` 是 `bun:sqlite` 的 `Database` 实例——最终的、只读的逃生出口；
  调用方不得关闭它或以其他方式使 `Data` 管理的连接状态失效。
- `data.native.query(sql, params?)` / `data.native.run(sql, params?)`（SQLite）：在与模型写入使用的相同连接和相同的
  单事务协调器模型上执行任意 SQL（见下文“内部 SQLite 事务共享”）。顶层语句会与显式事务排队，但在 SQLite **自动提交**
  模式下执行：它们不会开始 `BEGIN`，因此 `await data.native.run('VACUUM')` 等合法 native 语句可以工作。`sql` 必须是
  非空字符串，`params`（如提供）必须是可绑定值的数组（`string | number | boolean | bigint | null | Uint8Array`）；任何
  一个错误都会在任何 driver 调用前同步抛错。`query()` 完全按 driver 产出的方式返回行——普通的
  `Record<string, unknown>`，**不是**模型解码后的行——因为 native SQL 是任意且未建模的（例如 `boolean` 字段会返回
  SQLite 自己的 `0`/`1`）。`run()` 不返回任何内容。两者都以与模型写入相同的方式映射 driver 失败，见下文“错误语义”。
- `data.native.transaction(fn)`（SQLite）：在一个真实事务中运行 `fn`。`fn` 收到它自己的 `tx`（与
  `query`/`run`/`transaction` 具有相同形状），该 `tx` 绑定到该事务；必须使用 `tx`，而不是外部 `data.native`，来执行
  必须落在事务内的语句。该事务仅在 `fn` 返回的 promise settle 后才提交；任何拒绝——包括在 `await` 之后抛出的错误——
  都会回滚整个事务。当 ROLLBACK 清理成功时，`fn` 自己的错误会**原样**重新抛出（绝不会被吞掉或重写为 `DataError`）；
  如果 ROLLBACK 清理本身失败，事务会以其规范化的 `DataError` 拒绝，并把 driver 错误保留为 `cause`。`tx` 会在事务
  settle 的瞬间变为过期状态——对一个此后仍被保留的 `tx` 引用继续调用 `query()`、`run()` 或 `transaction()` 会抛出
  `DataError('invalid_data')`。嵌套——在 `fn` 内通过 `tx` 或回到 `data.native` 发起第二次 `transaction()`——会以与嵌套
  模型写入相同的方式被拒绝（`DataError('invalid_data')`，"nested SQLite transactions are not supported"）；SQLite 对每个
  连接只有一个 writer，因此第二个事务必须等第一个提交后才能打开。

### 内部 SQLite 事务共享

`data.native` 的 SQLite 实现与内部模型写入路径共享完全相同的每会话事务协调器——特意不设置第二个协调器。一个
`native.query()`/`run()`/`transaction()` 调用会排在该连接上当前已打开的任意事务（native 或模型写入）之后，而不是与它
竞争；SQLite 对每个连接仅有一个 writer，所以这让 native SQL 和模型写入能够安全地交错执行。

### 受管理 native SQL 的错误语义

`native.query/run/transaction` 会通过与模型写入相同的映射规范化 SQLite driver 失败，并且无论三个方法中的哪一个
（或事务内的 `tx`）接触 driver，均在相同的时点这样做——相同的错误 SQL 无论从哪个入口运行，都会生成相同的
`DataError` code：

- 被另一个连接持有的锁（`SQLITE_BUSY`/`SQLITE_LOCKED`）映射为 `DataError('busy')`。
- 唯一/主键约束冲突映射为 `DataError('unique_violation')`。
- driver 拒绝的其他任何内容——包括 SQLite 报告为没有 `code` 的普通语法错误——映射为带有原始错误作为 `cause` 的
  `DataError('invalid_data')`。
- 非 driver 错误（同步校验 `TypeError`、过期句柄 `DataError`，或 `transaction()` 内 `fn` 自己抛出的错误）绝不会被
  此映射触及；当 ROLLBACK 清理成功时，它会完全按抛出的形式到达调用方。如果 ROLLBACK 清理失败，其规范化的
  `DataError` 优先，并将 driver 错误保留为 `cause`。

尚未实现：

- 可观测性：`native` 调用尚不会发出仅元数据的 observation event（见 `internal/ports.ts` 的 `Observer` 占位符）——
  这是延后的、更广泛的 Bakery 生命周期和可观测性工作，不是本增量所接入的内容。
- 由宿主驱动且可 await 的关闭回调（例如 `open({ closeWith })` 向 Bakery 实例注册 `Data#close`，以便正在关闭的 Bakery
  可以在退出前 await 它）。这需要 Bakery 端的生命周期 API——一个可 await 的关闭回调注册表——而该 API 尚不存在；
  Bakery 自身更广泛的生命周期和可观测性 API 将在后续工作中处理。在该 API 落地前，`Data` 仅支持手动
  `await data.close()`。

## 使用方法

```ts
import Data, { DataError } from '#modules/data';

const data = new Data({ name: 'demo', dialect: 'sqlite', file: ':memory:' });
const posts = data.model('post', { fields: { title: 'string', published: 'boolean' } });

await data.open();

const created = await posts.create({ title: 'Hello', published: false });
await posts.findById(created.id);
await posts.findOne({ where: { title: 'Hello' } });
await posts.findMany({ where: { published: false }, orderBy: { createdAt: 'desc' }, limit: 20 });
await posts.count({ where: { published: false } });
await posts.exists({ where: { title: 'Hello' } });
await posts.updateById(created.id, { published: true }, { revision: created.revision });
await posts.deleteById(created.id);

await data.close(); // 幂等
```

`create`、`findById`、`findOne`、`findMany`、`updateById` 和 `deleteById` 都是 async。每一行新建记录都有框架拥有的
`id`、`revision`（初始为 `1`）、`createdAt` 和 `updatedAt`。时间戳是 epoch 毫秒。Bun 提供时，`id` 使用 UUIDv7，
否则使用字典序按时间排列的时间戳加随机 UUID 后备方案。应用不得提供或 patch 系统字段。声明值严格限制为：字符串、
有限数、布尔值、JSON 值、字符串数组和可空的 `null`；未知字段、继承/非 plain 输入、`undefined`、函数、symbol、
BigInt、非有限数和循环 JSON 值均以 `invalid_data` 拒绝。JSON 或字符串数组字段不得包含稀疏空洞（例如
`new Array(1)`，或只设置下标 `2`）——每个下标都必须是自有属性，否则该字段以 `invalid_data` 拒绝。

**可空表示"可以显式为 `null`"，而不是"可选"。** `'string?'` 只是放宽了取值范围，并不允许省略该字段。
`create()` 对遗漏的可空字段会像遗漏非空字段一样拒绝，报 `invalid_data: missing required field "..."`——
要存储"缺省值"请显式写 `field: null`。这是刻意设计：每个后端（SQLite、PostgreSQL、MongoDB）都存储
同一种完整行结构，避免可空字段在一个后端是"存在且为 null"，在另一个后端却干脆"不存在"的分叉。

```ts
bakery.add(data.context());
bakery.add(async (context) => {
  await context.demo.post.findMany({ where: { published: true } });
});
```

context 视图直接使用声明的模型名称（`context.demo.post`），已冻结，并且只暴露八个 Model 命令（`create`、`findById`、`findOne`、`findMany`、`count`、`exists`、`updateById`、`deleteById`）。它绝不包含
`native` 或 `raw`；重复或框架拥有的 key 均为错误。

这遵循与 `demos/16.data/index.js` 相同的演练；直接运行它：

```bash
bun demos/16.data/index.js
```

### 错误语义

- 在 `open()` 前、`close()` 后，或 `open()`/`close()` 调用进行中调用 `data.native`/`data.raw` 会抛出 code 为
  `'not_connected'` 的 `DataError`。
- 从任意非刚构造的状态第二次调用 `open()` 会抛出普通 `Error`，而不是 `DataError`——这是调用方驱动生命周期时的
  顺序错误，不是因缺少连接而失败的操作。
- `close()` 不会因被调用多次而抛错；即使从未调用 `open()`，也可在 `finally` 块等场景中防御性地安全调用。
- 从 `data.model()` 本身声明重复模型名称会同步抛出 `TypeError`。
- 命令参数本身的错误——坏 `id`、坏 `patch`/`options` 形状，或 `where`/`orderBy`/`limit`/`offset` 的错误（未知
  字段、错误的操作符、值类型不匹配、超范围的 `limit`、负数 `offset` 等）——都会在创建任何 Promise 之前同步抛出
  `TypeError`：`findMany`/`findOne`/`findById` 会预先针对模型已在内存中的字段声明解析完整的查询 DSL，不需要
  等待任何 I/O 就能判定。`limit` 默认 `50`，必须在 `1` 到 `200` 之间；`offset` 必须是非负整数。
- 无效的 Model *数据*——create/update 载荷的字段值——会从异步 I/O 路径以 `DataError('invalid_data')` 拒绝，因为
  这要依据后端最终存储的内容来判定。`updateById()` 对缺失记录以 `not_found` 拒绝，对未成功的预期 revision 以
  `conflict` 拒绝；`deleteById()` 对不存在的记录则返回 `false`。

### 内部 SQLite where 语义

内部 SQLite store 将 `{ in: [] }` 视为匹配零行的谓词。未知字段名（包括 `toString` 等继承名称）是无效数据，
而不是空查询。
