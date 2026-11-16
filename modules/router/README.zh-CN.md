# Bakery.js -- Router

## 原理

Bakery.js 路由器使用 `radix tree`（基数树）[^1]结构存储路由，称为路由树（routeTree）。每个请求都会在路由树中查找路由，且每次只找到**一条**[^2]。路由器根据请求的 `method` 和 `path` 查找路由。路径被拆分为多个 `segment`，每个 segment 都作为键查找路由树上的 `node`。路由器**优先**[^3]查找匹配的 segment 节点；如果找不到，则尝试 `param` 节点，并将 segment 作为参数值。如果仍找不到，则尝试匹配剩余路径段的 `wildcard` 节点（标记为 `*`）。通配符在所有 segment 类型中优先级最低。如果没有匹配的节点，路由器抛出 404 错误。完整路径匹配后，路由器**优先**[^4]查找匹配的方法路由；如果找不到，则尝试 `ALL` 方法路由。如果仍找不到，则抛出 405 错误。路由过程中，路由器收集所有节点步骤、方法步骤和路由步骤，并按顺序执行。

## 概念

- **Router**：Bakery.js 中用于路由请求的主要中间件。它在 routeTree 中查找路由，在此过程中激活路径上的节点处理过程，并汇集方法、节点路由和路由处理过程。找到合适的路由后，使用这些处理过程处理请求并生成响应。
- **prefix**：路由器下所有路由的路径前缀。例如，路由为 `GET:/users/:id`，前缀为 `/api/v1` 时，完整路径是 `/api/v1/users/:id`。设置前缀时，路由器类构造函数会在路由树上生成节点，并将当前节点设为前缀路径的最后一个节点。
- **RouteTree**：存储路由的基数树结构，由 Node 和 Route 组成。
- **Node**：
- **Route**：
- **Routing**：
- **Segment**：
- **Param**：
- **Method**：
- **Node Processes**：
- **Method Processes**：
- **Route Processes**：

[^1]: https://en.wikipedia.org/wiki/Radix_tree
[^2]: 许多 Web 框架的路由器会找到所有匹配路由并将请求分发给它们。例如，同时存在 `GET:/users/current` 和 `GET:/users/:id` 时，请求 `GET:/users/current` 会被分发给两条路由，而我们只希望它被分发给 `/users/current`。因此 Bakery.js 每次只查找一条路由。
[^3]: segment 节点的优先级始终高于 param 和 wildcard 节点。例如，对于 `GET:/users/:id`、`GET:/users/current` 和 `GET:/users/*`，请求 `GET:/users/current` 会被分发给 `GET:/users/current`，与路由定义顺序无关。
[^4]: 其他方法（GET、POST、PUT、DELETE、PATCH、HEAD、OPTIONS）的优先级始终高于 `ALL`。例如，同时存在 `ALL:/users/:id` 和 `GET:/users/:id` 时，请求 `GET:/users/1000` 会被分发给 `GET:/users/:id`，与路由定义顺序无关。
