# 多账号群组消息工作台

本地演示项目基于 Node.js 24、TypeScript、PostgreSQL 16、React 18 和 Vite。消息网关与 Agent 默认使用随项目启动的本机模拟服务，无需第三方账号或在线模型密钥。开发协作使用了 Codex 和 AntiGravity。

## 启动与入口

先启动 PostgreSQL，并使用有权创建数据库的本机用户。以下命令适用于 macOS 或 Linux，在项目根目录执行（数据库只需创建一次）：

```sh
node --version
createdb group_console
export PGDATABASE=group_console
npm ci
npm run migrate
npm run dev
```

如需自定义连接参数，可在当前终端设置 `PGHOST`、`PGPORT`、`PGUSER` 或本地 `.env` 中的 `DATABASE_URL`。迁移脚本可重复执行；请始终使用独立开发/测试库，切勿连接生产数据库。

### 页面与服务入口

| 入口 | 地址 / 触发方式 | 说明 |
| --- | --- | --- |
| 工作台首页 | `http://127.0.0.1:15555/`（`PORT` 可调） | 本机默认管理员 `admin / admin`，只读访客 `viewer / viewer`（切勿公开部署默认口令）。 |
| 超时重试实测时间线（免登录直达） | `http://127.0.0.1:15555/#timeout-replay` 或登录页「查看超时重试实测时间线」 | 纯前端离线静态回放（来自基线 `810bd8a` 模拟网关实测的 39 条脱敏记录），不写库、不发信、不调模型、无外部跳转。 |
| 工作台内时间线入口 | 登录后左侧导航「回放」或空群引导页按钮 | 管理员与只读访客均可打开，切走或卸载自动清理回放定时器。 |
| 本机模拟网关 / Agent | `http://127.0.0.1:15556`（`MOCK_PORT` 可调） | `GATEWAY_URL` 或 `AGENT_URL` 未配置时由主进程自动拉起，状态存 `.local/mock.json`。 |
| 独立模型适配服务（可选） | `npm run agent:llm`（默认 `127.0.0.1:15558`，`LLM_PORT` 可调） | 仅在需要接入外部模型时于独立终端启动，详见下文「独立模型服务」。 |

### 谁在操作

- 登录后从侧栏打开「账号管理」，也可从 `/#accounts` 登录直达。服务号由数据库预置，管理员可按状态连接、标记离线、重连或释放，终态不能重连。只读操作员可看账号和历史，写请求由服务端拒绝。操作员身份与服务号、群内角色分开。
- 「群组」中选服务号发送己方消息。「模拟客户提问」和「模拟来信」仅用于生成测试入站事件，可能触发 Agent。两种身份的草稿分开，只在当前页面内存保留，不会自动发出。没有面向真实客户的登录端。
- 刷新或重新打开页面需登录。访问令牌、选群、草稿和消息只在内存中，启动清理旧版选群和登录键，不使用 IndexedDB 或 Cache API。接口响应禁止缓存。页面打开期间通过 HttpOnly 会话 Cookie 自动续期，服务端最长有效期 7 天，续期轮换，退出撤销。不同浏览器独立登录，共享服务端业务记录。

### 受邀公网演示开关

公网评审请使用独立数据库和虚构数据，并通过进程环境变量开启访问密钥与登录人机验证，切勿将密钥写入源码、前端变量、命令历史或日志。任一防护开关启用时，后端直接托管 `dist/` 构建产物（修改前端后需重新 `npm run build` 并重启），并应仅通过 HTTPS 反向代理暴露回环端口且转发 `/ws`。

| 环境变量 | 用途 |
| --- | --- |
| `DISABLE_DEFAULT_AUTH=1` | 关闭默认账号密码，仅允许访问密钥登录；缺少密钥或沿用默认密码时拒绝启动。 |
| `DEMO_ACCESS_KEY` / `PUBLIC_ACCESS_KEY` | 进程注入的高强度随机密钥（前者优先）；轮换重启后旧会话失效。 |
| `PUBLIC_BOT_GUARD=1` | 仅登录时做一次人机验证（`GET/POST /api/bot-guard/challenge`，HMAC 签名 90 秒一次性票据），并开启按 IP 限流（每分钟登录 10 / 挑战 120 / 写入 60 / 读取 900）。 |
| `TURNSTILE_SITE_KEY`、`TURNSTILE_SECRET_KEY` | 均留空使用内置算术题；同时设置启用 Cloudflare Turnstile；只设其一时拒绝启动。 |
| `SECURE_COOKIE=1`、`TRUST_PROXY=1` | HTTPS 下启用刷新 Cookie 的 `Secure` 属性；仅在同机可信代理覆写 `X-Real-IP` 时开启 `TRUST_PROXY=1`。 |

## 系统架构与可靠性设计

### 1. 模块与持久化

