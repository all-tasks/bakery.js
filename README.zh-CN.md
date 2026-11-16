# bakery.js

基于 Bun 的 RESTful API 框架。

## 理念

1. `Convention Over Configuration`（约定优于配置）
2. `KISS: Keep It Simple, Stupid`（保持简单）

## 公共包 API

运行在 Bun 上的应用可以从包的根入口导入框架及其数据、schema、路由、权限和资源 API：

```js
import Bakery, {
  assertSchemaRefs,
  Data,
  DataError,
  generateOpenAPI,
  Router,
  SchemaRegistry,
  validate,
} from '@all-tasks/bakery.js';

const data = new Data({ name: 'app', dialect: 'sqlite', file: ':memory:' });
const posts = data.model('post', { fields: { title: 'string' } });

try {
  await data.open();
  const created = await posts.create({ title: 'Hello' });
  console.info(await posts.findById(created.id));
  console.info(await posts.count());
} finally {
  await data.close();
}
```

模型存储会在 `open()` 后的首个命令执行时按需准备。SQLite 使用 Bun 内置驱动。根入口导入、SQLite 和 schema 验证无需安装 `pg` 或 `mongodb`；只有打开相应后端时才会加载这些可选驱动。`DataError` 提供可移植的数据错误码。`SchemaRegistry` 存储 Standard Schema 验证器，`validate({ registry })` 创建请求验证步骤，而 `assertSchemaRefs(router.getAllRoutes(), registry)` 在启动时检查路由引用。`generateOpenAPI({ routes, registry, info })` 将同一份路由契约转换为确定性的 OpenAPI 3.1.0 文档。

运行[公共 API 示例](demos/18.public-api/README.zh-CN.md)：

```bash
bun demos/18.public-api/index.js
```

本工作区的架构测试还会将运行时包复制到隔离的消费项目中，仅使用声明的运行时依赖通过包名导入。这些检查验证当前源码在本地的消费方式，并不意味着发布了新的 npm 版本。已有的根入口导出和深层导入路径仍然可用。

完整 API 请参阅[数据模块](modules/data/README.zh-CN.md)、[schema 模块](modules/schema/README.zh-CN.md)和 [OpenAPI 示例](demos/21.openapi/README.md)。运行 `bun run test:all` 可包含 Bun 架构和数据库测试。
