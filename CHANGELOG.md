# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。

## [0.8.3] - 2026-12-24

### 兼容性

- **DSH 0.4 系列适配（精确目标 0.4.0-alpha.1）**：在隔离安装的
  `@deepseek-ai/dsh@0.4.0-alpha.1`（Cordis 4.2.2-alpha.3、Node 26.13.1）上验证兼容门禁、
  profile 安装、`dump-config` 入口、真实 `SessionStore` 事件与 `session/event` 派发、
  web profile 加载激活与卸载清理；`@deepseek-ai/dsh@0.3.0-rc.4` 做同项回归。
  0.4.0-alpha.1 仍是 alpha 预发布，不冒充正式 0.4.0。
- 核对 0.4.0-alpha.1 实际实现：`snapshotEvents()` 仍保留（已弃用）并新增异步
  `readEvents()`，本插件保持既有同步读取以兼容旧宿主；`turn/end`（含嵌套
  `aborted`/`error` 原因与新增 `forked`）、`approval/policy`、`approval/asked`、
  `tool/call`、`user/message`、`goal/change` 字形未破坏现有路径，无需运行时代码改写。
- `engines.dsh: ">=0.1.5-rc.1"` 保持无上限不变（0.4.0-alpha.1 在
  `includePrerelease` 门禁下直接匹配）；`dsh.compatibility.dshReleases` 新增
  `0.3.0-rc.4` 与 `0.4.0-alpha.1`；Cordis peer 范围扩展为
  `^4.0.2 || ^4.2.2-alpha.3`，保留旧宿主支持并显式接纳 0.4 宿主 Cordis。
- 修正插件启动日志/激活提示里的版本常量，使其与 `package.json` 版本一致。

### 测试与 CI

- `npm test` 预加载通知进程测试替身，拦截 `powershell.exe`/`wslpath`，避免测试在
  WSL/Windows 上触发用户桌面通知；新增 0.4 事件形状、卸载注销、错误分支等测试。
- 新增 `npm run test:host -- <宿主目录> --expect <版本>`，在隔离 `DSH_HOME`、
  HOME、缓存与端口下执行真实宿主验证；CI 增加 `0.4.0-alpha.1` 与 `0.3.0-rc.4`
  矩阵，现有 tag 触发发布流程保持不变。
- 兼容说明（中/英文 README、CONTRIBUTING）同步更新，并单列验证边界：本次未使用
  Windows 真机，真实 toast 渲染仍需真机确认。

## [0.8.2] - 2026-11-29

### 兼容性

- **DSH 0.2.3-alpha.3**：兼容矩阵增列 alpha.3；`snapshotEvents()` / `turn/end`
  读取契约未变，20 项测试与隔离实例装载通过。

## [Unreleased]

## [0.8.1] - 2026-10-17

### 兼容性

- **适配 DSH 0.2.1-rc.1 / rc.2**：新增 `engines.dsh: ">=0.1.5-rc.1"`。DSH 0.2.1 起
  兼容性门禁优先读取 `engines.dsh`，未声明时才回退到 `peerDependencies`；本插件
  仍保持无上限范围，0.1.5-rc.1 起的宿主均可加载。
  `dsh.compatibility.dshReleases` 新增 `"0.2.1-rc.1"` / `"0.2.1-rc.2": "compatible"`。
- **验证**：0.2.1-rc.1 依赖集下 `npm test` 20/20 通过；0.2.1-rc.1 与已安装的
  0.2.1-rc.2 均通过 DSH 的 `evaluatePluginCompatibility()` 门禁。本次无运行时代码
  变更：插件只依赖 Cordis 事件与 `snapshotEvents()`，该 API 在 0.2.1 中仍保留。


## [0.8.0] - 2026-10-14

### 新增

- **多语言 toast 文案（`locale` / `messages`）**：新增内置语言包 `zh`（默认，**保持现有文案不变**）、
  `en`、`ru`，并由 `locale` 选择；任意一条文案都可用 `messages` 按 key 覆盖，覆盖优先于语言包。
  占位符（`{turn}` / `{tool}` / `{reason}` / `{version}` / `{code}`）由事件数据代入：未知占位符
  **原样保留**而非清空，非字符串覆盖值被忽略，未知 `locale` 回退默认语言包——写错不会产生空正文或
  `[object Object]`。默认值不变，故本次改动对既有安装零影响（升级后文案与行为完全一致）。
