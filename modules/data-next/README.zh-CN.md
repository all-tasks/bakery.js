# Data 模块

> **状态：** 增量实现中。本 README 只描述当前真实已实现的内容。当前增量的报告见
> `docs.local/V0911-data-next-inc5-implementation.md`；更早的报告记录了它之前的增量。

`modules/data-next` 给应用提供一个 `Data` 实例：一个已配置的后端资源（目前是 SQLite；
PostgreSQL 与 MongoDB 已声明但尚未实现），拥有显式、可 await 的 `open()`/`close()` 生命周期、
同步的 model 声明，以及受管理 native + raw driver 逃生口。构造过程不做任何 I/O —— 只有
`open()` 会。

## 设计目标

- **一个 `Data` 实例 = 一个后端资源**，不是连接注册表。
- **显式生命周期**。没有自动或惰性连接；`open()`/`close()` 是进出的唯一途径。
- **可移植的 model 契约**。声明在各后端间保持一致的写法；让契约在具体 driver 上成立是每个
  adapter 自己的职责。
- **受管理 native + 最终 raw 逃生口**，用于可移植契约无法表达的场景。
- **adapter 按垂直切分**。每个后端自己拥有 driver、schema inspection 与 codec；在真正出现第二个
  relational adapter 之前，不预先搭建"通用 SQL"共享层。

## 当前状态

已可用：

- `new Data(config)` —— 同步，零 I/O。SQLite 的 `config` 形如 `{ name, dialect: 'sqlite', file? }`
  （`file` 省略时默认为 `:memory:`）；`postgres`/`mongo` 的形状会在构造时做结构校验（校验通过，
  但使用会抛错 —— 见下文）。
- `await data.open()` —— 建立后端 session。
- `await data.close()` —— 幂等，且是终态：已关闭的 `Data` 实例无法重新打开。即使 `open()`
  仍在进行中，`close()` 也始终可用。
- `data.model(name, definition)` —— 同步、零 I/O，可在 `open()` 前后调用。同一个 `Data` 实例上
  一个 model 名只能声明一次；重复声明（即使内容完全相同）也会同步报错。**尚不会**返回可用的
  model 对象 —— 见下文。
- `data.native` / `data.raw` —— 只有 `open()` 之后才可用；在 open 之前、close 之后，或
  open/close 正在进行中访问会抛出 `DataError('not_connected')`。读取 `data.native` 得到的是一个
  稳定的、由生命周期拥有的 facade —— 它的每个方法在每次调用时都会重新检查同一个门禁：即使是
  在 `open` 期间读到的引用，一旦 `close()` 开始，同样会被拒绝，而不是只有重新读取 getter 才会
  被拒绝。对 SQLite 而言，`data.raw` 是 `bun:sqlite` 的 `Database` 实例 —— 最终的只读逃生口；
  调用方不得关闭它或以其它方式使 `Data` 管理的连接状态失效。
- `data.native.query(sql, params?)` / `data.native.run(sql, params?)`（SQLite）—— 在与 model
  写入共用的同一个连接、同一个事务协调器上执行任意 SQL（见下文"内部 SQLite 事务共享"）。顶层
  语句会与显式事务排队，但以 SQLite **autocommit** 模式运行：不会启动 `BEGIN`，所以
  `await data.native.run('VACUUM')` 这类合法 native SQL 可以执行。`sql` 必须是非空字符串，
  `params`（如提供）必须是可绑定值（`string | number | boolean | bigint | null | Uint8Array`）组成的
  数组；两者任一不满足都会在发起任何 driver 调用之前**同步**抛错。`query()` 返回的行完全是驱动
  原样产出的形状 —— 普通 `Record<string, unknown>`，**不是** model 解码后的行，因为 native SQL
  是任意且未建模的（例如一个 `boolean` 字段会以 SQLite 自身的 `0`/`1` 返回）。`run()` 不返回内容。
  两者对驱动失败的归一化方式与 model 写入一致 —— 见下文"错误语义"。
- `data.native.transaction(fn)`（SQLite）—— 在一个真实事务中运行 `fn`。`fn` 会收到绑定该事务的
  自有 `tx`（形状与 `query`/`run`/`transaction` 相同）；需要落在事务内的语句要用 `tx`，而不是
  外层的 `data.native`。只有 `fn` 返回的 promise settle 后才提交 —— 包括在某次 `await` 之后才
  抛错的情况 —— 任何拒绝都会回滚整个事务。若 ROLLBACK 清理成功，`fn` 自己的错误会**原样**重新
  抛出（不吞错、不改写成 `DataError`）；若 ROLLBACK 清理本身失败，事务则拒绝并返回其归一化的
  `DataError`，同时保留 driver error 作为 `cause`。事务一旦 settle，`tx` 立即失效 —— 之后再对留存的 `tx` 引用调用
  `query()`、`run()` 或 `transaction()` 都会抛出 `DataError('invalid_data')`。嵌套 —— 无论是通过
  `tx` 还是从 `fn` 内部再次触达
  `data.native` 发起的第二次 `transaction()` 调用 —— 都会与嵌套的 model 写入一样被拒绝
  （`DataError('invalid_data')`，"nested SQLite transactions are not supported"）：SQLite 每个
  连接只有一个写者，第一个事务提交前第二个无法开启。