- **后端入口（`server/dev.ts`）**：校验数据库 schema 版本后拉起运行时，对外提供 `/api/*` REST 接口与 `/ws` 实时推送；访问令牌有效期 15 分钟，刷新凭据通过 HttpOnly Cookie 轮换，重放会吊销会话。
- **PostgreSQL 持久化（`server/store.ts`）**：
  - `console_state`：单行（`id = 1`）保存 `version` 与 `body` JSONB 快照，包含 `accounts`、`groups`、`jobs`、`messages`、`runs`、`sequences`、`sequenceRuns`、`seen`、`cursor` 与全局递增 `seq`。
  - `console_events`：与状态变更在同一数据库事务内写入有序事件，支撑 WebSocket 按 `sinceSeq` 补齐，以及 `GET /api/groups/:id/messages?sinceSeq=...` 返回最新页外的变动行 `changes`（历史翻页沿用 `before`）。
  - `console_sessions`：保存访问与刷新凭据哈希。
  - `tx()` 使用 `SELECT body FROM console_state WHERE id=1 FOR UPDATE` 串行提交，并显式禁止事务回调返回 Promise——**所有网关、模型和审核网络 I/O 均在事务外执行**，避免网络等待长期持锁。
- **主备选主（`server/runtime.ts`）**：通过 `pg_try_advisory_lock(555099, hashtext(current_schema()))` 选出单个主调度进程，按 150ms 周期推进 `tickAgents`、`tickOutbox`、`tickJobs`、`tickSequences`，并消费网关 SSE（断线重放按事件编号去重）。

### 2. 三类编号的分工

系统严格区分三层标识（见 `server/agent.ts` 与 `server/outbox.ts`）：

| 编号 | 所在位置 | 职责与边界 |
| --- | --- | --- |
| 模型工具调用号 `toolUseId` | `run.steps[].toolUseId`、`run.messages` | 配对单轮模型的 `tool_use` 与 `tool_result`，阻止同一 `run` 内重复使用同一调用号（`DUPLICATE_TOOL_USE_ID`）。 |
| 业务幂等键 `idempotency_key` | `send_message` 入参、`run.sends[]` | 在**同一 `run` 内**将发送键映射到唯一 `clientMsgId`；若恢复后模型换用新 `toolUseId` 携带同一 `idempotency_key`，直接复用原 `clientMsgId`（标记 `reused: true`）而不重复入队。**跨不同 `run` 不会自动合并**。 |
| 查件号 `clientMsgId`（及网关 `msgId`） | `console_state.body.messages[clientMsgId]`、`POST /send`、`GET /messages/by-client-id/:clientMsgId` | `enqueue()` 在联网前生成的 UUID，用于网关发信、超时后回查回执、补发沿用原号以及合并 SSE 回执与回显。网关确认落地后分配 `msgId`。 |

### 3. 超时、崩溃接管与可信 404 条件

- **发件箱先记账再联网（`server/outbox.ts`）**：
  - 每次发信前先在事务内将状态改为 `unknown`、`attempts++`，并持久化 `dispatchAt`、`queryAfter = dispatchAt + 2050ms`、`retryNotBefore = dispatchAt + GATEWAY_TIMEOUT_MS(8500ms) + 2050ms`（即 `+10550ms`）。
  - 若请求发出后进程崩溃未收到响应，接管进程读库发现 `unknown`，满 `queryAfter` 后可提前查到已落地的 200 回执；但在 `retryNotBefore` 之前不会把 404 当作补发依据。
  - 若明确收到 HTTP `504`，说明客户端已结束本次等待，将 `queryAfter` 与 `retryNotBefore` 同步设为 `now + 2050ms`（对应实测时间线场景 A 的 2169ms 与场景 B 的 2151ms）。
  - **可信 404 条件**：仅当 **查询实际发起时间 `queryStarted >= retryNotBefore`** 且网关明确返回 **`HTTP 404`**，同时群仍为 `active`、账号未进入终态，才允许将原 `clientMsgId` 重新置回 `queued` 补发；HTTP `202` 仅记为 `accepted`（已受理），仍需等待后续 `SSE message_sent` 或回查确认 `sent`。
- **Agent 与工具接管（`server/agent.ts`）**：
  - 每轮决策、待处理状态 `pending`、发送映射 `sends` 均持久化在 `console_state.body.runs[id]`。运行期间每 500ms 批量提交一次活跃耗时 `elapsedMs`，接管进程从已提交值继续计时（停机时长不计入，但突然中断可能漏记最后一次提交后的零散耗时）。
  - `send_message` 恢复时沿 `pending.clientMsgId` 继续等待发件箱终态；`kick_user` 因网关无幂等键，联网前先提交 `pending.kickStarted = true` 和 `confirmAfter = now + 7050ms`（5s 请求 + 2.05s 收敛窗），接管后**只查 `GET /members` 核实，绝不重放 `POST /kick`**。
  - 审核调用在发起前先占用 `pending.auditAttempts` 一次额度，进程崩溃会消耗该次额度。