- 审批（`approval`）与提问（`ask-user`）路径的日志行补充 `title` 与 `body` 字段，与既有的
  `notify` 行对齐，便于排查「实际发出去的文案是什么」。新增字段为**增量**，不破坏既有日志消费方。

### 测试

- `test/probe.test.mjs` 新增 5 个用例（共 20/20 通过）：
  - `resolveMessages`：各语言包**键集合一致**、每条文案非空、`{turn}` / `{tool}` / `{reason}` /
    `{version}` / `{code}` 占位符**逐项齐备**（漏一个即变红）、未知 `locale` 回退默认包、
    `messages` 覆盖优先于语言包、非字符串覆盖被忽略、`messages` 非对象不崩；
  - 端到端 `locale=en` / `locale=ru`：完成回合正文与轮次后缀（`Task completed (turn 1)` /
    `Задача завершена (раунд 1)`）；
  - 端到端 `messages` 覆盖：未覆盖的键仍用所选语言包；
  - 端到端 approval / ask 的标题与正文，含 `approvalGeneric` 与 `askFallback` 两条兜底文案。

### 修复

- `resolveMessages` 的 locale 查找改用 `Object.hasOwn`：`locale` 若恰为 `Object.prototype` 成员名
  （`constructor` / `toString` / `__proto__` / `hasOwnProperty` / `valueOf`），裸索引会取到函数、
  展开成空包，正文渲染成字面量 `undefined` —— 与「未知 locale 回退默认包」的承诺不符。
  现在与其它未知 locale 一样回退 `zh`。

## [0.7.8] - 2026-09-29

### 兼容性

