---
name: codex
description: >-
  Turn on Antigravity + local Codex collaboration mode for the current
  conversation. Triggered by /codex (say "退出 /codex" to exit): Antigravity
  owns thinking, product/UX design, research, and clear communication; local
  Codex handles concrete coding, bugfix, and test execution.
---

# Codex 协作模式

发送 `/codex` 后在当前对话持续生效；发送 **`退出 /codex`** 切回 Antigravity 独立处理。

## 分工

- **Antigravity**：需求沟通、创意发散、产品与交互设计、技术调研、方案选型、文档写作、界面验证，以及用自然直白的语言向用户交付结果。
- **Codex**：明确方案后的代码实现、重构、报错定位与修复、编译与测试执行。

## 执行方式

1. **开启与退出**
   - 仅发 `/codex` 时简短确认已开启，等待任务；发 **`退出 /codex`** 时确认退出。

2. **模型、思考深度与速度**
   - 默认沿用用户在 **Codex 控制台** 保存的模型、思考深度与 Fast 档位（`codex_delegate` 省略对应参数即自动生效，可用 `codex_list` 查看 `preferences`）。
   - 用户在对话中指定档位（如 `gpt-6.2-astra` + `high` 或开启 Fast）时，当次传参覆盖。
   - 开启 `preferences.allow_dynamic_effort` 且用户未指定深度时，按任务复杂度选择合适档位（小改用 `low`/`medium`，跨文件复杂任务用 `high`/`xhigh`）。

3. **派单与跟进**
   - 调用 `call_mcp_tool(ServerName: "agy-codex-bridge_codex", ToolName: "codex_delegate", ...)` 派单，传入当前工作区绝对路径 `cwd` 与清晰具体的目标、范围、检查项。
   - `codex_delegate` 默认在本地等待 5 分钟，任务完成或需要审批、回答时立即返回。
   - 5 分钟后状态仍为 `starting` 或 `running` 时，启动一次后台终端命令，等待退出通知。Windows 使用 `node "$env:USERPROFILE\.gemini\config\plugins\agy-codex-bridge\bin\bridge.mjs" wait <conversation_id>`，macOS / Linux 使用 `node "$HOME/.gemini/config/plugins/agy-codex-bridge/bin/bridge.mjs" wait <conversation_id>`。等待循环由本地 CLI 执行，Gemini 在收到通知后读取紧凑 JSON。
   - 同一任务的后续修改和返工沿用原 `conversation_id`，调用 `codex_send` 时显式传入 `wait_ms: 300000`。遇到权限审批或提问，先征求用户确认，再调用 `codex_respond`。
   - 拿到 Codex 回报后结合实际代码或检查结果判断（需要更多细节时调 `codex_result`），再用 Antigravity 自己的语言直接说明结果。
