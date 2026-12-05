# 资源域名门卫 Worker（`resources.nkustudy.top`）

`worker.mjs` 是一个没有依赖的 Cloudflare Worker，挂在 `resources.nkustudy.top` 前面，代替 R2 的自定义域把文件发给访问者，并决定谁能取课程文件。

| 路径 | 行为 |
| --- | --- |
| `avatars/`、`content/`、`guide-sources/` | 公开。任何人都能取，走 Cloudflare 缓存。 |
| `resources/`（课程资源） | 必须带本站服务器签发的签名链接（`?nk_exp=…&nk_sig=…`，10 分钟内有效），校验通过才从 R2 取，不缓存。 |
| `backups/`、`temp/` | 私有目录。两种模式下都回 404，观测模式下也不交给 R2。 |
| 其它路径 | 强制模式回 404；观测模式照常交给 R2（多半是 404），只在响应头里标记。 |

两种模式由变量 `GATE_MODE` 决定：

- `observe`（只观测）：除私有目录外的请求照常从 R2 取，行为和挂在 Worker 之前一致，只在响应头 `x-nk-gate` 里标出「换成强制模式会怎样」。
- `enforce`（强制）：真正拦截。没有有效签名的课程文件回 403，名单之外的路径回 404。

私有目录由变量 `GATE_PRIVATE_PREFIXES` 决定（逗号分隔，默认 `backups/,temp/`），不随模式变化：响应头是 `x-nk-gate: deny:private`，不查缓存，带签名也不放行；同时列进公开名单也不放行。

签名链接由网站服务器签发（`server/campus-network.mjs` 的 `signDownloadLink`），格式是 `HMAC-SHA256(共享密钥, "v1\n<编码后的路径>\n<过期时间>")` 的十六进制；两边的互通由 `test/resource-gate-worker.test.mjs` 验证。**改任何一边都要同时改另一边。**

课程页的「打包下载选中」要在浏览器里跨域读取 `resources.nkustudy.top` 上的课程文件，这要求响应带 `Access-Control-Allow-Origin`。R2 存储桶自己的跨域配置只在请求直接到达存储桶时生效，域名挂到 Worker 之后就不再起作用，所以由 Worker 来加这个头：

- 请求的来源（`Origin`）在名单里时，所有响应都带 `Access-Control-Allow-Origin: <该来源>` 和 `Vary: Origin`，预检请求（`OPTIONS`）回 204。名单由变量 `GATE_CORS_ORIGINS` 决定（逗号分隔，默认 `https://nkustudy.top` 和 `https://new.nkustudy.top`）；写的是完整来源，协议、域名、端口都要一致。
- 其它来源照常应答，但不带允许跨域读取的头，它们的页面脚本读不到内容。读取不涉及凭据，不设 `Access-Control-Allow-Credentials`。
- 头是取到文件之后才加的，缓存里的副本不带它，所以命中缓存和没命中都按当次请求的来源回答。

## 部署（Cloudflare 控制台）

前提：能登录 `nkustudy.top` 所在的 Cloudflare 账号；服务器上已经配好 `DOWNLOAD_LINK_ORIGIN` 与 `DOWNLOAD_LINK_SECRET`（预览环境已配）。菜单名称以控制台当时的显示为准，下面是 2026 年 12 月控制台的叫法。

1. **新建 Worker**：左侧「计算（Workers）」→「Workers 和 Pages」→「创建应用程序」→「从 Hello World! 开始」→ 名称填 `nkustudy-resource-gate` →「部署」。「来自 Git 仓库」「选择模板」「上传您的静态文件」都不适用。
2. **粘贴代码**：点「编辑代码」，把左边 `worker.js` 的内容全部替换成 `worker.mjs` 的内容 →「部署」。
3. **绑定存储桶**：Worker 的「概述」页 →「绑定」→「添加绑定」→「R2 存储桶」→ 变量名称填 `BUCKET`，选择资源桶 `nkustudy` → 保存。
4. **填变量与密钥**：同一页的「运行时变量和密钥」→「添加变量」，添加两条：
   - 类型「密钥」，名称 `GATE_SECRET`，值是服务器上的 `DOWNLOAD_LINK_SECRET`（维护者会给你一份保存在本机的文件）。只复制密钥本身，不要带上末尾的换行或空格：带上了这里不会报错，要到强制模式才会让所有下载失败；
   - 类型「文本」，名称 `GATE_MODE`，值 `observe`。

   页面上「更新您的 Wrangler 配置」的提示只针对用 Wrangler 部署的情况，在控制台操作可以关掉。
5. **把自定义域从存储桶挪到 Worker**（从这一步起，资源域名的请求开始经过 Worker）：
   1. 「R2」→ 存储桶 `nkustudy` →「设置」→「自定义域」→ 找到 `resources.nkustudy.top` → 删除；
   2. 马上回到 Worker 的「域」标签 →「添加」→「自定义域」→ 填 `resources.nkustudy.top` → 添加域名。提示域名仍被占用就等一分钟再试。

   挪之前先确认请求量：观测模式下每个请求同样计入 Worker 请求，免费版每天 10 万次，超出后这个域名上的所有文件都会报错（见「已知限制」）。

   两步之间域名会有几分钟解析不到（头像、插图、课程文件都受影响），请挑访问量低的时候做，做完告诉维护者。