- **适配 DSH 0.2.0-rc.1**：DSH 0.2.0-rc.1 新增插件兼容性门禁，对所有
  `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 做 `includePrerelease` 的 semver 校验，
  旧范围 `^0.1.7-rc.1` 不匹配 0.2.0-rc.1，会导致整个 bundle 被跳过
  （`skipping profile bundle`）。本插件不声明任何 `@deepseek-ai/dsh-*` peer
  （只声明 `@deepseek-ai/cordis`，不参与门禁），故 peer 范围无需改动；本版仅同步
  兼容矩阵与徽章。
- 本机 **0.2.0-rc.1** 真实装载验证通过（插件正常加载、零错误，无门禁跳过告警）；
  兼容矩阵 `dsh.compatibility.dshReleases` 新增 `"0.2.0-rc.1": "compatible"`，
  README 徽章与兼容性声明同步更新。

## [0.7.7] - 2026-09-25

### 兼容性

- **适配 DSH 0.1.7-rc.1 / 0.1.7-rc.2**：在本机 **0.1.7-rc.1** 与 **0.1.7-rc.2** 上
  真实装载运行通过（插件正常加载、零错误；`dsh-notify` 入口激活）。
  `dsh.compatibility.dshReleases` 新增 `"0.1.7-rc.1"` / `"0.1.7-rc.2": "compatible"`；
  README 徽章与兼容性声明同步。0.1.7-rc.1 → rc.2 的官方 `@deepseek-ai/dsh-*` 公开
  API 无移除、无改名（`dsh-session` 等为增量新增），本插件无源码适配需求。
- **`snapshotEvents()` 弃用（延期迁移）**：DSH 0.1.6-alpha.1 起将
  `Session.snapshotEvents()` / `eventAt()` / `ownEvents()` 标记为 `@deprecated`，
  0.1.7-rc.1 Release Notes 重申；官方 Agent Note 明确"新调用被禁止，但现有未迁移
  逻辑可暂时保留"。本插件的历史读取（通知摘要 / `/goal` 轮次检查）属既有逻辑，
  继续使用该访问器，并在 `lib/index.js` 的 `sessionEvents()` 头注记录延期理由与
  迁移触发条件（待 DSH 提供异步分页读取替代后再迁移）。无源码逻辑变更。

### 其它

- `lib/index.js` 的 `VERSION` 常量同步提升为 `0.7.7`，与 `package.json` 一致。
- 测试版 `0.7.7-beta.0`（`--tag beta`）的内容随本版一并正式发布。

## [0.7.6] - 2026-09-22

### 兼容性

- **新增 `dsh.compatibility` 声明**（DSH STORE 上架契约）：`dsh` 字段下新增
  `compatibility`（保留原 `bundle`），逐版本声明兼容矩阵——`dshReleases` 中
  `0.1.5-rc.1` / `0.1.5-rc.2` / `0.1.6-alpha.2` 均为 `compatible`（三版本已在本机
  真实装载运行，插件正常加载、零错误）；`node` 范围 `>=20`，与 `engines.node` 一致。
  未实测的版本不声明（扫描时按 `unknown` 处理）。

### 其它

- `lib/index.js` 的 `VERSION` 常量同步提升为 `0.7.6`，与 `package.json` 一致。

## [0.7.5] - 2026-09-20

### 修复：DSH 0.1.2-alpha.4+ 已无 `session.events`，历史读取改用 `snapshotEvents()`

- **根因**：`Session` 的公开 `events` 属性**自 DSH 0.1.2-alpha.4 起就不再存在**（0.1.2-alpha.3
  及更早仍有 `get events()`；本机逐个解包 npm 上 `@deepseek-ai/dsh-session` 的
  0.1.0-rc.8 / 0.1.2-alpha.3 / 0.1.2-alpha.4 / 0.1.5-rc.2 核实），历史事件改为按需读取
  `snapshotEvents(fromSeq?, toSeqExclusive?)`（返回 `readonly SessionEvent[]`）。也就是说该降级
  覆盖插件声明支持的全部版本（0.1.2-alpha.4+），并非 0.1.5 才出现的回归。插件旧代码在两处读取
  `session?.events ?? []`：
  - `turnWindow()`（通知摘要 / `/goal` 轮次识别）；
  - `effectivePolicy()`（审批策略读取）。

  该属性恒为 `undefined`，`?? []` 兜底后**静默降级**（不报错但功能失效）：通知摘要
  （excerpt）为空、`userSource` 恒 `undefined` 导致 `/goal` 中间回合静默失效、审批策略恒
  读不到导致 `never` 策略下仍发多余审批提醒。
- **修复**：新增 `sessionEvents(session, onUnavailable)` 辅助函数，统一两处历史读取：
  - **优先旧 API** `session.events`（`Array.isArray` 命中）——只对 DSH ≤ 0.1.2-alpha.3 生效；
  - **回退新 API** `session.snapshotEvents()`（本机在 DSH 0.1.5-rc.1 的
    `@deepseek-ai/dsh-session`（0.1.5-rc.2）上核实的契约：直接返回 `readonly SessionEvent[]`）；
  - 全程 `try/catch` 容错：`snapshotEvents()` 抛错时返回 `[]`，**历史读取异常绝不打断通知路径**；
  - **降级不再静默**：两条失败路径经 `onUnavailable` 写入 notify.log 的 `history-unavailable`
    条目（含原因），避免同类问题再次无声无息。
- **兼容范围**：0.1.2-alpha.4+ 走 `snapshotEvents()`；旧 API 分支仅服务 DSH ≤ 0.1.2-alpha.3
  （按 README，这类版本使用插件 0.7.3）。探针套件在真实 Cordis 上 15/15 通过，并按上述版本谱系
  核对契约。
- **测试**：`test/probe.test.mjs` 新增 `sessionEvents()` 路径用例（旧 API 命中 / 新 API 命中 /
  都不可用返回 `[]` / `snapshotEvents` 抛错不崩 / 失败经 `onUnavailable` 上报）与「仅提供
  `snapshotEvents()` 的 0.1.2-alpha.4+ 式会话仍能生成摘要、`/goal` 终态判定与 `never` 策略
  抑制」的端到端用例、以及「历史读取抛错时通知照发并留痕」（turn/end 与 approval 两条路径各一）
  的端到端用例；0.1.2-alpha.4+ 式会话 stub 改用 class 方法，确保 this 绑定被真实覆盖；
  `onUnavailable` 本身也做了异常隔离，上报失败不得反过来打断通知路径。
- **文档**：README 与 README.en.md 的 FAQ 补齐并修正升级指引——Issue #1（重启后通知静默：
  **0.7.2 及更早**有缺陷，**0.7.3 已修**，建议升到 0.7.5+）与 Issue #2（0.1.2-alpha.4+ 的
  `session.events` 静默降级，升 0.7.5+）；README 的 DSH 兼容徽章同步到 0.1.5-rc.1。

### 其它

- `lib/index.js` 的 `VERSION` 常量此前停留在 `0.7.3`（发布 0.7.4 时漏改），本次一并更正为
  `0.7.5`，与 `package.json` 一致。

## [0.7.4] - 2026-09-04

### 兼容：DSH 0.1.2-alpha.4

- **peerDependencies**：`@deepseek-ai/cordis` `^4.0.1` → `^4.0.2`（alpha.4
  各包一致声明的版本）。
- **真实-Cordis 探针**：新增 `test/probe.test.mjs`（devDependency
  `@deepseek-ai/cordis ^4.0.2`，`--legacy-peer-deps` 安装），在真实 Context 上
  挂载插件，按 harness-src @ 0.1.2-alpha.4 核实的会话事件字形合成 session
  stub 并经 `session/event` 火线派发，断言 JSONL 日志（
  `<tmpdir>/dsh-notify/notify.log`）的 notify / approval / ask-user 行与
  过滤行为：
  - turn/end completed → notify（标题/轮次/截断摘要）；原因不在 `reasons`
    内不通知；
  - 子代理过滤：`delegationDepth ≥ 1` / `header.origin === 'subagent'`
    过滤，恢复主会话（深度 0）通知；`includeSubagents: true` 放行；
  - approval/asked：`approval/policy` 为 `ask` 时通知、`never` 时抑制；
  - goal 轮静默：`user/message` source.kind `goal` + round > 0 时仅终态
    （`goal/change` operation `complete`）通知，非终态（`edit`）抑制；
  - ask_user_question 直接调用与 run_code 内嵌调用均提取问题文本。
- **脚本**：`npm test` = `node --test "test/*.test.mjs"`（显式限定 `test/`
  目录，避免 `node --test` 默认 glob 误拾取面向 Windows 宿主手工运行的
  `scripts/smoke-test.mjs`）。
- **事件字形核对结论**：`0.1.0-rc.8` → `0.1.2-alpha.4` 中插件消费的所有
  会话事件字段（turn/end reason kinds、user/message source、goal/change
  operation、approval/asked、approval/policy、tool/call、session.header）
  无变化；`ctx.sessionTitle.get(session).title` 与 `ctx.webServer.port`
  亦保留——lib/index.js 无需改码，探针作为兼容契约锚点锁定。

## [0.7.3] - 2026-08-28

### 修复：重启后主会话被误判为子代理，通知全部失效

- **根因**：DSH 持久化会话记录时写入 `delegationDepth ?? 0`，重启恢复后主会话的
  header 也带 `delegationDepth: 0`；旧过滤逻辑 `delegationDepth !== undefined`
  把「带该字段」当作子代理，导致每次 `dsh web` 重启后所有主会话的通知被静默过滤。
- **修复**：子代理判定改为 `(delegationDepth ?? 0) > 0`（主会话为 0，子代理 ≥ 1），
  重启后通知恢复正常。
- 冒烟测试新增回归用例：`delegationDepth: 0` 的恢复主会话必须弹通知，深度 ≥ 1 仍过滤。

## [0.7.2] - 2026-08-28

### 修复：WSL 下通知失败被静默吞掉 + 通知通道自检

- **静默失败检测**：PowerShell 5.1 在 `-File` 无法加载脚本时仍以退出码 0 退出（例如路径
  未转换成功时），旧版只检查退出码，失败完全无痕。现在捕获 stdout/stderr，以
  notify.ps1 输出的 `toast shown` 作为成功标记，失败时记录详细输出并告警。
- **powershell.exe 解析不再只依赖 PATH**：WSL 下若 DSH 由 systemd / cron / ssh 等
  最小 PATH 环境启动，`spawn("powershell.exe")` 会 ENOENT 失败。现在优先使用
  `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`（WSL 标准位置），
  原生 Windows 回退到 PATH 查找，行为不变。
- **启动自检**：插件启动时校验 notify.ps1 与 powershell.exe 是否可达，通道不可用时
  立即告警，不再等任务结束才发现通知发不出去。
- `wslpath` 转换结果缓存（NOTIFY_SCRIPT 恒定，不再每次 toast 同步转换）。

## [0.7.1] - 2026-08-27

### 修复：支持 DSH 部署在 WSL 中时发送通知

- 之前通知通道唯一依赖 `powershell.exe -File <notify.ps1>`，而 DSH 跑在 WSL 里时该脚本路径为
  Linux 形式（如 `/home/.../notify.ps1`），Windows 侧 PowerShell 无法识别，导致通知静默失败。
- **修复**：新增 `winPath()`，在 WSL 下用 `wslpath -w` 将脚本路径转为 Windows 可读的
  `\\wsl.localhost\...` UNC 路径后传给 `-File`。
- **原生 Windows 不受影响**：`wslpath` 在原生 Windows 上不存在，`winPath()` 会原样返回
  原始路径，行为与旧版完全一致。

## [0.7.0] - 2026-08-20

### 新增「点击通知跳转」功能

- 任务完成 / 审批 / 提问的 toast 变为**可点击**：点击后打开 DSH Web GUI。优先聚焦已打开的
  DSH 浏览器标签或 Chrome Application 窗口；无已开窗口则在默认浏览器新开标签。
  目标 URL 携带 `?session=<id>`（rc.8 前端暂不消费，为未来深链预留）。
- **实现**：
  - `lib/notify.ps1` 使用 `activationType="protocol"` + `launch`（协议 `dshnotify://` 或原始
    URL），使 toast 点击可触发跳转；
  - `lib/launcher.ps1` 处理聚焦 / 跳转：CDP 尽力 → Win32 聚焦 → `Start-Process` 兜底；
  - `lib/index.js` 新增配置 `openOnClick` / `preferExisting` / `webUrl`，并自动发现 web
    基地址（`ctx.webServer.port`，默认 `http://127.0.0.1:3080`）。
