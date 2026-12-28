# 多账号群组消息工作台

本地演示使用 Node.js 24、TypeScript、PostgreSQL 16、React 18 和 Vite。消息网关与 Agent 都是随项目运行的模拟服务。无需第三方账号或模型密钥。开发协作使用了 Codex 和 AntiGravity。

## 启动

先运行 PostgreSQL，使用能创建数据库的本机用户。以下命令适用于 macOS 或 Linux。在项目根目录执行，数据库只需创建一次。

```sh
node --version
createdb group_console
export PGDATABASE=group_console
npm ci
npm run migrate
npm run dev
```

如需指定数据库连接，在当前终端设置 PGHOST、PGPORT、PGUSER 等连接参数，或在本地 .env 设置 DATABASE_URL。迁移可重复执行。维护独立数据库，切勿使用生产连接。新终端需重新设置同一组环境变量，或使用 .env。

浏览器打开 http://127.0.0.1:15555/ ，模拟服务默认占用 15556 端口。通过 PORT 和 MOCK_PORT 可调整。请仅限本机演示。演示用的管理员账号和密码均为 admin，只读账号和密码均为 viewer。不要公开部署这些账号。

## 第一次试用

1. 管理员在「账号」连接三个服务号。切回「群组」建群，指定一位群主、两位成员，等待建群完成。
2. 在聊天框选发言身份，发一条消息并观察回执。打开「自动回复」，点输入框上方的「客户提问」，输入虚构问题并点「模拟提问」，模拟服务会回复「收到」及原文。也可从「演示」选择异常场景，查看「运行记录」里的工具、入参、审核和结果。己方发言不会触发自动回复。
3. 模拟服务默认读取最近消息，再回一条收到提示。模拟来信含 `[finish]` 时只结束并记录摘要，`[audit-block]` 可观察审核无结论后的人工接管，`[bad-json]` 可查看协议错误，`[late-504]` 可验证同键重试。仅在测试群使用 `[kick]`，该动作受群开关、角色与审核限制。
4. 在当前群点「定时发送」创建序列。可在步骤文本中写 `{name}`。输入默认变量或分步值，预检后再确认启动。定时发送独立于自动回复。
5. 退出后用 viewer 登录，查看同一批群组和记录。新安装的数据库没有预置聊天或模板。

## 验证

```sh
npm run build
npm test
npm run integration
npx playwright-core install chromium
npm run e2e
```

如有兼容的 Chromium，可跳过浏览器安装，用 `CHROMIUM_PATH=/path/to/chromium npm run e2e`。端到端命令包含集成测试。使用可创建临时 schema 的专用测试库账号，测试会另起本地进程和模拟网关，并清理临时 schema。请勿连接真实业务数据库。

## 范围

业务状态和事件保存在 PostgreSQL，模拟网关使用 .local/mock.json。要切换至符合约定的外部服务，可配置 GATEWAY_URL 与 AGENT_URL。TURN_TIMEOUT_MS 默认 12000，限 10000 至 15000。模拟服务按规则选择工具，不具备真实大模型问答能力。未实现媒体下载清理或独立真实模型适配服务。

单行 JSONB 状态快照与数据库事务锁适合小规模演示。未做生产吞吐压测。进程突然中断时，最后一个未持久化的计时间隔可能漏计。成员移除结果不明时会查询成员，网关持续不可用时不能保证最终判定。
