<!-- cspell:ignore craete -- deliberately misspelled below, as an example typo. -->

# Bakery.js -- Schema

基于 Standard Schema 的请求验证：一个 `SchemaRegistry`（id -> schema）和一个 `validate()` 步骤工厂，后者读取
路由的扁平 HTTP 契约（`meta.request` / `meta.responses`），按声明的 schema id 验证 `params`/`query`/`body`，
并把失败转换为 `HttpError(400, 'Validation Failed', { details: { issues } })`（body 媒体类型不匹配时为
`HttpError(415)`）。

同一份契约也是**严格的方向性 JSON Schema 导出**（`registry.toJSONSchema(id, { io, target })`）的输入，计划中的
OpenAPI 生成器会消费该导出的结果。此版本之前使用的 `meta.schema` 命名空间**已被移除**——见
[路由契约](#路由契约metarequest--metaresponses)。

## 契约：Standard Schema，而非特定库

本模块针对 [Standard Schema v1](https://standardschema.dev) 接口验证，而不直接针对 Zod/Valibot/TypeBox。任何
以该形式在对象上暴露 `~standard.validate` 函数的 schema 都可以注册——Zod v4、Valibot、ArkType 和 TypeBox
都原生实现它。

该接口**内置于** `modules/schema/types.ts`，并未从 `@standard-schema/spec` 导入。bakery.js 直接发布 `.ts`
源码（没有构建步骤，`package.json` 的 `main` 是 `index.ts`），因此一行
`import type ... from '@standard-schema/spec'` 会被每个*消费方*的 `tsc` 解析，这意味着该包必须成为真正的
`dependency`，而非 `devDependency`。框架的运行时依赖列表正在别处精简，为一个接口增加依赖并不值得。TypeScript
的结构化类型（structural typing）使这种做法安全：Zod schema 无需导入内置类型即可满足它。

权衡：如果 standardschema.dev 发布 v2 规范，`types.ts` 需要手动更新。`isStandardSchema()` 会（通过
`console.warn`）警告，但仍接受 `~standard.version` 不是 `1` 的 schema，而不是直接拒绝它。

## SchemaRegistry

它不是单例——本代码库没有模块级可变状态（见根目录 `CLAUDE.md`），因此应用会创建一个自己的实例，并在任何需要
它的地方显式传入：

```ts
import { z } from 'zod';
import { SchemaRegistry } from '#modules/schema';

const schemas = new SchemaRegistry({
  // Strict, directional converter - used by toJSONSchema(id, { io, target }). Zod v4 implements
  // `~standard.jsonSchema` itself, so this line is optional for Zod; it is the adapter hook for
  // validators that only implement `~standard.validate`.
  jsonSchema: (schema, { io, target }) => z.toJSONSchema(schema, { io, target }),
})
  .register('user.id', z.object({ id: z.uuid() }))
  .register('user.create', z.object({ name: z.string().min(1), email: z.email() }))
  .register('list.query', z.object({ page: z.coerce.number().int().min(1).default(1) }));
```

API：

| 成员 | 行为 |
| --- | --- |
| `register(id, schema)` | 在 `id` 下注册 `schema`。可链式调用。无效的 `id` / 非 Standard Schema 的 `schema` -> `TypeError`。重复的 `id` -> `Error`（不覆盖、不警告——重复调用 `register()` 是直接的编程错误，与 `Node#addRoute` 的划分相同）。 |
| `registerAll(entries)` | N 次调用 `register()`。失败语义相同；**不会**回滚在失败条目之前已注册的条目。 |
| `has(id)` | `boolean`，永不抛错。 |
| `get(id)` | schema 或 `undefined`。 |
| `resolve(id)` | schema 或抛出 `Error`——在未知 id 属于编程错误（而非正常情况）的地方使用它（`validate()` 内部用的就是它）。 |
| `size` | 只读计数（`Object.defineProperties` getter，无 setter——与 `Router` 的模式一致）。 |
| `list()` | `ReadonlyArray<{ id, vendor, version }>`——面向 IR-lite / 启动日志的可 JSON 序列化摘要，不用于验证。 |
| `toJSONSchema(id)` | 旧版、无方向的导出。见下文。 |
| `toJSONSchema(id, { io, target })` | 严格的、方向性导出（`io: 'input' \| 'output'`，`target: 'draft-2020-12'`）。见[严格导出](#严格方向性导出)。 |
| `export()` | 通过旧版路径返回每个已注册 schema 的 `{ [id]: jsonSchema }`。**并非**可直接替换 OpenAPI `components.schemas` 的映射——见下文。只要任一条目无法转换就（整个调用）抛错。 |

### id 格式

`/^[A-Za-z0-9][A-Za-z0-9._-]*$/`——有意与 OpenAPI 为 `components.schemas` 键允许的字符集相同，因此注册的 id
可以原样复用为组件名，无需重命名任何东西。这**并不**使 `export()` 成为可直接替换的 `components` 映射（本地
`$ref` 不会被重定位，也没有输入/输出方向划分）；消费文档必须走严格导出路径加上计划中的 OpenAPI 生成器。
约定（不强制）：`<domain>.<shape>`，例如 `user.create`、`user.id`、`list.query`。不要把槽位
（body/query/params）编码进 id——同一种形状可以跨槽位、跨请求/响应方向复用。

### `toJSONSchema(id)` - 旧版解析顺序

Standard Schema 本身不定义 JSON Schema 导出，而本模块不能导入任何特定的验证器库。这个单参数路径仅为向后兼容而
保留；它没有输入/输出方向，也不承诺其结果可以嵌入。解析顺序：

1. **构造时注入的转换器**（`new SchemaRegistry({ toJSONSchema: (s) => z.toJSONSchema(s) })`）。
   应用侧一行，框架侧零依赖。
2. **TypeBox 直通**：如果 `~standard.vendor === 'typebox'`，schema 对象*就是* JSON Schema——先移除
   `~standard`，再以结构化克隆返回（先移除再克隆很重要：`~standard.validate` 是函数，而 `structuredClone`
   遇到函数会抛出 `DataCloneError`——先克隆再移除会失败）。此判断依据**厂商名**，绝不依据形状/鸭子类型：
   Valibot schema 也带有顶层 `type`/`kind`/`expects` 键，但它们是 Valibot 而非 JSON Schema——基于形状的
   检测会误判它们。
3. **两者都不适用** -> 抛出 `Error`，同时指明 schema id 和厂商。本模块绝不做嗅探式的 `import('zod')`——那会是
   隐藏的、依赖环境的可选运行时依赖。

### 严格方向性导出

```ts
registry.toJSONSchema('user.create', { io: 'input', target: 'draft-2020-12' });
registry.toJSONSchema('user.view', { io: 'output', target: 'draft-2020-12' });
```

`io` 和 `target` 都是必填项（`io: 'input' | 'output'`、`target: 'draft-2020-12'`）。解析顺序，以及使结果可用
于 OpenAPI 生成的保证如下：

1. **传给构造函数的 `jsonSchema` 转换器**，调用形式为 `(schema, { id, io, target, vendor })`。转换器抛错、
   结果无效或返回 Promise 都会导致导出失败——不存在“尝试下一个转换器”。
2. **schema 自身的 Standard JSON Schema 导出器**：
   `schema['~standard'].jsonSchema.input | output({ target })`。Zod v4 实现了它；只实现
   `~standard.validate` 的 schema 没有方向，会落入第 3 步。
3. **显式失败**：`JSONSchemaExportError`，指明 schema id、`io`、`target` 和厂商。

与旧版路径不同，严格路径**绝不**回退到旧版转换器或 TypeBox 直通——两者都无法证明方向，把输出形状的 schema
静默当作“输入”导出，比直接失败更糟。额外的保证：

- **仅同步。** Promise/thenable 结果属于错误，绝不序列化成 `{}`。
- **根为布尔值或普通对象。** 数组、原始值（布尔值除外）、`undefined`、函数和 symbol 都会被拒绝。
- **JSON 安全（递归检查）。** `BigInt`、非有限数字、`Date`/`Map`/`Set`/类实例、访问器和循环引用都会被拒绝；诊断信息
  携带 RFC 6901 JSON Pointer（`/properties/user/anyOf/0`）。不可枚举属性和 symbol 键属性会被忽略，因为它们
  无法出现在 JSON 中（Zod 自己的 `~standard.jsonSchema` 结果正是以这种方式携带隐藏元数据）。
- **方言检查。** 声明的 `$schema` 必须是所请求的方言（或省略 `$schema`）；`draft-07` 或 `openapi-3.0` 输出
  不能冒充 `draft-2020-12`。
- **深拷贝。** 每次调用返回一份新快照，因此调用方修改生成的文档不会污染注册表。可选的每次生成级 `Map` 缓存
  （`id` + `io` + `target`）可供批量消费者（OpenAPI 生成器）使用，绝不跨生成复用。
- **`$ref` 不被重写。** 递归 schema 可以合法导出 `$ref: "#"`；把它嵌入 `components` 是生成器的职责，不是本方法
  的职责。

`export()` 仍是旧版的 `{ [id]: jsonSchema }` 辅助方法。尽管 id 是合法的 `components.schemas` 键名，其输出
**并非**可直接替换的 `components` 映射：本地 `$ref` 不会被重定位，`$id`/锚点不会被处理，也没有输入/输出
划分。

## 路由契约：`meta.request` / `meta.responses`

```ts
interface HTTPRequestContract {
  params?: string; // registry id
  query?: string;  // registry id
  body?: {
    required?: boolean; // default false; `true` => a missing body is a 400
    content: {
      // first version accepts only this media type
      'application/json': { schema: string };
    };
  };
}

interface HTTPResponsesContract {
  [status: string]: {
    // '100'..'599', or 'default'
    description: string; // required
    content?: {
      // omitted = no response body
      [mediaType: string]: { schema?: string };
    };
  };
}
```

**只接受注册表 id（字符串），不接受内联 schema 对象。** JSON Schema 的 `$ref`（以及 OpenAPI 的组件名）需要的
是稳定的 id；即使只用一次的形状也应注册。`params`/`query`/`body.content[...].schema` 以及每个响应的
`content[...].schema` 都可以跨槽位、跨请求（输入）和响应（输出）方向引用同一个 id——方向由消费者选择，而不由
id 决定。

```ts
import Router from '#modules/router';
import { SchemaRegistry, validate } from '#modules/schema';

const router = new Router({ prefix: '/api' });

router.addGlobalSteps(validate({ registry: schemas }));

router.POST('/users', createUser).updateMeta({
  id: 'user.create',
  request: {
    body: { required: true, content: { 'application/json': { schema: 'user.create' } } },
  },
  responses: {
    201: {
      description: 'Created',
      content: { 'application/json': { schema: 'user.create' } },
    },
  },
});

router.GET('/users/:id', getUser).updateMeta({
  id: 'user.get',
  request: { params: 'user.id' },
  responses: {
    200: {
      description: 'The requested user',
      content: { 'application/json': { schema: 'user.id' } },
    },
  },
});
```

`meta.request` 和 `meta.responses` 是**框架保留的命名空间**（HTTP 契约数据）；其他所有 `meta.*` 键仍然是应用
数据。`meta.openapi`（`operationId` / `summary` / `description` / `tags` / `deprecated` / `hidden` /
`security`）保留给计划中的 OpenAPI 生成器。

### 破坏性变更：`meta.schema` 已被移除

没有兼容性读取。仍然声明 `meta.schema` 的路由会让 `validate()`、`assertSchemaRefs()` 和 `readContract()`
以如下错误失败：

```text
invalid meta.schema on route POST /api/users: meta.schema is no longer supported; declare
meta.request and meta.responses instead (see modules/schema/README.md)
```

迁移映射：

| 旧 | 新 |
| --- | --- |
| `schema: { params: 'user.id' }` | `request: { params: 'user.id' }` |
| `schema: { query: 'list.query' }` | `request: { query: 'list.query' }` |
| `schema: { body: 'user.create' }` | `request: { body: { content: { 'application/json': { schema: 'user.create' } } } }` |
| - | `responses: { 200: { description: '...', content: { 'application/json': { schema: '...' } } } }` |

`updateMeta()` 是**浅合并**——第二次 `updateMeta({ request: ... })` 调用会替换整个 `request` 命名空间，而不是
合并其中的键（`params`/`query`/`body`）。

### 运行时语义（v2）

- `meta.request.body.required: true` -> 缺少 body 是
  `HttpError(400, 'Validation Failed', { details: { issues: [{ source: 'body', path: '', message: 'request body is required' }] } })`。
  未声明 `required` 时，缺少 body 就是不做验证。
- 声明的 `body.content` 媒体类型决定使用哪个 schema。如果请求的 `Content-Type` 不匹配任何声明的媒体类型，
  结果为 `HttpError(415, 'Unsupported Media Type')`，带 `details: { expected, received }`——不是 400。
  完全没有 `Content-Type` 的请求，只有在确实存在 body 时才被当作不匹配。
- 此版本中请求体只支持 `application/json`；声明任何其他请求媒体类型的契约在读取时就会被拒绝。响应 `content`
  的媒体类型是自由格式的（目前它们只是文档）。
- `context.valid` 会继续携带验证/转换后的值。

## 注册 `validate()`：两条硬规则

`validate({ registry })` 是一个 `Step`。推荐的安装方式是在**顶层应用路由器**上调用
`router.addGlobalSteps(validate({ registry }))`——注册在根节点上的全局步骤会被插入每条匹配路由步骤链的*第一个*
位置，先于任何节点/方法/路由步骤，且无需改动路由器。此外还有逐路由的逃生出口，使用同一个步骤函数：
`router.POST('/x', validate({ registry }), handler)`。

有两点必须遵守，二者都是 `Router#merge()`/`addGlobalSteps()` 实际工作方式的后果（不是 bug，也不会在没有修改
Router 的情况下被“修复”）：

1. **作用域会通过 `merge()` 泄漏。** `addGlobalSteps()` 添加到*根*节点的步骤，而 `merge()`/`globMerge()` 会
   无条件把子路由器的根步骤提升到父路由器的根上。一个子路由器调用
   `addGlobalSteps(validate({ registry: itsOwnRegistry }))` 后合并进主应用，会验证应用中的**每一条**路由，而不
   仅自己的前缀——如果两个被合并的子路由器各自通过这种方式带入自己的注册表，每个请求都会运行两次
   `validate()`，且每次针对的注册表都不认识应用另一半的 schema id，从而产生不透明的 500。
   **规则：只在顶层应用路由器上调用一次 `addGlobalSteps(validate(...))`。每个子路由器和每个通过 `globMerge()`
   加载的文件都应改用逐路由逃生出口，并导入它所需要的那一个顶层注册表。** 同理，schema *注册*
   （`registry.register(...)` 调用）也应发生在任何由 `globMerge()` 加载的文件之外（例如由入口直接导入的专用
   `app/schemas.ts`）——`globMerge()` 会把文件的顶层异常吞成 `console.warn` 并静默跳过该文件的所有路由
   （`Router.ts` 的 `globMerge`），因此在那里发生重复/无效的 `register()` 调用会以错误的方式大声失败。

2. **全局步骤验证先于认证运行。** 根节点全局步骤是匹配步骤链的第一个元素——早于任何方法步骤或路由步骤，包括
   路由添加的任何认证步骤。用 `addGlobalSteps` 接入 `validate()` 意味着未认证请求会先完整读取并验证其 body，
   然后才被认证拒绝，这会向未认证调用方暴露你的 schema 形状（字段名、约束）。如果某条路由需要先认证，请按路由
   注册 `validate()`，放在认证步骤之后：
   `router.POST('/x', auth, validate({ registry }), handler)`。（一旦本 sprint 计划中的 meta -> steps 编译器
   分配明确的阶段——execution / auth / rateLimit / validation / handler——这个顺序将由结构强制执行，此注意
   事项也就消失了。）

## 失败格式

验证失败会抛 `HttpError(400, 'Validation Failed', { details: { issues } })`，它像任何其他 `HttpError` 一样
流经现有的 `errorBoundary` + `jsonErrorHandler` 管线——`validate()` 不自己构造 `Response`。最终响应体：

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

每个 issue 恰好有三个字段：`source`（`'params' | 'query' | 'body'`）、`path`（点分字符串，根级问题为 `''`，
数组索引以内联形式出现，如 `items.0.name`）和 `message`。各厂商的原始 issue 对象绝不会原样转发——不同验证器
会在其上放置不同的额外字段，其中一些可能不宜暴露。

**`message` 文本直接来自 schema 作者写的内容。** 本框架无法过滤它——不要把服务器秘密或内部细节放进 schema
自身的错误消息中。

声明的 body 媒体类型不匹配是另一种失败：`HttpError(415, 'Unsupported Media Type')`，带
`details: { expected: [...], received: '<request Content-Type>' }`，像其他 4xx 一样暴露（见
[运行时语义](#运行时语义v2)）。

编程错误——无法解析的 schema id（在 `meta.request`/`meta.responses` 中拼写错误）、格式错误的契约形状、旧版
`meta.schema`、抛错而不是返回 Standard Schema 结果的 schema——都是普通 `Error`，不是 `HttpError`，会落入
不透明的 500。它们绝不会被重塑为会向客户端泄露内部 schema id 的 4xx。

## 在发布前捕获拼写错误的 schema id：`assertSchemaRefs()`

像 `meta.request.body.content['application/json'].schema: 'user.craete'` 这样的拼写错误，在首个真实请求命中
该路由之前是看不见的，届时它就是一个不透明的 500。请在应用启动时、注册完所有路由和所有 schema 后，调用一次
`assertSchemaRefs()`：

```ts
import { assertSchemaRefs } from '#modules/schema';

const { total, withSchema } = assertSchemaRefs(router.getAllRoutes(), schemas);
console.info(`${withSchema}/${total} routes declare a schema`);
```

它检查**请求和响应两侧**的引用：`meta.request.params`/`query`/`body.content[...]` 以及每个
`meta.responses[...].content[...].schema`。如果有任何引用无法解析，它会抛出一个 `Error`，列出每一个未解析的
引用（带路由方法、路径和确切的契约槽位）；否则返回 `{ total, withSchema }`（`withSchema` = 至少声明了一个引用
的路由数），用于一行启动日志。由于它与 `validate()` 共用 `readContract()`，旧版 `meta.schema` 或格式错误的
契约会在任何请求命中之前就在这里失败。这是上述拼写错误风险的唯一缓解措施——一旦 meta -> steps 编译器落地，
此检查就会移到编译期，不再是你必须记得调用的东西。

## `context.valid`：读取验证后（可能经过转换）的值

成功时，`validate()` 调用 `context.provide('valid', { params, query, body })`。会进行转换的验证器
（`z.coerce.number()`、`.default()` 等）返回转换后的 `value`——进入 `context.valid` 的正是这个转换后的值，
而不是 `context.request`：

```ts
router.GET('/users', listUsers).updateMeta({ request: { query: 'list.query' } });

async function listUsers(context) {
  context.request.query.page; // '1' - raw string, untouched
  context.valid.query.page;   // 1   - coerced by the schema
}
```

只有 `meta.request` 中声明过的槽位才会被填充到 `context.valid` 上——未声明的槽位是 `undefined`，而不是该
槽位未经验证的原始输入。

`context.valid` 是只读视图（`context.provide()`——见 `lib/provide.ts`）；给它赋值会抛错。对同一请求运行两次
`validate()`（例如不小心在同一条路由上同时使用全局步骤和逐路由逃生出口，或违反上面的规则 1）会让第二次调用
的 `context.provide('valid', ...)` 抛出 `namespace "valid" is already taken`——这是预期的快速失败行为，不是
应该用基于 `WeakMap` 的“允许二次写入”机制绕过的 bug。如果你看到该错误，说明同一条路由上接入了两次
`validate()`。

## 已知限制（本模块不修复，记录在此以免令人措手不及）

- **body 可能被不同的读取器读取两次。** `context.request.body()` 按读取器类型记忆化。如果 `validate()` 用
  默认（根据 content-type 推断）读取器读取 body，而你的处理器稍后用*不同的*显式读取器（例如
  `body('text')`）调用 `context.request.body()`，第二次读取会再次命中真实的 `Request`，而它已经被消费了——
  `lib/request.ts` 的 `body()` 会吞掉该失败并返回 `undefined`，因此这表现为静默的空 body，而不是错误。
  **如果路由声明了 `body` schema，其处理器应使用默认读取器读取 body。**
- **格式错误的 JSON 会产生误导性的验证消息。** 原因同上（`body()` 把解析失败吞成 `undefined`）：语法上损坏
  的 JSON body 会被读成 “request body is required”（当 `required: true` 时）或 “expected object, received
  undefined”，而不是 “JSON parse error”。`lib/request.ts` 有意不被本模块改动。
- **没有 `Content-Type` 的 body 无法验证。** 没有该头时，`validate()` 会把 body 当作 JSON 读取，以区分
  “空”和“存在”；确实存在的 body 随后会以 415 失败于媒体类型检查。请发送
  `Content-Type: application/json`（对于字符串 body，Bun 的 `fetch` 不会自动添加它）。
- **没有开发模式下的响应验证。** 计划在后续阶段实现；响应侧验证需要先理清 `context.response` 的读/写时机。
- **没有 OpenAPI 文档端点 / Console 集成。** 本模块只保证它们将要消费的数据可用且可序列化（`list()`、
  `export()`、严格的 `toJSONSchema()`）。

## 逃生出口参考

```ts
router.POST('/x', auth, validate({ registry }), handler);
```