- **配置表补三行**：`openOnClick`(bool, true)、`preferExisting`(bool, true)、
  `webUrl`(string, '' 自动发现)。

### 已知限制

- DSH 0.1.0-rc.8 前端暂无会话深链：点击后打开 GUI 首页 / 会话列表并聚焦已有窗口；真正的
  「一键直达某会话」需前端侧支持。

## [0.6.0] - 2026-08-20

### 变更（dsh.bundle 安装 + 对齐 dsh 0.1.0-rc.8）

- **改为 `dsh.bundle` 安装**：新增 `cordis.patch.yml`（包内自带 `insert:` 条目）并在
  package.json 声明 `dsh.bundle.patch`。安装方式从「手动打 insert + 复制到
  node_modules」改为 `dsh plugin --profile <name> add dsh-notify-windows`，
  pnpm 安装后 `dsh` 自动把包加入 `dsh.profile.bundles` 层栈并挂载入口。
- **删除 manual-insert 部署**：移除 `scripts/install-profile.ps1`（旧的复制 lib 到
  version-suffixed node_modules 目录并正则改写 profile `cordis.patch.yml` 的做法）。
- **rc.8 兼容**：
  - 子代理过滤改用 rc.8 的 `session.header.delegationDepth`（旧字段 `depth` 已移除）；
  - 导出风格改为 rc.8 推荐的 `export const name` + `export const apply`（旧 default
    export 会让 loader 丢弃 `name` 命名导出，fiber 名显示为 `dshNotify`）。
- **配置文件覆盖方式**：不再需要手动 `- insert:`；在 profile 的 `cordis.patch.yml`
  中按 id（`dsh-notify`）覆盖 `config` 即可，与 `dsh-yolo-mode` 等 bundle 插件一致。

### 其它

- 冒烟测试 `scripts/smoke-test.mjs` 路径自发现（`DSH_HARNESS_DIR` 可覆盖），
  适配新的 `apply` 导出与 `delegationDepth` 字段。
- README 更新：安装 / 更新 / 卸载命令与配置覆盖示例。

## [0.5.0] - 2026-08-13

### 新增

- /goal 自动推进回合默认静默提醒，仅目标完成 / 阻塞的最终回合弹通知（可配置）。
- 任务完成通知自动附带 Agent 最后回复的摘要（可裁剪，`excerptMaxChars`）。

## [0.4.0] - 2026-08-13

### 新增

- 增加审批（`approval/asked`）与提问（`ask_user_question` / `run_code` 内联调用）
  提醒。
- Windows 桌面 Toast 通知，通过 PowerShell 5.1 WinRT API 发送，零运行时依赖。
