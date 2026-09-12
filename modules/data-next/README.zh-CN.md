# Data 模块

`modules/data-next` 提供一个 `Data` 实例：一个带显式、可 await 的 `open()`/`close()` 生命周期的
后端资源。SQLite 已实现；PostgreSQL 和 MongoDB 的配置形状会校验，但尚未实现连接。

## 使用方法

```ts
import Data from '#modules/data-next';

const data = new Data({ name: 'demo', dialect: 'sqlite', file: ':memory:' });
const posts = data.model('post', { fields: { title: 'string', published: 'boolean' } });

await data.open();
const created = await posts.create({ title: 'Hello', published: false });
await posts.findById(created.id);
await posts.findOne({ where: { title: 'Hello' } });
await posts.findMany({ where: { published: false }, orderBy: { createdAt: 'desc' }, limit: 20 });
await posts.updateById(created.id, { published: true }, { revision: created.revision });
await posts.deleteById(created.id);
await data.close();
```

`data.model(name, definition)` 同步、零 I/O，可在 `open()` 前后声明，返回一个公开 `Model` 句柄。
重复声明同步抛出 `TypeError`；句柄在首次命令时才绑定并 prepare，所以 open 前命令会以
`DataError('not_connected')` 拒绝。六个命令 `create`、`findById`、`findOne`、`findMany`、
`updateById` 和 `deleteById` 都是 async。

每个新行都有框架管理的 `id`、`revision`（初始为 `1`）、`createdAt` 和 `updatedAt`。时间戳是 epoch
毫秒；Bun 可用时 id 使用 UUIDv7，否则使用字典序按时间排列的时间戳加随机 UUID。应用不能提供或
patch 系统字段。字段只支持 string、finite number、boolean、JSON、string array 和可空的 `null`；未知
字段、继承/非 plain 输入、`undefined`、function、symbol、BigInt、非有限数和循环 JSON 会以
`invalid_data` 拒绝。索引只支持有序字段列表与 `unique`；后端专有索引选项请使用 native API。

`updateById()` 对缺失行以 `not_found` 拒绝，期望 revision 不匹配时以 `conflict` 拒绝；`deleteById()`
对缺失行返回 `false`。

## Request context

```ts
bakery.add(data.context());
bakery.add(async (context) => {
  await context.demo.post.findMany({ where: { published: true } });
});
```

`data.context({ as? })` 返回一个 Step。默认 key 是 `data.name`，`as` 可覆盖它。视图直接使用声明的
model 名（`context.demo.post`），被冻结，并且只暴露六个 Model 命令；`native` 和 `raw` 永远不会注入。
框架自有 key、不安全 key 或已有 key 都会报错。

## Native 与生命周期

`data.native` 和 `data.raw` 只在 open 后可用；其它生命周期状态会抛出 `not_connected`。SQLite 的
`native.query()`、`native.run()` 和 `native.transaction()` 与 model 写入共享同一事务协调器；`raw` 是最终的
只读 driver escape hatch，调用方不得关闭它。`close()` 幂等且终结一个 Data 实例。

## 尚未实现

- PostgreSQL 与 MongoDB 适配器。
- 可观察性事件。
- migration、scope/namespace 和宿主驱动的关闭回调。

运行完整端到端示例：

```bash
bun demos/18.data-next/index.js
```
