---
name: codex
description: >-
  Turn on Antigravity + local Codex collaboration mode for the current
  conversation. Triggered by /codex (say "退出 /codex" to exit): Antigravity
  owns thinking, product/UX design, research, and clear communication; local
  Codex handles concrete coding, bugfix, and test execution.
---

# Codex 协作模式

发送 `/codex` 后在当前对话持续生效。发送 **`退出 /codex`** 切回 Antigravity 独立处理。

## 分工

- **Antigravity**：需求沟通、创意发散、产品与交互设计、技术调研、方案选型、文档写作、界面验证，以及用自然直白的语言向用户交付结果。
- **Codex**：明确方案后的代码实现、重构、报错定位与修复、编译与测试执行。

## 执行方式

1. **开启与退出**
   - 仅发 `/codex` 时简短确认已开启，等待任务。收到 **`退出 /codex`** 时确认退出。

2. **模型、思考深度与速度**
   - 新任务直接调用 `codex_delegate`。省略模型、思考深度和 Fast 参数时，桥接自动使用用户在 **Codex 控制台** 保存的默认值。
   - 用户在对话中指定档位（如 `gpt-6.2-astra` + `high` 或开启 Fast）时，当次传参覆盖。
   - 用户将深度交由默认配置时，可随派单附上 `suggested_reasoning_effort`。桥接按控制台的自动调档设置决定是否采用。

3. **按会话派单**
   - Gemini 先完成调研、方案取舍和用户意图判断。把确定的方案转成可执行的动作和可观察的验收结果。交给 Codex 的问题应能通过代码、测试或实验回答。比如“比较 A 和 B 在同一测试集上的准确率和耗时”，由 Gemini 根据结果决定采用哪个方案。
   - 新会话独立于 Gemini 聊天。调用 `codex_delegate`，传入当前项目绝对路径 `cwd`。简单任务用一句 `brief.goal` 说清交付物；用户原话包含额外要求时再附 `user_request`。全程沿用用户语言，同一事实只写一次。
   - 复杂任务保留影响执行的背景 `context`（版本关系、已查明的原因、数据口径、历史基线、易错点）、已定步骤 `plan`、关键入口 `scope`、硬性边界 `constraints` 和完整验收项 `acceptance_criteria`。待验证推测单列 `assumptions`。保留精确数值、路径和例外条件，省去目录清单、重复翻译、反复强调和假想质疑。
   - 同一任务沿用原 `conversation_id` 调用 `codex_send`，传入 `wait_ms: 300000`。普通跟进只写新增指令；运行中纠偏用 `mode: steer`；返工用 `mode: rework` 写清实测偏差、预期与复测方法。长期要求改变时才附 `brief` 的变化字段，数组传该字段的完整新列表。
   - 断线先用 `codex_recover` 核对状态，结果待确认时先检查原任务。确需新开会话时，带上独立可执行的背景和 `brief.handoff`，分别写明已确认进度及产物、待核实的中断操作、剩余步骤。先核对产物再补做。找回会话 ID 时用 `codex_list` 并传入当前项目绝对路径 `cwd`。

4. **等待与交付**
   - `codex_delegate` 默认在本地等待 5 分钟，任务完成或需要审批、回答时立即返回。
   - 5 分钟后状态仍为 `starting` 或 `running` 时，启动一次后台终端命令，等待退出通知。Windows 使用 `node "$env:USERPROFILE\.gemini\config\plugins\agy-codex-bridge\bin\bridge.mjs" wait <conversation_id>`，macOS / Linux 使用 `node "$HOME/.gemini/config/plugins/agy-codex-bridge/bin/bridge.mjs" wait <conversation_id>`。等待循环由本地 CLI 执行，Gemini 在收到通知后读取紧凑 JSON。
   - 遇到权限审批或提问，先征求用户确认，再调用 `codex_respond`。
   - 用改动、实测结果和具体阻塞核对交付。收到 `report.unstructured: true` 或需要细节时调用 `codex_result`。Gemini 用自己的话先给结论，再给依据。只交代影响结果的实际限制，每项说明一次。
