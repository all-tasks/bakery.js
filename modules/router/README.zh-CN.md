# Bakery.js -- Router

## 原理

Bakery.js 路由器使用 `radix tree`（基数树）[^1] 结构存储路由，称为路由树（routeTree）。每个请求都会在路由树中查找路由，且每次只找到**一条**[^2]。路由器根据请求的 `method` 和 `path` 查找路由。路径被拆分为多个 `segment`，每个 segment 都作为键查找路由树上的 `node`。路由器**优先**[^3] 查找匹配的 segment 节点；如果找不到，则尝试 `param` 节点，并将 segment 作为参数值。如果仍找不到，则尝试匹配剩余路径段的 `wildcard` 节点（标记为 `*`）。通配符在所有 segment 类型中优先级最低。如果没有匹配的节点，路由器返回 404。完整路径匹配后，路由器**优先**[^4] 查找匹配的方法路由；如果找不到，则尝试 `ALL` 方法路由。如果仍找不到，则返回 405。路由过程中，路由器收集所有节点步骤、方法步骤和路由步骤，并按顺序执行。

## 概念

- **Router**：路由中间件。它根据 `request.method` + `request.path` 遍历路由树，收集适用于本次匹配的步骤，并把它们注入当前步骤链。`router.routing()` 返回要加入 `Bakery` 的 `Step`。
- **prefix**：路由器下所有路由共享的路径前缀。`prefix: '/api'` 加路由 `GET:/users/:id` 会匹配 `/api/users/:id`。构造函数会在路由树上生成前缀节点，并把 `currentNode` 指向前缀的最后一个节点。
- **RouteTree**：存储节点与路由的基数树，暴露为 `router.routeTree`（根 `Node`），也是 `getAllRoutes()` 遍历的结构。
- **Node**：一个路径段。节点持有 `segment`、捕获的 `params`、子节点 `nodes`、挂载的方法路由 `routes`、匹配时贡献的 `steps`，以及资源级 `meta` 命名空间。详见 [Node](#node)。
- **Route**：挂在节点上的一个 HTTP 操作：`method` + `path` + `steps` + `meta`。`path` 保留方法前缀（如 `GET:/api/users/:id`）。详见 [Route API](#route-api)。
- **Routing**：匹配步骤。它设置 `context.response.status`（200 / 404 / 405），把命中的 `Route` 暴露为 `context.route`，把捕获参数冻结到 `context.request.params`，并通过 `context.steps.after(...)` 把收集到的步骤插入链中。
- **Segment**：请求路径中按 `/` 拆分出的一段。匹配时依次尝试精确子节点、`:param` 子节点、`*` 子节点。
- **Param**：`:name` 形式的段。只匹配一个非空段，并把原始值存到 `request.params[name]`。参数名需匹配 `/^[\w-.]+$/`。
- **Wildcard**：`*` 形式的段。消费一个或多个剩余段，以 `request.params['*']` 暴露；必须是路由的最后一个段，且不能有子节点。它不匹配父路径本身：`/files/*` 不匹配 `/files`。
- **Method**：路由的 HTTP 方法。具体方法优先于 `ALL`；路径存在但方法不匹配时返回 405 而不是 404。
- **Steps**：`(context) => void | Promise<void>` 函数。步骤是框架唯一的执行单元：中间件、校验和 handler 都是步骤。详见 [步骤](#步骤)。
- **节点 / 方法 / 路由步骤**：一次匹配会按顺序收集三类步骤：从根到命中节点的节点步骤、`request.method` 对应的方法步骤、命中路由自身的步骤。

### 路由树一览

```mermaid
graph LR
  ROOT["routeTree root"] --> API["api"]
  API --> USERS["users"]
  USERS --> CURRENT["current"]
  USERS --> PARAM[":param"]
  USERS --> WILD["*"]
  USERS -->|"GET /api/users"| R1["Route"]
  CURRENT -->|"GET /api/users/current"| R2["Route"]
  PARAM -->|"GET /api/users/:id"| R3["Route"]
  WILD -->|"GET /api/users/*"| R4["Route"]
```

节点持有子节点与挂在自身上的路由；匹配沿节点行走，收集到的节点/方法/路由步骤组成该请求的步骤链。

## 快速开始

```ts
import Bakery from '#bakery';
import { Router } from '#modules';

const bakery = new Bakery({ port: 3000 });
const router = new Router({ prefix: '/api' });

router.addRoute('GET:/users/:id', async function getUser() {
  this.response.body = { id: this.request.params.id };
  return this.steps.next();
});

bakery.addSteps(router.routing());
```

## 配置

### 构造选项

```ts
new Router({
  prefix: '/api',                 // 可选，默认 ''
  methodSteps: { GET: [step] },   // 可选，方法级步骤
  statusSteps: { 404: [step] },   // 可选，预留的兜底步骤
});
```

选项会先校验再复制。步骤数组按 key 逐个复制并保留原函数引用，因此之后修改传入的数组不会影响路由器。`methodSteps` 的 key 必须形如 HTTP 方法（`/^[A-Z-]+$/`）；`statusSteps` 的 key 必须是 100–599 之间的状态码。

### 注册路由

```ts
router.addRoute('GET:/users/:id', ...steps);   // 返回创建的 Route
router.route('GET:/users/:id', ...steps);      // 同上

router.GET('/users/:id', ...steps);            // 方法工厂：
router.POST('/users', ...steps);               // GET POST PUT PATCH DELETE ALL
router.ALL('/health', ...steps);               // 大写、小写别名都可用

router.batch([
  ['GET:/users', listUsers],
  ['POST:/users', createUser],
]);
```

每次注册会创建（或复用）路径上的节点；同一节点上重复注册相同 `method + path` 会抛错。工厂方法返回创建的 `Route`，`Router` 的其它方法返回 `this`，便于链式注册。

### 路径语法

| 形式 | 示例 | 说明 |
| --- | --- | --- |
| 静态段 | `GET:/users/current` | 精确匹配段。 |
| 参数段 | `GET:/users/:id` | 匹配一个非空段；值保持原始形式（不做 URL 解码）。 |
| 通配符 | `GET:/files/*` | 消费一个或多个剩余段，存入 `params['*']`；必须是最后一段。 |
| 方法前缀 | `GET:/users` | 传给 `addRoute`/`route` 的路由键包含 `METHOD:` 前缀。 |

路由键由 `^(?<method>[A-Z-]+):(?<path>\/[\w*-./:]*)$` 校验，因此路径只允许字母、数字、`_`、`-`、`.`、`/`、`:` 和 `*`。不支持可选参数（`:id?`）和正则参数（`:id(\d+)`）。

末尾斜杠与重复斜杠会被容忍：按 `/` 拆分后丢弃空段，所以 `/users/42/`、`/users//42` 都能匹配 `/users/:id`。匹配区分大小写，query 不参与匹配。

### 前缀

```ts
const router = new Router({ prefix: '/api/v1' });
router.addRoute('GET:/users/:id', ...steps); // 匹配 GET:/api/v1/users/:id
```

### 嵌套路由与文件加载

```mermaid
graph LR
  MAIN["Router prefix /api"] -->|"merge(sub)"| SUB["Router prefix /api"]
  PATTERN["globMerge(pattern)"] --> GLOB["Bun.Glob 扫描"] --> IMPORT["import(file URL)"] --> SUB
```

```ts
const api = new Router({ prefix: '/api' });
const users = new Router({ prefix: '/users' });

users.addRoute('GET:/:id', ...steps);
api.merge(users); // 按引用共享被合并的子树

await api.globMerge('routes/**/*.js'); // 每个文件默认导出一个 Router（或具名导出 router）
```

- `merge(router)` 返回 `this`，按引用合并子树，并对源路由器的 `methodSteps` 给出警告后忽略。
  前缀不会被拼接：子路由器保留自己的前缀，因此路径要对齐时应使用相同前缀。
- `globMerge(globPath)` 是异步方法，返回 `this`。它使用 Bun 原生 `Bun.Glob` 扫描（`absolute: true`、`followSymlinks: true`），再通过 `Bun.pathToFileURL()` 动态导入每个文件；不含 glob 元字符的字面路径也可以直接传入。每个被引入的文件都会用 `console.info('globMerge: <file>')` 打印。文件必须默认导出 `Router` 实例（具名导出 `router` 也可以）；其它文件会警告并跳过。
- `globMerge` 只能在 Bun 运行时使用，并完全沿用 `Bun.Glob` 语义：不匹配点文件/点目录；支持 `?`、`*`、`**`、`[ab]`、`{a,b}`、`!` 与 `\` 转义，但不支持 `+(a|b)` 这类 extglob。目录软链是否跟随取决于运行中的 Bun 版本。

## 匹配

每个请求只会得到一条路由，或 404/405：

```mermaid
flowchart TD
  REQ([请求]) --> SPLIT["按 / 拆分路径"]
  SPLIT --> WALK{"还有下一个段？"}
  WALK -->|"有精确子节点"| EXACT["精确节点"]
  WALK -->|"无精确，有 :param"| PARAM["参数节点"]
  WALK -->|"无精确/参数，有 *"| WILD["通配节点"]
  EXACT --> WALK
  PARAM --> WALK
  WILD --> COLLECT["收集节点步骤"]
  WALK -->|"没有更多段"| COLLECT
  COLLECT --> METHOD{"存在对应 method 路由？"}
  METHOD -->|"是"| OK["200：方法步骤 + 路由步骤"]
  METHOD -->|"仅 ALL"| OK
  METHOD -->|"否"| RETRY{"低优先级候选支持该 method？"}
  RETRY -->|"是"| OK
  RETRY -->|"否"| PATH{"是否匹配到路径节点？"}
  PATH -->|"是"| M405["405"]
  PATH -->|"否"| M404["404"]
```

1. 逐段遍历。每一层优先精确子节点，其次 `:param` 子节点，最后 `*` 子节点；该优先级与注册顺序无关。
2. 在最终节点上，优先 `request.method` 对应的路由，其次 `ALL`。
3. 若最高优先级的路径候选没有匹配方法，路由会继续尝试剩余的低优先级候选；支持该方法的低优先级路径会胜出。只有当所有候选都不支持该方法时才返回 405。
4. 完全没有节点返回 404；节点存在但没有可用方法返回 405。

`context.route` 是命中 `Route` 的只读代理，并通过 getter-only 槽位暴露：后续步骤不能用 `context.route = ...` 替换它。`context.request.params` 是冻结的无原型字典；通配符匹配会写入 `params['*']`。

路由器级的全局步骤（根节点步骤）只对命中路由的请求执行。404/405 会跳过它们并直接 `steps.next()`，因此这类错误的处理应放在路由器之前注册的步骤里（例如在 `router.routing()` 之前加入 `Bakery` 的步骤）。

## 步骤

步骤采用洋葱模型：

```mermaid
sequenceDiagram
  participant P as 管线
  participant N as 节点步骤
  participant M as 方法步骤
  participant R as 路由步骤
  P->>N: 根到命中节点
  N->>M: await next()
  M->>R: await next()
  R-->>M: after
  M-->>N: after
  N-->>P: after
```

```ts
router.addGlobalSteps(async function logger() {
  const startedAt = performance.now();
  await this.steps.next(); // 执行链的剩余部分
  console.log(this.request.method, this.request.path, this.response.status);
});
```

- 步骤可以用 `this`（即 `Context`）或第一个参数访问上下文；必须调用 `this.steps.next()` 才能继续，并可在该调用前后做事。
- `addGlobalSteps(...)` 把步骤挂到根节点，因此对所有命中路由生效。
- `addMethodSteps('GET', ...)` 把步骤挂到某个方法上，对所有路由生效。
- 路由步骤是传给 `addRoute`/工厂方法的步骤，在方法步骤之后按顺序执行。
- `addStatusSteps(status, ...)` 会把步骤存到某个状态码下。**已知缺口：** `routing()` 目前不会调用状态步骤；它们通过 `router.statusSteps` 暴露，但暂时是预留能力。
- 步骤通过 `this.response`（`status`、`body`、`headers`）写响应，也可以抛错来中止链。

## 元数据

- `Route#meta` 是操作级扩展命名空间。`route.updateMeta(patch)` 会浅合并补丁；读取侧是冻结视图。`Route#toString()` 序列化 `method`、`path` 和 `meta`（包含嵌套 meta）。
- `Node#meta` 是资源级扩展命名空间，详见 [Node](#node)。
- `router.getAllRoutes('array')` 按路径/方法排序返回路由数组；`'object'` 返回以 `route.path`（保留方法前缀）为键的对象。

## Node

### 版本化惰性冻结快照

`Node` 保持原有的读取契约：`segment` 是固定值，`params`、`steps`、`nodes`、`routes` 是可枚举、不可配置的 getter，返回浅冻结的只读视图。视图一旦交出就不会再变化，调用方可以安全持有并检查。

视图改为按容器惰性物化并缓存，而不是每次读取时都复制并冻结。同一版本内重复读取同一容器会返回**同一个冻结对象**；对某个容器的写入（新增参数、步骤、子节点或路由）只会让该容器自己的视图失效，下次读取时重新物化。这正是 `Router#routing()` 热路径变快的原因：它每经过一个路径段都要多次读取 `node.nodes`，而旧实现每次都复制并冻结整张子节点表（1000 个同层路由时单请求需数百微秒）。

当调用方跨读取依赖引用身份时，这种复用是可观察的——例如用 `WeakSet` 对重复数组/对象去重的 `JSON` replacer。普通 `JSON.stringify(node)` 与 `node.toString()` 的输出保持不变。冻结是浅层的：视图自身及其子视图是冻结的，但 `meta` 下存放的任意值不会被深度冻结。

`Node#mergeNode` 按引用共享被合并的子树：插入目标节点的子节点和路由就是源节点持有的同一批对象，因此**合并时被共享的那棵子树**上的后续变更对双方可见——在源路由器上给该共享子树新增的路由，目标树里同样能读到。同步范围仅限这些共享节点：任一方在自己的根上、或对方未共享的分支上新增节点，都不会镜像到另一棵树。未被触及的祖先节点缓存视图在这些变更后继续保持有效。

`mergeNode` 只合并 scion 的子节点 `nodes`、`params`、`steps`、`routes`；**不会**把 scion 自身的 `meta` 合并到目标节点，也不会改动目标节点自身的 `meta`。合并源可以是 `Proxy` 包装的节点；但 `Proxy` 不能作为 `this` 调用 `mergeNode`，因为私有字段无法通过代理访问。

### 原型安全的字典

`nodes`、`routes` 以及匹配后的 `params` 都是无原型（null-prototype）字典。路径段与参数名来自用户输入，因此像 `constructor`、`__proto__` 这样的键会作为普通自有键保存：可以注册为路径、参与匹配并读取回来，既不会命中 `Object.prototype` 的继承成员，也不会改写原型。

由于这些视图是无原型对象，`hasOwnProperty()`、`toString()` 等继承方法不可用；请改用 `Object.hasOwn()`、`Object.keys()` 与 `JSON.stringify()`。

### Node API

| 成员 | 说明 |
| --- | --- |
| `segment` | 存储的段；参数节点统一为 `:param`。 |
| `params` | 捕获的参数名（只读视图）。 |
| `steps` | 挂在该节点上的步骤（只读视图）。 |
| `nodes` | 按段索引的子节点（只读视图）。 |
| `routes` | 按方法索引的路由（只读视图）。 |
| `meta` | 资源级元数据（只读视图，不可枚举）。 |
| `addParams(...names)` | 添加参数名（带校验）。 |
| `addSteps(...steps)` | 添加节点步骤。 |
| `addNode(segment, ...steps)` | 创建或复用子节点。 |
| `addRoute(method, path, ...steps)` | 在节点上挂载 `Route`。 |
| `mergeNode(scion)` | 合并另一个节点/子树。 |
| `updateMeta(patch)` | 把 `patch` 浅合并进 `meta`，返回节点本身。 |
| `toString(space?)` | 节点的 JSON（仅可枚举字段）。 |

### `meta`

`node.meta` 是资源级扩展点，与操作级的 `Route#meta` 对应：一个浅冻结、只读的 `Record<string, unknown>`，任意消费方（OpenAPI、permission、资源目录等）都可以读取，只有其所有者通过 `node.updateMeta(patch)` 写入。`updateMeta` 会把补丁浅合并进该命名空间；当参数不是普通对象（`null`、数组、原始值）时抛出 `TypeError`，并返回节点本身以支持链式调用。该属性本身是不可配置的只读 getter：严格模式下赋值或删除都会抛错。

与 `Route#meta` 不同，`Node#meta` 有意设计为**不可枚举**。它仍可通过 `node.meta` 读取，但不会出现在 `Object.keys(node)`、`JSON.stringify(node)` 与 `node.toString()` 中，从而让序列化后的路由树保持既有形状不变。参与序列化的扩展点仍是 `Route#meta`。

## Route API

`Route` 由 `addRoute`/`route`/方法工厂创建，也可以在 `context.route` 拿到。

| 成员 | 说明 |
| --- | --- |
| `method` | 大写的 HTTP 方法。 |
| `path` | 带方法前缀的完整路由路径（`GET:/api/users/:id`）。 |
| `steps` | 路由自身的步骤（只读视图）。 |
| `meta` | 操作级元数据（只读视图）。 |
| `proxy` | 仅暴露数据字段的不可变代理。 |
| `addSteps(...steps)` | 追加路由步骤。 |
| `updateMeta(patch)` | 浅合并操作级元数据。 |
| `toString(space?)` | 序列化 `{ method, path, meta }`。 |

对 `Route` 代理赋值或删除字段都会抛错。

## Router API

| 成员 | 说明 |
| --- | --- |
| `prefix` | 当前前缀。 |
| `routeTree` | 根 `Node`。 |
| `currentNode` | 前缀末端的节点。 |
| `methodSteps` / `statusSteps` | 已配置步骤表的冻结视图。 |
| `route` / `addRoute` | 注册 `METHOD:/path` 路由。 |
| `GET` / `POST` / `PUT` / `PATCH` / `DELETE` / `ALL` | 方法工厂（含小写别名）。 |
| `batch(entries)` | 批量注册路由。 |
| `merge(router)` | 按引用合并另一个路由器的子树。 |
| `globMerge(globPath)` | 导入并合并 Bun glob 匹配到的所有模块。 |
| `routing()` | 返回路由 `Step`，需加入 `Bakery`。 |
| `getAllRoutes(format?)` | 以数组或键值对象枚举路由。 |
| `toString(space?)` | 路由器的 JSON（prefix、routeTree、currentNode、步骤表）。 |

## 兼容性与已知缺口

- `Node` 视图是无原型字典，同一容器/版本内复用同一个冻结对象；见 [Node](#node)。
- 不支持可选/正则路由参数，捕获的参数不做 URL 解码。
- `addStatusSteps` 只存储、不会被 `routing()` 调用；方法工厂会打印 `path validator not found`
  （`path` 校验器被禁用）。
- `globMerge` 仅支持 Bun；匹配沿用 `Bun.Glob` 默认语义（不匹配点文件/点目录，不支持 extglob），且每个被引入的文件都会打印到 console。

## 脚注

[^1]: https://en.wikipedia.org/wiki/Radix_tree

[^2]: 许多 Web 框架的路由器会找到所有匹配路由并将请求分发给它们。例如，同时存在 `GET:/users/current` 和 `GET:/users/:id` 时，请求 `GET:/users/current` 会被分发给两条路由，而我们只希望它被分发给 `/users/current`。因此 Bakery.js 每次只查找一条路由。

[^3]: segment 节点的优先级始终高于 param 和 wildcard 节点。例如，对于 `GET:/users/:id`、`GET:/users/current` 和 `GET:/users/*`，请求 `GET:/users/current` 会被分发给 `GET:/users/current`，与路由定义顺序无关。

[^4]: 其他方法（GET、POST、PUT、DELETE、PATCH、HEAD、OPTIONS）的优先级始终高于 `ALL`。例如，同时存在 `ALL:/users/:id` 和 `GET:/users/:id` 时，请求 `GET:/users/1000` 会被分发给 `GET:/users/:id`，与路由定义顺序无关。