6. **观察一段时间**（建议至少几天）：确认头像、插图、指南原件、课程文件都正常，后台「校园网下载」页显示「已就绪：本站域名转发」。
7. **切到强制**（维护窗口内，由负责人决定）：把 `GATE_MODE` 改成 `enforce`。这一刻起，没带签名的课程文件链接全部失效。

### 更新已部署的代码

Worker 已经部署过、只是 `worker.mjs` 改了的时候：「计算（Workers）」→「Workers 和 Pages」→ 点 `nkustudy-resource-gate` →「编辑代码」→ 把左边 `worker.js` 的内容全部替换成 `worker.mjs` 的内容 →「部署」。绑定、变量和密钥不受影响，不需要重填。部署后按下面的「验证」检查一遍，改过跨域处理时尤其要看带来源的那两条。

## 验证

部署后（观测模式）用 `curl -sI` 看响应头：

```bash
curl -sI https://resources.nkustudy.top/content/about/<某张插图>.png        # x-nk-gate: observe:allow-public，200
curl -sI https://resources.nkustudy.top/resources/<某个课程文件>             # x-nk-gate: observe:would-block，200（观测模式照常给文件）
curl -sI https://resources.nkustudy.top/backups/<任意>                      # 404，x-nk-gate: deny:private（两种模式都是）
```

密钥有没有填对，观测模式下只能这样看：让维护者用服务器上同一把密钥签出一条链接，响应头应是 `x-nk-gate: observe:allow-signed`。仍是 `observe:would-block` 就是 `GATE_SECRET` 两边不一致（多半是多了换行）。

切到强制模式后：

```bash
curl -sI https://resources.nkustudy.top/resources/<某个课程文件>             # 403，x-nk-gate: enforce:block
curl -sI https://resources.nkustudy.top/<名单之外的任意路径>                # 404，x-nk-gate: enforce:block
curl -sI https://resources.nkustudy.top/backups/<任意>                      # 404，x-nk-gate: deny:private
```

带签名的链接由网站产生：在校园网里打开 `new.nkustudy.top` 的课程页点下载，或调用 `GET /api/v1/resources/download-url`。

每次改动 Worker 之后还要查跨域（课程页「打包下载选中」靠它）：

```bash
# 站点的来源：必须输出 access-control-allow-origin: https://nkustudy.top
curl -sS -o /dev/null -D - -H 'Origin: https://nkustudy.top' https://resources.nkustudy.top/resources/<某个课程文件> | grep -i access-control-allow-origin
# 名单外的来源：不应该有输出
curl -sS -o /dev/null -D - -H 'Origin: https://example.com' https://resources.nkustudy.top/resources/<某个课程文件> | grep -i access-control-allow-origin
```

然后在浏览器里打开 `nkustudy.top` 的课程页，勾选一个文件点「打包下载选中」：应得到 ZIP。弹出 “Failed to fetch” 就是缺了这个头。

## 回退

| 目标 | 操作 | 生效 |
| --- | --- | --- |
| 强制 → 只观测 | Worker 的 `GATE_MODE` 改回 `observe` | 立即 |
| 完全回到 Worker 之前 | Worker「域和路由」里删掉 `resources.nkustudy.top`，再到 R2 存储桶「自定义域」里把它加回去 | 几分钟内 |

## 已知限制

- Workers 免费版每天 10 万次请求（UTC 零点、即北京时间早上 8 点重置），超出后该域名上的所有文件都会报错，观测模式下也一样；付费版（每月 5 美元，含 1000 万次）没有每日上限。所以要在挪域名之前确认 `resources.nkustudy.top` 的日请求量明显低于 10 万。
- 带 `Range` 或条件请求头（`If-None-Match` 等）的请求不经过缓存，直接交给 R2；浏览器在线看 PDF 时会多发几次这类请求。
- 强制模式下课程文件每次下载都直接访问 R2（按请求计入 Class B 操作），不缓存。
- `GATE_MODE`、`GATE_SECRET`、`BUCKET` 任一项缺失或写错时，Worker 对所有请求回 500 并在正文里说明缺什么，不会悄悄放行。

## 修订记录

- 2026-12-06：`backups/`、`temp/` 改为私有目录，两种模式下都回 404。观测模式原本把名单之外的路径一律照常交给存储桶（只加标记），备份与临时文件也会被发出去；现在这两个目录优先于公开与签名名单、带签名也不放行、不查缓存，其它路径的行为不变。
- 2026-12-05：补上跨域响应头。12 月 4 日域名挂到 Worker 之后，响应里不再有 `Access-Control-Allow-Origin`（存储桶自己的跨域配置不再生效，而 Worker 没有处理跨域），课程页「打包下载选中」一直报 “Failed to fetch”，直到 12 月 5 日被发现。单个文件的「下载」是普通链接跳转，不受影响。当天的切换验证只看了响应头里的判定标记和文件能否取到，没有查浏览器里的跨域读取，所以「验证」一节加上了带来源的检查。
