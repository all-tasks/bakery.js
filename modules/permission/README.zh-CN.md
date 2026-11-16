# Permission 模块

`Permission` 通过 `modules/data` 的公共 channel-one API 存储 RBAC 节点、角色、用户、审计记录和持久化授权 epoch。

> **阶段 3a，仅核心功能。** 本模块负责权限解析、检查和审计。目前有意不提供 `mount()`、管理 REST 接口或默认拒绝的组装保护；这些属于阶段 3b（见 `docs.local/P0906-data-permission-module-design.md` 中的 D17/D19）。在 `mount()` 实现之前，集成方必须像下例一样自行注册 `permission.check()`。目前只有这种手动组装方式受支持用于生产，3b 将取代它。
>
> `bun run test`（Vitest）**不会**运行本模块的测试。请运行 `bun run test:all`，它会运行 Vitest 以及 `bun test tests/modules/data tests/modules/permission tests/architecture`。

## 可运行的最小示例

将下面的代码复制到文件中并用 `bun` 运行；无需服务器或测试数据。

```ts
import { createContext } from '#lib/context';
import { runSteps } from '#lib/steps';
import Data from '#modules/data';
import { Permission } from '#modules/permission';
import { Router } from '#modules/router';

const data = new Data({ name: 'permission-example', dialect: 'sqlite', file: ':memory:' });
await data.open();
const permission = new Permission({ data });

await permission.seed();
const reports = await permission.createNode({ name: 'reports', apis: ['GET:/reports'] });
const reader = await permission.createRole({ name: 'report-reader', grants: [reports.id] });
await permission.upsertUser('demo-user', { roles: [reader.id] });

const router = new Router();
// A global step: routing collects it along the match and splices it in after itself, so the check
// always sees `context.route` and always runs before the route's own handler.
router.addGlobalSteps(permission.check());
router.route('GET:/reports', (context) => {
  console.info(`granted: ${context.permission.payload.apis.join(', ')}`);
});
permission.refreshCatalog(router);

const context = createContext(new Request('http://localhost/reports'));
context.session = { permission: await permission.resolvePermissions('demo-user') };
await runSteps([router.routing()], context); // logs: granted: GET:/reports

await data.close();
```

`demos/17.permission/index.js` 将这一流程的公开、私有和 403 路径并列展示。注意，`router.get('/x')` 和 `router.post('/x')` 会输出 `path validator not found` 警告，因为 `modules/router/validateArgument.ts` 中的 `path` 验证器被注释掉了；`router.route('GET:/x')` 使用相同的注册路径，但不会产生这条冻结区域的警告。

## 权限解析与检查

`resolvePermissions(userId)` 返回不可变的版本 1 payload。授权包含被授予的节点及其祖先节点；最终 API 集合经过排序和去重。`check()` 首先放行公开节点 API，然后拒绝未认证标记，最后要求有效 payload 和匹配的 API。

**所有成功分支**——带已认证 payload 的公开请求、没有 payload 的匿名公开请求和私有请求——都会在 `next()` 前调用 `context.provide('permission', { payload })`，因此处理器总能读取 `context.permission.payload`。未认证请求访问公开端点时使用的匿名结构为：

```ts
{ version: 1, userId: '', epoch: 0, roles: [], scopes: [], apis: [...publicApis], conditions: [] }
```

无论调用方是否提供现有 payload，公开分支都不会读取授权 epoch。它还通过短期缓存读取公开节点的 API 集合，因此在一个 `cacheTtl` 内连续进行公开检查，最多读取一次数据库，且不读取 epoch。

| 顺序 | 决策 |
| --- | --- |
| 1 | 目录中属于 `public` 的 API 直接放行（两种情况下均提供 payload；匿名结构见上文）。 |
| 2 | 带未认证标记的非公开请求以 403 拒绝。 |
| 3 | 缺失、不兼容或过期的 payload 在配置允许时刷新；否则默认拒绝。 |
| 4 | 其余请求由 payload 的 API 列表决定。 |

不在目录中的端点会被以 403 拒绝并记录警告：每个端点键在每个 `catalogWarnWindowMs` 窗口（默认 60000）内**最多记录一次**，避免攻击者遍历未知路径造成日志 DoS。拒绝操作本身不受频率限制。