- **账号、群与定时序列（`server/accounts.ts`、`server/groups.ts`、`server/sequence.ts`）**：
  - 账号状态迁移按 `expectedFrom` 串行校验，进入终态（`suspended` / `session_expired`）时同事务取消排队消息并移出群成员；退群先处理非群主，最后退群主。
  - 定时序列启动前全量预检 `{var}` 占位符并记录每步变量来源（默认值或第 N 步覆盖），以回执确认或跳过时刻推算下一步；接管时 `resumeSequences` 仅对已逾期的当前步骤重新按该步 `delaySeconds` 等待，防止重启突刺连发。

### 4. 重试上限与不可确认时的行为

- **发件箱补发上限**：`attempts < 2`，即首次发送 + 满窗可信 404 后**最多同号补发 1 次（总计最多 2 次）**；第 2 次仍超时且满窗 404 则标记 `failed`（`NETWORK_TIMEOUT`）。遇 `429` 限流不消耗尝试次数（`attempts--` 并排队至 `rateLimitedUntil`）。
- **查回执异常（不可确认）**：查询返回 `503`、非 `404` 错误或未满 `retryNotBefore` 的 `404` 时，消息保持 `unknown`，每 `400ms` 重新排期只重查（如场景 C 在 503 后 521ms 仅重查），**绝不重发 `POST /send`**。若查询服务持续不可用，同账号发件队列会等待保序直至恢复。
- **Agent 上限与阻断**：单轮最多 `12` 步（`MAX_TURNS = 12`）、活跃墙钟 `60s`（`WALL = 60_000`）、单次模型/审核超时 `TURN_TIMEOUT_MS`（默认 `12000ms`，范围 `10000–15000ms`）、连续协议错误 `3` 次停止；审核无明确结论满 `3` 次进入 `blocked`（`AUDIT_BLOCKED`）停止自动回复并转人工；单步等待发件箱回执上限 `5000ms`（超时返回 `SEND_TIMEOUT` 给模型，发件箱后台继续查证）；`kick_user` 遇成员列表不可读时保持 `reconciling`，每 `500ms` 仅重查成员，受 60s 运行时限约束。

### 5. 假设边界（不承诺绝对只执行一次）

- **不承诺绝对只执行一次**：本实现尽量通过「先落盘、后查证、满窗可信 404 才同号补发一次」降低重复风险，但客户端超时无法强约束外部网关。上述护栏依赖两项前提：① 网关在 8.5s 请求预算内完成裁决并在 2.05s 可见性窗口内可按 `clientMsgId` 查到已落地记录；② 多进程间系统时钟基本同步。若外部网关处理或落盘超出窗口，仍可能产生重复发送；严格只执行一次必须由下游网关原生提供幂等去重或权威终态接口。
- **其他边界**：单行 JSONB 快照与行锁面向中小规模演示，未做高吞吐压测；建群与移除成员网关接口无幂等键，建群成功但本地落盘前崩溃需在网关核对孤立群，记录移除意图后尚未发出就崩溃需人工复核；崩溃恢复后模型推理与只读查询可能重复执行。

## 第一次试用与离线回放

1. **离线查看超时重试时间线（免登录）**：打开 `http://127.0.0.1:15555/#timeout-replay` 或点击登录页「查看超时重试实测时间线」，切换场景 A（已到 504 查 200 不重发）、场景 B（未到 504 等 2151ms 查 404 同号补发、202 仅受理后由 SSE 确认）、场景 C（查询 503 后 521ms 只重查），试用播放/暂停、上一步/下一步、重播，核对同一 `clientMsgId` 与发送/查回执/落地计数。
2. **连接服务号并建群**：用 `admin / admin` 登录后在「账号管理」连接三个服务号，切回「群组」创建协作群（指定 1 名群主与 2 名成员）。
3. **群聊与自动回复**：选择发言身份发信观察回执；开启「自动回复」后使用「模拟客户提问」或「模拟来信」触发异常场景（`[finish]`、`[audit-block]`、`[bad-json]`、`[late-504]`、`[kick]`），在「运行记录 → 步骤详情」核查工具调用、已审核次数、原消息编号、`executionState` 与原始响应。
4. **定时发送与只读视角**：在当前群打开「定时发送」创建含 `{name}` 的序列，填写默认/分步变量并预检启动；退出后用 `viewer / viewer` 登录确认所有写入口已隐藏，并可通过侧栏「回放」查阅离线时间线。

## 构建与验证

