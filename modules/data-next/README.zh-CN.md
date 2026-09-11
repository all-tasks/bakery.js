# Data 模块

> **状态：** 增量实现中。本 README 只描述当前真实已实现的内容。当前增量的报告见
> `docs.local/V0911-data-next-inc2-implementation.md`；更早的报告记录了它之前的增量。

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
  被拒绝。对 SQLite 而言，`data.raw` 是 `bun:sqlite` 的 `Database` 实例；
  `data.native.query/run/transaction` 已存在（形状已固定），但目前会以 `DataError('unsupported')`
  拒绝 —— 尚未实现真正的查询执行。

尚未实现：

- 公共 `Model` 对象尚不可用。SQLite 已有内部 prepare/read/write 支持和 adapter 拥有的事务协调器，
  但 managed native 操作仍为 unsupported。
- PostgreSQL 与 MongoDB 的 session。它们的配置形状能通过校验，但 `open()` 会抛出
  `DataError('unsupported')`。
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

try {
  data.raw; // bun:sqlite 的 Database 实例
  await data.native.query('SELECT 1'); // 尚未实现
} catch (error) {
  console.log(error instanceof DataError, error.code); // true 'unsupported'
} finally {
  await data.close(); // 幂等
}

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