### 内部 SQLite 事务共享

`data.native` 的 SQLite 实现与内部 model 写入路径共用完全同一个 per-session 事务协调器 ——
故意不存在第二个。`native.query()`/`run()`/`transaction()` 调用会排队等在该连接上任何正在进行
的事务（native 或 model 写入）之后，而不是与之竞争；SQLite 每个连接只有一个写者，这正是 native
SQL 与 model 写入能够安全交织的原因。

### managed native SQL 的错误语义

`native.query/run/transaction` 用与 model 写入相同的映射来归一化 SQLite 驱动失败，且不论是三个
方法中的哪一个（或事务内的 `tx`）接触了驱动，都在同一个位置完成映射 —— 同一条坏 SQL，无论从
哪个入口执行，都会得到相同的 `DataError` 代码：

- 另一个连接持有的锁（`SQLITE_BUSY`/`SQLITE_LOCKED`）映射为 `DataError('busy')`。
- unique/primary key 约束冲突映射为 `DataError('unique_violation')`。
- 驱动拒绝的其它一切 —— 包括 SQLite 完全不带 `code` 报告的纯语法错误 —— 映射为
  `DataError('invalid_data')`，原始错误作为 `cause`。
- 非驱动错误（同步校验产生的 `TypeError`、失效句柄的 `DataError`，或 `transaction()` 中 `fn`
  自己抛出的错误）在 ROLLBACK 清理成功时不会被这套映射触碰，会原样到达调用方。若 ROLLBACK
  清理失败，其归一化的 `DataError` 优先返回，并保留 driver error 作为 `cause`。

尚未实现：

- 公共 `Model` 对象尚不可用。SQLite 已有内部 prepare/read/write 支持、adapter 拥有的事务协调器，
  现在也有了 managed native SQL，但仍没有可以调用 `find`/`insert` 等方法的可移植 model 对象。
- PostgreSQL 与 MongoDB 的 session。它们的配置形状能通过校验，但 `open()` 会抛出
  `DataError('unsupported')`。
- 可观察性：`native` 调用尚不会发出 metadata-only 的观察事件（见 `internal/ports.ts` 的
  `Observer` 占位类型）—— 这是被推迟的、更广义的 Bakery 生命周期与可观察性工作的一部分，不是
  本增量要接好的内容。
- request-context 注入（`data.context()`/`context.data`）。
- 宿主驱动、可 await 的关闭回调（例如 `open({ closeWith })` 把 `Data#close` 注册给一个 Bakery
  实例，让正在关闭的 Bakery 能够 await 它再退出）。这需要一个尚不存在的 Bakery 侧生命周期
  API —— 一个可 await 的关闭回调注册表；Bakery 自身更广义的生命周期与可观察性 API 被列为后续
  工作。在该 API 落地之前，`Data` 只支持手动 `await data.close()`。

## 使用方法

```ts
import Data, { DataError } from '#modules/data-next';

const data = new Data({ name: 'demo', dialect: 'sqlite', file: ':memory:' });

// model() 是同步的，open() 之前就能调用 —— 不会碰任何 driver。
data.model('post', {
  fields: { title: 'string', published: 'boolean' },
});

// open() 之前访问 native/raw 会抛出 DataError('not_connected')。
try {
  data.native;
} catch (error) {
  console.log(error instanceof DataError, error.code); // true 'not_connected'
}

await data.open();

data.raw; // bun:sqlite 的 Database 实例 —— 最终的只读逃生口

await data.native.run('CREATE TABLE post_row (id TEXT PRIMARY KEY, title TEXT)');
await data.native.run('INSERT INTO post_row (id, title) VALUES (?, ?)', ['p1', 'Hello']);
await data.native.query('SELECT * FROM post_row'); // [{ id: 'p1', title: 'Hello' }] —— 驱动原样形状

await data.native.transaction(async (tx) => {
  await tx.run('INSERT INTO post_row (id, title) VALUES (?, ?)', ['p2', 'Committed']);
}); // 提交；清理成功时回调错误保持 identity；清理失败则返回 DataError

await data.native.run('VACUUM'); // 顶层 native 语句使用 SQLite autocommit

await data.close(); // 幂等
await data.close(); // 空操作
```

这与 `demos/18.data-next/index.js` 里的流程一致 —— 可以直接运行：

```bash
bun demos/18.data-next/index.js
```

### 错误语义

- 在 `open()` 之前、`close()` 之后，或 `open()`/`close()` 正在进行中调用 `data.native`/
  `data.raw`，会抛出 `code: 'not_connected'` 的 `DataError`。
- 第二次调用 `open()`（从"刚构造"以外的任何状态调用）会抛出一个普通 `Error`，而不是
  `DataError` —— 这是调用方驱动生命周期的时序错误，不是因缺少连接而失败的操作。
- `close()` 不会因为被多次调用而报错；即使从未调用过 `open()`，也可以安全地防御性调用它
  （例如放在 `finally` 块里）。
- 重复声明同一个 model 名会从 `data.model()` 本身同步抛出 `TypeError`。

### Internal SQLite where semantics

内部 SQLite store 将 `{ in: [] }` 视为匹配零行的谓词。未知字段名（包括 `toString` 等继承名称）会被
视为 invalid data，而不是静默的空查询。