```sh
npm run build        # tsc --noEmit 检查前后端 TypeScript 并构建 dist/
npm test             # 运行 server/*.test.ts（含 outbox、agent、sequence、llm、mock、timeoutReplay 单测）
npm run integration  # 集成测试（需专用本地 PostgreSQL 测试库，自动清理临时 schema）
npm run demo:recovery # 断点恢复实机演示（独立端口 + 临时 schema，验证发信与移除接管）
npx playwright-core install chromium
npm run e2e          # RUN_E2E=1 集成测试 + 无头 Chromium 端到端回归（支持 CHROMIUM_PATH）
```

执行 `npm run integration` 或 `npm run e2e` 前请先运行 `npm run build`（生产模式用例直接加载 `dist/`），并确保当前终端连接专用本地测试库而非业务库。`npm run demo:recovery` 会模拟主进程在发信落地后扣住响应/SSE 崩溃、备进程查回执复用同键，以及移除访客遇 503 只重查成员的完整恢复链路。

## 媒体下载与独立模型服务

### C1 媒体下载与清理（`server/media.ts`）

群内「模拟来信 → 媒体消息」或网关 `message` 事件携带与 `GATEWAY_URL` 同源的 `/media/:id` 时，主进程在消息提交后后台下载（不跟随重定向，单次超时 15s，上限 32 MiB，并发 3，最多重试 3 次），以数据库编号 + 随机 UUID 保存到 `MEDIA_DIR`（默认 `media/`），`localFilePath` 不对浏览器直接暴露，媒体内容不进入模型上下文。主进程启动时及每小时运行 `cleanupMedia()` 按 `MEDIA_RETENTION_DAYS`（默认 `30`）清理过期文件，并同事务跳过正在运行 Agent 的群及其共享路径引用。

### C2 独立模型服务（`server/llm.ts`）

默认演示使用本机规则模拟服务。如需接入真实模型，在单独终端配置以下环境变量后运行 `npm run agent:llm`，并在工作台终端设置 `AGENT_URL=http://127.0.0.1:15558 npm run dev`（密钥仅通过进程环境注入，勿提交或写入前端；仅输入虚构测试内容）。未显式设置 `LLM_PROVIDER` 时，存在 `ANTHROPIC_API_KEY` 走 Anthropic Messages API（`/v1/messages`），否则走 OpenAI 兼容 `/chat/completions`。

| 服务 | 环境变量 |
| --- | --- |
| Claude 官方 | `LLM_PROVIDER=anthropic`、`ANTHROPIC_API_KEY`（默认 `ANTHROPIC_BASE_URL=https://api.anthropic.com`、`ANTHROPIC_MODEL=claude-sonnet-4-5`） |
| Kimi Anthropic 兼容端点 | `LLM_PROVIDER=anthropic`、`ANTHROPIC_BASE_URL`（如 `https://api.kimi.com/coding`）、`ANTHROPIC_API_KEY`、`ANTHROPIC_MODEL` |
| Gemini | `LLM_PROVIDER=gemini`、`GEMINI_API_KEY`、`LLM_MODEL`（留空 `LLM_BASE_URL` 与 `LLM_API_KEY`，走官方 OpenAI 兼容根地址） |
| 其他 OpenAI 兼容服务 | `LLM_PROVIDER=openai`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL` |

适配器的 11.5 秒等待覆盖响应头和响应体。超时或供应商 HTTP 504 按 `TURN_TIMEOUT` 处理，输出截断按无效决策记录 `OUTPUT_TRUNCATED`，都在原有步数与时间预算内提示精简重试。适配器在已有发送回执或等待回执超时后阻止换键重复发送。没有联网搜索工具，研究型问题只能基于已有材料回答。接入测试使用回环模拟上游，不证明真实模型能在时限内答完。

仅对能识别为多组“单价元 + 月销或销量整数”且要求销售额占比的中文问题，适配器用分为单位计算总额，要求按输入顺序返回各项百分比并逐项核验舍入。占比不符会在调用发送工具前拒绝该决策。其他单位、复杂表格、名次重排、外部事实和建议质量均不在此校验范围内。

审核端点 `/agent/audit` 使用本地规则，拦截疑似凭据与自动移除等请求；如需限制外发内容，可在模型服务进程设置 `LLM_OPT_IN_ONLY=1`（仅允许带 `[LLM] ` 前缀且 ≤300 字符的触发消息与历史）。

## 许可证

本项目采用自定义的 [MIT Non-Commercial License（MIT-NC）](LICENSE)。Copyright (c) 2026 detongz。

个人和组织可为非商业目的免费使用、学习、复制、修改和分发本项目。企业也可为技术评审运行和修改代码。复制或分发本项目或其实质性部分时，须保留版权声明和完整许可文本，修改版同样受非商业条款约束。

**商业使用须事先获得版权方许可。** 商业用途包括销售或出租软件、集成到商业产品或服务中，以及部署用于企业日常业务运营。