`isPayload()` 在信任解析或刷新得到的 payload 之前验证其运行时结构（`version === 1` 及每个字段的类型）；检查失败稳定返回 403，不会产生未处理的 `TypeError` 或 500。

刷新失败默认拒绝。设置 `onRefreshError: 'staleGrace'` **并显式设置** `staleGraceMs`（整数毫秒，默认 `0` 表示禁用）后，刷新失败时可在 `now - payload.issuedAt <= staleGraceMs` 的窗口内使用**此前解析的** payload 放行，但前提是该过期 payload 已授权所请求的端点。不设置 `staleGraceMs` 时，`onRefreshError: 'staleGrace'` 不起作用，刷新失败仍会拒绝。

## 缓存

| 缓存 | 范围 | 失效条件 |
| --- | --- | --- |
| epoch | 一个 `cacheTtl` | 每次授权写入 |
| 每个用户的已解析 payload | LRU，`maxResolvedEntries`（默认 1000） | 每次授权写入、`refreshCatalog()` |
| 公开节点 API 集合 | 一个 `cacheTtl`（默认 1000 毫秒，范围 1000–5000） | 每次授权写入、`refreshCatalog()` |

负向查询（未知 `userId`）有意不缓存：缓存攻击者提供的未知 id 会造成 LRU 原本要防止的无限增长。

## 参数、错误与 HTTP 边界

公共方法**同步**验证参数并抛出 `TypeError`（`expect(() => permission.createNode(bad)).toThrow(TypeError)`），与 `modules/data/Model.ts` 一致；只有需要数据库的工作才返回 promise。数组逐项验证，条件检查结构，引用必须存在（`upsertUser` 的角色 id，`createRole` 和 `updateRoleGrants` 的节点 id）；悬空引用是 400 类错误，不会静默成功。

只有访问真实数据库才能发现的失败以 `DataError` 暴露，并保留 `code`。可复用的 `toHttpError(error)` 是映射边界：`unique_violation` 和 `conflict` 映射为 409，`not_found` 为 404，`invalid_data` 为 422，`not_connected` 和 `busy` 为 503，`unsupported` 为 501，`schema_drift` 为 500，其他未知错误映射为不暴露内部细节的 500。`busy` 表示锁竞争（稍后重试），有意不映射为修订冲突。有界重试（`withBoundedRetry`）只覆盖两个可重试码，耗尽次数时重新抛出包含原始 code 的 `DataError`。

## 审计

每次授权写入追加一条审计记录，包含操作者、操作、目标、专用可空列 `entityRevision` 中的目标修订号，以及记录公共入口的 `via`：`createNode`、`setNodeApis`、`setNodeParent`、`deleteNode`、`createRole`、`updateRoleGrants`、`deleteRole`、`upsertUser`、`deleteUser`，或用于内部协调路径的 `seed`。

`listAudit({ limit, offset, op, targetType, targetId })` 按稳定顺序显式分页，`limit` 上限为 200。该列命名为 `entityRevision` 是因为 channel one 将 `revision` 保留给记录自身的乐观锁计数器（见下文的能力缺口）。

## 并发

可能影响节点树形状的写入（`setNodeParent`）或影响是否至少保留一位管理员的写入（`upsertUser`、`deleteUser`），通过 `Permission` 自身 `lock` 模型中的唯一命名记录构造的建议锁串行化。channel one 没有跨模型事务，因此这是可用的最强原语；残余的崩溃窗口见 `docs.local/P0906-data-permission-module-design.md` 的“R0909 review revision”附录。

每次写入在修改受保护实体**之前**推进授权 epoch，因此不会出现修改已提交而其他实例仍看到旧 epoch 的状态。审计记录最后写入，所以审计存储失败可能造成审计轨迹缺口，但不会留下落后的 epoch。

同一 `userId` 的并发首次写入会在用户模型的唯一索引上冲突；有界重试使后一次尝试更新获胜者创建的记录，而不是直接暴露 `unique_violation`。

## 条件

