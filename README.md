# Antigravity × Codex Bridge

**简体中文** | [English](README_EN.md)

[![M8ven Score](https://m8ven.ai/badge/mcp/zly123-123-agy-codex-bridge-vvykz9?v=14ebd3e1feab3487b8ef356dec348f11)](https://m8ven.ai/mcp/zly123-123-agy-codex-bridge-vvykz9?s=readme)

Google Antigravity 全局插件，通过 MCP 桥接本机 **OpenAI Codex App Server**，让 **Antigravity（Gemini）** 与 **Codex（GPT）** 在同一个窗口内按各自长板协同工作。

Antigravity × Codex Bridge is an independent MCP integration for Google Antigravity and OpenAI Codex, with persistent sessions, on-demand task delegation, live monitoring, approvals and model configuration.

---

## 为什么做这个插件

在真实开发里，Antigravity（Gemini）和 Codex（GPT）各自有鲜明的能力边界，直接把所有工作塞给其中一方往往体验割裂：

1. **发挥双方各自最强的部分**
   - **Antigravity（Gemini）** 擅长自然流畅的语言表达、发散创意、需求对齐、产品与交互设计、信息调研、浏览器与界面检查，以及替用户做清晰判断。
   - **Codex（GPT）** 擅长深入大型代码库的多文件实现、重构、具体报错定位，以及借助本地沙箱与终端完成编译、Lint 和测试闭环。
   - 留在 Antigravity 一个窗口里协同，可以省去在两个客户端之间反复切换窗口、搬运目录和粘贴上下文的成本，也不需要引入重型多 Agent 编排器。

2. **规避 GPT 的防御性思考与防御性写作**
   - 如果让 GPT 直接参与开放式需求讨论、方案取舍、调研分析或文案撰写，很容易出现明显的防御性思维与抽象化表达：例如先铺陈身份与风险免责声明、在缺少条件时连续堆砌“可能 / 通常 / 在一定程度上”、针对用户根本没提过的假想质疑反复自我解释、需要做选择时只列一串前提却不下判断，或者在正文里混入工作过程记录。
   - 更隐蔽的问题是**风格传染**：一旦让 Codex 去做开放式调研并输出长篇抽象报告，Antigravity 读完后容易顺着它的措辞复述，反而稀释了 Gemini 本身直白、有判断力的表达优势。
   - 因此本插件在分工和协议层做了明确隔离：
     - **思考、调研、方案定夺、文案写作与用户沟通全部由 Antigravity（Gemini）直接完成**；
     - **Codex 只在目标明确后承接工程执行**（代码实现、重构、报错修复、编译与测试验证）；
     - **压缩中间回报为纯事实数据**：要求 Codex 只返回简短客观的结果摘要、实际执行的检查命令和真实报错，由 Antigravity 结合代码改动消化后，用自己的语言直接向用户说明结论。

### 整体协作链路

```text
Antigravity（需求沟通 · 创意与方案设计 · 调研判断 · 界面验收 · 最终交付）
        ↕  /codex 按需触发
agy-codex-bridge（任务委派 · 模型与档位管理 · 持久会话 · 实时监控与审批）
        ↕  本地 JSON-RPC
Codex App Server（代码分析 · 文件修改 · 终端执行 · 上下文与沙箱控制）
```

---

## 重点完成的工作

### 1. 全局插件化与跨项目运行
- **全局安装与自动发现**：将插件源码组织在 `plugin/` 下，通过 [install.mjs](scripts/install.mjs) 安装至 `~/.gemini/config/plugins/agy-codex-bridge/`，所有本地项目共享同一份全局插件，可在 Antigravity **Customizations → Plugins** 统一管理。
- **跨盘动态工作区**：MCP 配置采用 `${PLUGIN_DATA}/state` 持久化目录和 `--allow-any-root` 策略，按当前活跃项目路径动态校验并放行任意本机工程目录（自动拒绝直接对盘符根目录执行写入），并统一做 Windows 盘符大小写归一化。
- **Windows 平滑更新与守护进程接管**：安装脚本采用保留根目录的原地增量同步，避免更新时因 MCP 进程占用 `cwd` 产生锁冲突；桥接客户端检测到版本或配置变化时，会自动优雅替换空闲中的旧守护进程，无需手动查杀进程。

### 2. 按需 `/codex` 触发与极低闲置开销
- **按对话开启与退出**：日常普通对话完全由 Antigravity 原生处理；在任意项目发送 **`/codex`** 即开启当前对话的协作模式，发送 **`退出 /codex`** 立即切回 Antigravity 独立处理。
- **收窄模型上下文占用**：不挂载常驻全局规则；系统提示仅包含 1 条 `/codex` 技能摘要和 9 个 Lazy 核心工具名（`codex_delegate`、`codex_send`、`codex_wait`、`codex_result`、`codex_respond`、`codex_cancel`、`codex_recover`、`codex_list`、`codex_open`），工具 JSON Schema 仅在调用时按需读取。
- **控制台专用工具隔离**。全局会话列表（`codex_console_list`）、实时日志（`codex_read`）、模型目录（`codex_models`）、引擎自检（`codex_diagnose`）和偏好设置（`codex_preferences`）供控制台调用。模型用 `codex_list` 按当前项目路径查找会话。
- **后台进程懒启动**：MCP 进程启动和握手阶段不拉起后台 `daemon` 和 `codex app-server`，仅在首次实际委派任务或控制台主动操作时按需启动。

### 3. 防污染的分工协议与事实回报
- **按会话组织派单**。Gemini 决定方案和验收标准，Codex 负责执行。例如，Gemini 指定同一测试集、评价指标和历史基线，Codex 回传两组实测值，Gemini 据此判断采用哪个方案。

| 场景 | 派单内容 |
| --- | --- |
| 简单任务 | `codex_delegate` 的 `brief` 只需填写 `goal`。 |
| 新会话 | 按需提供关键背景、既定步骤、文件入口、边界与验收项。用 `assumptions` 单列待验证的推测。 |
| 跟进与返工 | `codex_send` 发送本轮指令。返工用 `mode: rework` 描述实测偏差、预期及复测方法，运行中纠偏用 `steer`。可选的 `brief` 只提交变动字段，数组整体替换，控制台保留合并后的任务单。 |
| 断线交接 | 先用 `codex_recover` 核实原任务。需要新开会话时，在完整背景之外用 `brief.handoff` 交接已确认进度、待核实操作与剩余工作。 |

- **事实回报**。每轮用 `outputSchema` 请求 `summary`、`checks` 和 `open_issues`。紧凑回报附带执行记录中的改动和命令证据。收到 `unstructured: true` 时，用 `codex_result` 读取原文。
- **收紧委派边界**：在 [SKILL.md](plugin/skills/codex/SKILL.md) 和 [orchestration.mjs](plugin/src/orchestration.mjs) 中把任务类型限定为具体的工程交付（`implementation`、`bugfix`、`verification`、`review`），引导 Antigravity 亲自把控方案和表达，将 Codex 聚焦在改代码和跑检查。
- **本地等待与紧凑汇报**。`codex_delegate` 与紧凑模式的 `codex_wait` 默认等待 5 分钟，单次最长 9 分钟，任务完成或需要审批、回答时立即返回。通过 `codex_result` 可分页读取完整结果。控制台发送消息时立即返回，Antigravity 跟进时显式传入 `wait_ms: 300000`。
- **长任务后台等待**。状态仍为 `starting` 或 `running` 时，Antigravity 在后台终端运行一次 `node <插件目录>/bin/bridge.mjs wait <conversation_id>`。等待在本地运行，期间消耗 0 个 Gemini Token，命令退出时输出紧凑 JSON 并通知 Antigravity。可附加 `--state-dir PATH` 指定状态目录，或用 `--timeout-sec N` 设置等待时限。安装路径和终端命令见 [Codex 技能说明](plugin/skills/codex/SKILL.md)。

### 4. GPT 模型、思考深度与 Fast 加速配置
- **版本与登录检查**。Windows 优先查找已注册的 Codex 桌面包，与本机 CLI 比较版本。登录文件的元数据变化时，桥接在空闲时重连。自检和新一轮派单会查询 ChatGPT 账号接口；遇到 401 时，空闲桥接通过官方 Codex 刷新一次授权。持续 401 会在提交前停止，已提交的任务保留原执行记录。
- **实时模型与思考深度联动**：在控制台展开「配置模型与思考深度」时，直接拉取本机 Codex 账号的实时 `model/list`，按模型代际分组展示（如 `GPT-6.2`、`GPT-6.1` 等），并动态切换每个模型支持的思考深度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`）。
- **原生 Fast 加速**：对接 `codex app-server` 的 `thread/start` 与 `turn/start` 原生 `serviceTier: "priority"` 字段，在支持的模型上提供 2x 速度开关。
- **持久化默认与灵活覆盖**。默认档位与权限策略保存在 `${PLUGIN_DATA}/state/preferences.json`。新派单直接套用默认配置，用户指定的档位优先。开启自动调档后，桥接会评估派单附带的思考深度建议。

### 5. 面向监控与会话留存的「Codex 控制台」
- **原生 MCP App 双入口**：通过 `ui://antigravity-codex/conversation.html` 同时注册右侧面板 `+` 菜单（`aux_pane`）和左侧全局全页（`global`）入口，自动同步 Antigravity 宿主浅色 / 深色主题变量。
- **快捷开关与档位配置**：在侧栏视图提供一键「开启 `/codex`」与「退出」按钮，以及折叠式默认模型/思考深度/Fast 配置栏和按需「自检」按钮。
- **状态监控与实时干预**：顶部展示执行中、待审批和已存会话计数；存在权限审批或 Codex 提问时自动置顶高亮，支持直接在面板确认；会话详情页提供 **执行动态**（实时命令与文件改动）、**任务与汇报**（委派任务单 + Codex 结构化回报）与 **完整记录** 三个视图，运行中支持随时停止或中途补充指令（`steer`）。
- **完整持久会话与自适应轮询**：所有委派会话持久保存在 `${PLUGIN_DATA}/state/sessions.json`，支持按关键词、项目与状态筛选回查；面板有活跃任务时 1.5 秒高频刷新，空闲时自动降频到 10 秒，切出后台时暂停轮询。

---

## 安装与使用

### 独立启动 MCP（stdio）

在仓库根目录用 Node.js 22+ 直接启动，运行时仅使用 Node.js 内置模块。

```sh
node .
```

`npm start` 和 `node plugin/bin/bridge.mjs` 使用相同入口。服务从标准输入逐行读取 JSON-RPC 消息，标准输出只写协议响应。启动后等待客户端握手，关闭标准输入即可结束连接。仓库级 `.npmrc` 将 npm 日志级别设为 `silent`，让启动信息留在协议流之外。

接入其他 MCP 客户端时，将示例中的仓库和项目路径替换为本机绝对路径。

```json
{
  "mcpServers": {
    "agy-codex-bridge": {
      "command": "node",
      "args": ["/path/to/agy-codex-bridge", "--allow-root", "/path/to/project"]
    }
  }
}
```

默认只允许启动时的工作目录。可重复传入 `--allow-root` 指定项目，使用 `--state-dir` 为不同配置隔离状态。握手和工具发现只需要 Node.js。运行 `node --test tests/stdio.test.mjs` 可验证初始化、14 个工具的发现、连接检查和退出。实际派单使用本机已登录的 Codex CLI。

### Antigravity 插件环境要求
- Windows / Node.js 22+
- Google Antigravity 桌面端（2.34+）
- 已登录本机账号的 OpenAI Codex CLI（可通过 `codex login status` 确认）

### 安装 / 更新 / 卸载

```powershell
# 克隆仓库
git clone https://github.com/ZLY123-123/agy-codex-bridge.git
cd agy-codex-bridge

# 安装或更新到 ~/.gemini/config/plugins/agy-codex-bridge/
node scripts/install.mjs

# 卸载
node scripts/install.mjs --uninstall
```

也可以直接在 Antigravity 对话中发送：

```text
帮我克隆 https://github.com/ZLY123-123/agy-codex-bridge 并运行 node scripts/install.mjs 安装为全局插件
```

安装完成后 Antigravity 会自动加载全局插件 **Codex Bridge**（`agy-codex-bridge`），可在 **Customizations → Plugins** 中随时启停。

### 日常使用步骤

1. **开启协作**：在任意项目聊天中输入 `/codex`（或在右侧面板 `+` 打开 **Codex 控制台** 点击「开启 `/codex`」）。
2. **选好默认档位**：在控制台点开「配置模型与思考深度」，选定常用的 GPT 模型、思考深度和 Fast 开关并保存。
3. **正常沟通并交付**：与 Antigravity 讨论需求、方案与细节；需要动手改代码、排查报错或跑测试时，Antigravity 会自动附带当前项目目录向 Codex 派单，并在控制台实时呈现命令进度、文件改动与权限审批。
4. **退出协作**：发送 `退出 /codex` 即可切回纯 Antigravity 对话。

---

## 测试

在仓库根目录运行 `node --test tests/*.test.mjs`。测试使用临时目录和模拟 Codex 服务，覆盖全部 14 个工具的 JSON-RPC 调用，以及每个工具的 `readOnlyHint`、`destructiveHint`、`idempotentHint` 和 `openWorldHint`。Windows 下还会验证桌面端版本发现与超时回退。

## 仓库结构

```text
agy-codex-bridge/
├── LICENSE
├── README.md
├── scripts/
│   └── install.mjs              # 全局增量安装 / 更新 / 卸载脚本
└── plugin/
    ├── plugin.json              # 插件清单
    ├── mcp_config.json          # 全局 MCP 配置（${PLUGIN_DATA}/state + --allow-any-root）
    ├── assets/logo.svg          # 插件图标
    ├── skills/codex/
    │   └── SKILL.md             # /codex 触发规则与分工指引
    ├── bin/bridge.mjs           # CLI 与 stdio MCP 入口
    ├── src/
    │   ├── mcp.mjs              # MCP 协议层与 MCP App 资源下发
    │   ├── tools.mjs            # 9 个模型核心工具 + 5 个控制台专用工具
    │   ├── manager.mjs          # 会话持久管理、模型目录与偏好配置
    │   ├── orchestration.mjs    # 工程任务单结构与事实回报格式
    │   ├── results.mjs          # 分层汇报摘要与命令/文件证据提取
    │   ├── tasks.mjs            # 任务修订状态
    │   ├── codex.mjs            # Codex App Server JSON-RPC 客户端
    │   ├── daemon.mjs           # 本地回环守护服务
    │   ├── runtime.mjs          # 守护进程懒启动与自动平滑替换
    │   ├── config.mjs           # 路径归一化与跨项目目录校验
    │   └── version.mjs
    └── ui/
        └── conversation.html    # Codex 控制台（单文件 MCP App）
```

---

## 致谢与参考

- **[AdmiralNagumo/antigravity-codex-mcp](https://github.com/AdmiralNagumo/antigravity-codex-mcp/tree/3c548dfcd46da38e34d68dc1c7ad877e9b404a4d)**（作者：AdmiralNagumo，MIT License）：本项目的底层桥接基础代码源于该仓库，涵盖 Codex App Server JSON-RPC 通信客户端、本地回环守护进程、MCP stdio 协议接入及基础会话管理与事件流机制。
- **[agy-codex/antigravity-codex](https://github.com/agy-codex/antigravity-codex)**（作者：agy-codex，MIT License）：参考了该项目的按需 `/codex` 触发与 `退出 /codex` 交互方式、控制台按同代选择 GPT 模型与思考深度/加速档位的设计，以及分层结构化结果回报思路。

## 开源协议

本项目采用 [MIT License](LICENSE) 开源。
