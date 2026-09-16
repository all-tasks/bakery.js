# Data 模块对外 API 设计

**目标：** 在设计 relational 与 document 后端内部结构前，定义 Data 模块稳定、对开发者友好的公开 API。

**状态：** 已确认的对外 API 设计。SQL/document adapter 的内部设计属于后续阶段。

## 设计原则

- 每个公开对象都有一个清晰的现实世界身份与生命周期。
- 首选的 model API 在 SQLite、PostgreSQL 与 MongoDB 间可移植。
- 后端专属能力通过明确、逐级降低的逃生口获得。
- 声明是同步且可读的；资源获取是显式且可 await 的。
- 可观察性 metadata 识别资源与操作，不记录原始业务值。

## Data 就是一个后端资源

每个 `Data` 实例仅表示一个已配置的后端资源：SQLite 数据库、PostgreSQL connection pool，或 MongoDB database binding。它不是连接注册表。

```ts
const sql = new Data({
  name: 'sql',
  dialect: 'sqlite',
  file: './app.db',
});

const mongo = new Data({
  name: 'mongo',
  dialect: 'mongo',
  url: process.env.MONGO_URL,
  database: 'events',
});
```

一个使用多个后端的应用创建多个 Data 实例。每个实例拥有自己的配置、生命周期、model、受管理 native API、raw driver 与可观察身份。

## 生命周期

删除 `register()`。构造仅配置资源，不会打开连接。

```ts
await sql.open({ closeWith: bakery });
// ...
await sql.close();
```

- `open()` 是建立连接或 client 的唯一方式。不提供自动或 lazy 打开。
- 在 open 前调用 model 或受管理的 native 操作，必须清晰报错并提示先打开 Data。
- `close()` 始终可用且幂等，是独立脚本与测试的基础原语。
- `open({ closeWith: bakery })` 只在打开成功后，才向 Bakery 注册异步 close 回调。Bakery 在自身关闭时 await 这些回调。
- 手动 `close()` 在适当时候取消该回调。
- Bakery 生命周期事件用于报告状态变化；不取代可 await 的 open/close 控制面。

## Model

`model()` 是同步的、没有 I/O，可在 `open()` 前或后声明。

```ts
const users = sql.model('user', {
  storage: 'legacy_users',
  fields: {
    email: 'string',
    active: 'boolean',
    tags: ['string'],
    meta: 'json',
  },
  indexes: [{ fields: ['email'], unique: true }],
});
```

- 每个 Data 实例中一个 model 名只能声明一次。任何重复声明都同步报错，即使定义看似完全相同。
- 第一期不提供 `scope`。`data.model('user')` 是唯一的 model 声明路径。
- `storage` 是可选的、后端无关的物理 table/collection 名称 override。未指定时，物理名称等于 model 名称。
- 首次使用时依声明创建缺失的物理存储。已存在的存储只校验，不迁移。
- 字段、类型、可空性或索引缺失/不兼容时，以 `schema_drift` 阻断 model 使用；未声明的额外物理字段或索引只警告不阻断。
- 版本化 migration、legacy 字段映射与存储采纳明确留待后续。

## 可移植的 Model 契约

Model API 使用直接、有限、返回 Promise 的命令，而不是可链式查询 builder：

```ts
await users.create({ email: 'a@example.com', active: true, tags: [], meta: {} });
await users.findById(id);
await users.findOne({ where: { email: 'a@example.com' } });
await users.findMany({ where: { active: true }, orderBy: { createdAt: 'desc' }, limit: 20 });
await users.count({ where: { active: true } });
await users.exists({ where: { email: 'a@example.com' } });
await users.updateById(id, { active: false }, { revision });
await users.deleteById(id);
```

- `updateById()` 遇到不存在的行或乐观锁失败时，抛出带 `not_found` 或 `conflict` code 的 `DataError`。
- `count()` 与 `exists()` 只接受与 `findMany()` 相同的 `where`，不接受分页与排序：这些选项会被拒绝而不是静默忽略，避免把「有上限的读取」误当成总数。
- `id`、`revision`、`createdAt`、`updatedAt` 是必须的框架字段。第一期不能关闭、改名或在 `fields` 中重新声明。
- 字段声明仅限 `string`、`number`、`boolean`、`json`、以 `?` 表示的可空形式，以及 `['string']`。
- 索引声明只支持有序字段列表与 `unique`。后端专属索引选项属于 native access。
- Model 操作是首选的跨后端通道。它有意排除 join、aggregation、后端专属索引与跨资源事务。

## Native Access

Native access 有两个明确层级。

受支持、受管理的第一层直接位于 Data 上，并如实地随后端不同而不同：

```ts
await sql.query('SELECT * FROM legacy_users');
await sql.run('VACUUM');
await sql.transaction(async (tx) => {
  await tx.run('CREATE INDEX ...');
});

await mongo.collection('audit_log').findOne({ kind: 'login' });
await mongo.command({ ping: 1 });
```

这一层校验连接状态、保留错误边界，并发出仅含 metadata 的观察事件。事务属于数据库级能力，而不是可移植的 Model API。

`data.raw` 是只能在 open 后使用的、只读的底层 driver/client 逃生口。它会绕过 Bakery 保证。调用方不得关闭它，也不得以其他方式使 Data 所管理的连接状态失效。

## Request Context

Data 可向 request context 添加一个冻结的、只读的 model 视图：

```ts
bakery.add(sql.context());
// 之后的 step 中：context.sql.user.findById(id)

bakery.add(mongo.context({ as: 'events' }));
// 之后的 step 中：context.events.auditLog.findMany(...)
```

默认 context key 是 `data.name`；`as` 可覆盖它。key 必须安全且唯一，不能覆盖框架拥有的 context property。不将 native 或 raw driver access 注入 request context。

## 延后工作

- SQLite 与 PostgreSQL 的 SQL family 内部共享设计。
- MongoDB 的 document family 内部设计。
- PostgreSQL native schema 作为可选 capability。
- 显式 scope/namespace 支持。它以后可新增 `data.scope(name).model(name)` 而不改变 root model 行为。
- migration、legacy 字段映射与 schema adoption/baseline。
- 更广义的 Bakery lifecycle 与可观察性 API 设计。