```ts
function handler(context: Context) {
  return context.permission?.payload.conditions;
}
```

本模块**只**扩展 `Context` 的 `permission` 字段；`session` 位置属于 session 模块，默认 payload 读取器通过内部结构视图读取它，不重新声明其他模块的契约。

条件是数据权限标签，不是求值器。payload 保持为冻结的 `Condition[]`，以维持稳定的传输兼容性。`resolvePermissions()` 将相同字段合并成一个条件：只有一个唯一值时使用 `op: 'eq'`，多个值时使用 `op: 'in'` 和已排序、冻结的数组。对象和数组值会被**深度冻结**，因此处理器不能通过修改 `conditions[i].value` 改写收到的数据权限语义。在处理器中可用 `toConditionMap()` 构造按字段查询：

```ts
const conditions = toConditionMap(context.permission.payload.conditions);
const rows = await orders.findMany({ where: { region: { in: conditions.region ?? [] } } });
```

## 认证、端点与内置项

Permission 不负责认证或会话生命周期。认证逻辑可对 401 白名单请求调用 `markUnauthenticated(context)`；此后 permission 只有在匹配端点属于 `public` 节点时才放行。集成方可以注入读取器和刷新器，无需导入 session 模块。

每个写入边界都通过 `normalizeEndpointKey` 和 `canonicalizeEndpointKey` 规范化端点键：`createNode` 和 `setNodeApis` 的 `apis` 数组在持久化前规范化，`assertWhitelist` 在检查前规范化每个条目。`isDynamicEndpointKey` 同样基于规范化结果，而非直接检查 `':param'` 或 `'*'` 字符串，它会拒绝任何 `:param`、`*` 或 `ALL:` 键：`public` 节点不能包含这些键（`createNode` 同步抛出 `TypeError`，`setNodeApis` 在读取节点后抛出），401 白名单也不能接受（`assertWhitelist` 抛出 `TypeError`），无论动态段写成 `:id`、`:userId` 还是 `:param`。路由器的 404 和 405 在匹配路由到达 `check()` 前发生，所以仍可观察到；OPTIONS/CORS 预检需要更早的集成步骤。

`builtin` 是信任标记，不是公共输入字段：`createNode` 和 `createRole` 拒绝任何包含 `builtin` 键的输入对象（`TypeError`），即使值为 `false`。只有 `seed()` 能建立内置的 `permission`、`public` 根节点以及 `admin`、`everyone` 角色，无论同名记录是否存在。如果 `seed()` 之前存在使用保留名称的非内置记录，`seed()` 会原地协调（设置 `builtin: true`，恢复所需的根授权和父节点），而不是直接信任；已符合规范的记录不变，因而 `seed()` 保持幂等。

有子节点的节点不能删除。移动父节点时会遍历每个父 id，拒绝环或任何内置祖先，而不是依赖分页树快照。遍历和写入处于同一个建议锁内，因此两个方向相反的并发移动不能同时成功。401 白名单比 `public` 更严格：只接受精确的静态端点键，不接受 `:param`、`*` 或 `ALL:`。

## Channel-one 能力缺口

以下缺口被记录而非绕过；permission 不会越过 channel-one API：

- **没有跨模型事务**，因此上述建议锁加 epoch 优先顺序是可用的最强原子性。在获取锁之后、TTL 到期之前崩溃，可能使该命名临界区阻塞最多 5 秒。
- **`revision` 是保留字段名**，用于记录自身的乐观锁计数器，因此审计列使用 `entityRevision`。
- **`where` 仅提供 eq、in、has、startsWith**，所以 `listAudit()` 不能在数据库层按时间范围过滤；内存后过滤会静默破坏分页。

## 文件布局

`Permission` 是公共门面（参数验证、委托和 `check()`）。`store.ts` 管理所有模型句柄、epoch、审计写入和建议锁；`nodes.ts`、`roles.ts`、`users.ts`、`builtins.ts` 保存修改规则；`resolve.ts` 是纯解析器；`check.ts` 实现步骤；`cache.ts`、`errors.ts`、`validate.ts`、`inputs.ts` 和 `options.ts` 保存横切功能。
