# 公共包 API

使用 Bun 运行当前工作区中的示例：

```bash
bun demos/18.public-api/index.js
```

示例通过相对路径导入仓库根入口。在消费应用中，请改用包名：

```js
import {
  assertSchemaRefs,
  Data,
  DataError,
  Router,
  SchemaRegistry,
  validate,
} from '@all-tasks/bakery.js';
```

此示例打开一个内存 SQLite 数据库，使用 `count()` 触发按需存储准备，创建并读取一篇文章，更新其修订号，删除文章，并在 `finally` 中关闭会话。它还注册 Standard Schema 验证器，检查有效及无效的输入，并使用 `validate({ registry })` 和 `assertSchemaRefs()` 组装路由。示例不会启动 HTTP 服务器。架构测试另行验证实际路由请求，包括无效输入返回 400 的情况。

SQLite 使用 Bun 内置驱动。导入包的根入口以及使用 SQLite 或 schema 验证都不需要 `pg` 或 `mongodb`。只在打开 PostgreSQL 或 MongoDB 时安装对应的可选驱动。

架构测试将本工作区的运行时文件复制到临时的外部消费项目，并将本示例的根入口导入改为包名。测试只提供声明的运行时依赖，并验证两个可选数据库驱动都不可用。这证明禁用 Bun 自动安装时可以在本地消费该包，并不表示已经发布新的 npm 版本。

## 启动和停止服务器

运行本地 HTTP 示例：它会请求自身的响应，并在停止服务器后退出。

```bash
bun demos/18.public-api/server.js
```

构造 `Bakery` 时会立即启动 Bun 服务器。使用 `hostname: '127.0.0.1'` 和 `port: 0` 在分配的本地端口监听；可从 `app.server.url` 读取实际地址，从 `app.server.port` 读取分配的端口。

```js
import Bakery from '@all-tasks/bakery.js';

const app = new Bakery({ hostname: '127.0.0.1', port: 0 });
try {
  app.addSteps((context) => {
    context.response.body = 'Hello from Bakery';
  });
  const response = await fetch(app.server.url);
  console.log(await response.text());
} finally {
  await app.server.stop(true);
}
```

`server` 属性是对原始 Bun Server 的可枚举、只读引用。其方法仍然可用；Server 对象没有被冻结。`stop(true)` 会停止监听并关闭活动连接。任何 `Data` 会话都需要通过 `await data.close()` 单独关闭；停止 HTTP 服务器不会关闭数据库资源。
