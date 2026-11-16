<!-- cspell:ignore craete -- deliberately misspelled below, as an example typo. -->

# Bakery.js -- Schema

基于 Standard Schema 的请求验证：`SchemaRegistry` 保存 id 到 schema 的映射，`validate()` 步骤工厂根据路由声明的 schema id 验证 `params`、`query` 和 `body`，并将失败转换为 `HttpError(400, 'Validation Failed', { details: { issues } })`。

## 契约：Standard Schema，而非特定库

本模块针对 [Standard Schema v1](https://standardschema.dev) 接口验证，不直接针对 Zod、Valibot 或 TypeBox。任何以该接口形式暴露 `~standard.validate` 函数的 schema 都可以注册；Zod v4、Valibot、ArkType 和 TypeBox 均原生实现该接口。

接口定义内置于 `modules/schema/types.ts`，没有从 `@standard-schema/spec` 导入。bakery.js 直接发布 `.ts` 源码（没有构建步骤，`package.json` 的 `main` 为 `index.ts`），因此每个消费方的 `tsc` 都必须解析类型导入，要求该包成为真正的 `dependency`，而非 `devDependency`。为了一个接口增加依赖并不值得。TypeScript 的结构类型使这种做法安全：Zod schema 无须导入内置类型即可满足它。

代价是如果 standardschema.dev 发布 v2 规范，就需要手动更新 `types.ts`。`isStandardSchema()` 对 `~standard.version` 不是 `1` 的 schema 会通过 `console.warn` 提示，但仍会接受，而不是直接拒绝。

## SchemaRegistry

它不是单例：本代码库没有模块级可变状态（见根目录 `CLAUDE.md`），所以应用自行创建实例，并在需要的地方显式传入：

```ts
import { z } from 'zod';
import { SchemaRegistry } from '#modules/schema';

const schemas = new SchemaRegistry({ toJSONSchema: (s) => z.toJSONSchema(s) })
  .register('user.id', z.object({ id: z.uuid() }))
  .register('user.create', z.object({ name: z.string().min(1), email: z.email() }))
  .register('list.query', z.object({ page: z.coerce.number().int().min(1).default(1) }));
```

| 成员 | 行为 |
| --- | --- |
| `register(id, schema)` | 将 `schema` 注册到 `id` 下，可链式调用。无效 id 或非 Standard Schema 抛出 `TypeError`；重复 id 抛出 `Error`，既不覆盖也不警告，与 `Node#addRoute` 一样视为编程错误。 |
| `registerAll(entries)` | 多次调用 `register()`，失败语义相同；失败时**不会**回滚此前注册的条目。 |
| `has(id)` | 返回 `boolean`，永不抛错。 |
| `get(id)` | 返回 schema 或 `undefined`。 |
| `resolve(id)` | 返回 schema；找不到时抛出 `Error`，适用于未知 id 属于错误的场景，`validate()` 内部也使用它。 |
| `size` | 只读数量（`Object.defineProperties` getter，无 setter，与 `Router` 的模式一致）。 |
| `list()` | 返回 `ReadonlyArray<{ id, vendor, version }>`，适合 IR-lite 或启动日志的可 JSON 序列化摘要，不用于验证。 |
| `toJSONSchema(id)` | 见下文。 |
| `export()` | 返回所有注册 schema 的 `{ [id]: jsonSchema }`，符合 OpenAPI `components.schemas` 形状。任何条目无法转换时整个调用抛错。 |

### id 格式

`/^[A-Za-z0-9][A-Za-z0-9._-]*$/` 与 OpenAPI `components.schemas` 键允许的字符集一致，因此 `export()` 的结果可直接放入 OpenAPI 文档，无须重命名。推荐但不强制使用 `<domain>.<shape>`，例如 `user.create`、`user.id`、`list.query`。不要把 body、query 或 params 等位置编码进 id，同一种形状可以在多个位置复用。

### `toJSONSchema()` 的解析顺序

Standard Schema 自身不定义 JSON Schema 导出；这是厂商扩展，本模块也不能导入特定验证器库。解析顺序如下：

1. **构造时注入的转换器**，例如 `new SchemaRegistry({ toJSONSchema: (s) => z.toJSONSchema(s) })`。应用只需一行，框架无额外依赖。
2. **TypeBox 直通**：如果 `~standard.vendor === 'typebox'`，schema 对象本身就是 JSON Schema；先移除 `~standard`，再返回结构化克隆。顺序很重要：`~standard.validate` 是函数，而 `structuredClone` 遇到函数会抛出 `DataCloneError`，因此不能先克隆再移除。此判断依据**厂商名**，而非对象形状：Valibot schema 也有顶层 `type`、`kind`、`expects`，但并非 JSON Schema。
3. **以上均不适用**：抛出 `Error`，指出 schema id 和厂商。本模块不会试探性地 `import('zod')`，以免产生隐藏的、依赖环境的可选运行时依赖。

## 路由的 `meta.schema`

```ts
interface SchemaMeta {
  params?: string; // registry id
  query?: string;  // registry id
  body?: string;   // registry id
}
```

**MVP 只接受注册表 id（字符串），不接受内联 schema 对象。** `SchemaRegistry.export()` 的 OpenAPI `components.schemas` 结构需要每个 schema 有稳定键，而内联 schema 没有自然的 `$ref` id。即使只使用一次也应注册。将来可以向后兼容地把 `SchemaRef` 放宽为 `string | StandardSchemaV1`，反向收紧则不兼容。

**`headers` 和 `responses` 是保留键，尚未实现。** 它们有意不属于 `SchemaMeta` 类型：即使标注为保留而不验证，放入类型也会让路由注册和未来的 meta 命名空间验证静默接受这些字段，却不做任何验证。不要将 `meta.schema.headers` 或 `meta.schema.responses` 用于其他用途，未来可能实现。

```ts
import Router from '#modules/router';
import { SchemaRegistry, validate } from '#modules/schema';

const router = new Router({ prefix: '/api' });

router.addGlobalSteps(validate({ registry: schemas }));

router.POST('/users', createUser).updateMeta({
  id: 'user.create',
  schema: { body: 'user.create' },
});

router.GET('/users/:id', getUser).updateMeta({
  id: 'user.get',
  schema: { params: 'user.id' },
});
```

`updateMeta()` 是**浅合并**：再次调用 `updateMeta({ schema: ... })` 会替换整个 `schema` 命名空间，而不是合并其中的 `params`、`query`、`body`。

## 注册 `validate()` 的两条硬规则

`validate({ registry })` 是一个 `Step`。推荐只在**顶层应用路由器**上使用 `router.addGlobalSteps(validate({ registry }))`。根节点上的全局步骤会被插入每条匹配路由的步骤链首位，先于节点、方法和路由步骤，无需修改路由器。也可以按路由注册同一个步骤：`router.POST('/x', validate({ registry }), handler)`。

以下两点源于 `Router#merge()` 和 `addGlobalSteps()` 的实际行为：

1. **作用范围会通过 `merge()` 扩散。** `addGlobalSteps()` 添加到根节点；`merge()` 和 `globMerge()` 会无条件把子路由器的根步骤提升到父路由器根节点。子路由器使用自己的注册表添加全局验证并合并后，会验证应用的**所有**路由，而不仅是自己的前缀。如果两个子路由器各自带有注册表，每个请求都会验证两次，并因另一部分应用的 schema id 未知而产生不透明的 500。

   **规则：只在顶层应用路由器调用一次 `addGlobalSteps(validate(...))`。每个子路由器和 `globMerge()` 加载的文件都应改用逐路由方式，并导入所需的顶层注册表。** 同理，schema 注册也应放在 `globMerge()` 加载的文件之外，例如由入口直接导入的 `app/schemas.ts`：`globMerge()` 会把文件顶层异常转成 `console.warn` 并跳过该文件所有路由，因此在那里重复或无效注册会以不合适的方式失败。

2. **全局验证先于认证。** 根节点全局步骤在匹配步骤链的最前面，早于方法或路由添加的认证步骤。因此未认证请求会先完整读取并验证 body，再被认证拒绝，从而向未认证调用方暴露字段名和约束。需要先认证的路由应在认证步骤之后逐路由注册：`router.POST('/x', auth, validate({ registry }), handler)`。计划中的 meta 到步骤编译器引入 execution、auth、rateLimit、validation、handler 等明确阶段后，此顺序将由结构保证。

## 失败格式

验证失败抛出 `HttpError(400, 'Validation Failed', { details: { issues } })`，经现有 `errorBoundary` 和 `jsonErrorHandler` 管线处理；`validate()` 不自行构造 `Response`。最终响应体：

```json
{
  "error": "Validation Failed",
  "details": {
    "issues": [
      { "source": "body", "path": "email", "message": "Invalid email" },
      { "source": "query", "path": "page", "message": "Expected number, received string" }
    ]
  }
}
```

每个 issue 恰有三个字段：`source`（`'params' | 'query' | 'body'`）、`path`（点分字符串，根级问题为 `''`，数组索引如 `items.0.name`）和 `message`。不同厂商的原始 issue 可能含有不宜暴露的额外字段，因此不会原样转发。

**`message` 直接来自 schema 作者。** 框架无法过滤，切勿在 schema 的错误消息中写入服务器秘密或内部细节。

无法解析的 schema id、格式错误的 `meta.schema`，以及抛异常而不是返回 Standard Schema 结果的 schema 都属于编程错误，抛出普通 `Error` 并落入不透明的 500，不会变成向客户端泄露内部 schema id 的 4xx。

## 在发布前发现 schema id 拼写错误：`assertSchemaRefs()`

例如 `meta.schema.body: 'user.craete'` 的拼写错误要等到首次真实请求才会出现不透明的 500。请在应用启动时、注册所有路由和 schema 后调用一次：

```ts
import { assertSchemaRefs } from '#modules/schema';

const { total, withSchema } = assertSchemaRefs(router.getAllRoutes(), schemas);
console.info(`${withSchema}/${total} routes declare a schema`);
```

有无法解析的引用时，它抛出一个 `Error`，列出所有 `meta.schema.*` 引用及对应路由方法和路径；否则返回 `{ total, withSchema }`，可用于一行启动日志。这是目前针对拼写错误的唯一防护；未来 meta 到步骤编译器落地后，此检查将移至编译阶段。

## `context.valid`：读取验证后（可能经过转换）的值

成功时，`validate()` 调用 `context.provide('valid', { params, query, body })`。会进行转换的验证器（如 `z.coerce.number()`、`.default()`）返回转换后的 `value`；该值进入 `context.valid`，而非 `context.request`：

```ts
router.GET('/users', listUsers).updateMeta({ schema: { query: 'list.query' } });

async function listUsers(context) {
  context.request.query.page; // '1' - raw string, untouched
  context.valid.query.page;   // 1   - coerced by the schema
}
```

`context.valid` 只包含 `meta.schema` 中声明的位置；未声明的位置是 `undefined`，而非未经验证的原始输入。

`context.valid` 是只读视图（通过 `context.provide()`，见 `lib/provide.ts`），赋值会抛错。同一请求运行两次 `validate()`（例如同一路由同时使用全局和逐路由验证，或违反上述第一条规则）时，第二次 `context.provide('valid', ...)` 抛出 `namespace "valid" is already taken`。这是预期的快速失败行为，不应使用基于 `WeakMap` 的重复写入机制绕过。看到此错误时，请检查同一路由是否安装了两次验证。

## 已知限制

- **body 可能被不同读取器读取两次。** `context.request.body()` 按读取器类型缓存。如果 `validate()` 用默认的内容类型推断读取器读取 body，而处理器随后使用不同的显式读取器（如 `body('text')`），第二次会读取已消费的真实 `Request`。`lib/request.ts` 的 `body()` 会吞掉失败并返回 `undefined`，表现为静默的空 body。**声明了 `body` schema 的路由，其处理器应使用默认读取器。**
- **格式错误的 JSON 会产生误导性的验证消息。** 同样由于 `body()` 将解析失败转为 `undefined`，语法错误的 JSON 会显示“期望对象，收到 undefined”，而非“JSON 解析错误”。本模块有意不修改 `lib/request.ts`。
- **没有开发模式响应验证。** 计划在后续阶段实现；首先需要理清 `context.response` 的读写时机。
- **没有 OpenAPI 文档端点或 Console 集成。** 本模块只保证它们所需的数据可用且可序列化（`list()`、`export()`）。

## 逐路由方式参考

```ts
router.POST('/x', auth, validate({ registry }), handler);
```
