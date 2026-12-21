<p align="center">
  <img src="./docs/banner.svg" alt="多模型协同" width="100%">
</p>

# 多模型协同（按会话开关 · fork）

> 在一次对话里同时问好几个模型，再把它们的回答折回同一处 —— 并行、投票、辩论、接力、路由，五种协同方式随时切换。

DeepSeek Harness（DSH）插件。本仓库 fork 自 [KXL946/dsh-multi-model-council](https://github.com/KXL946/dsh-multi-model-council) v1.5.1（MIT），在 fork 上改成**每个会话单独开关、单独配置**。

## 与上游的区别

- **入口**：不再占左侧栏，而是在会话顶部视图标签（对话 / 轨迹 / 上下文 / 编队）后面追加一个「**多模型**」标签页。
- **只有一个开关**：每个会话独立。
  - 开：每轮自动协同（等价于原来的 `auto: each-turn`）、向 system prompt 注入协同说明、`council` 工具可用。
  - 关 / 从未配置：不自动协同、不注入说明、`council` 工具对该会话隐藏且调用被拒 —— 等同插件在这个会话里不存在。
- **全部设置会话级**：模式、成员、跳过名单、路由规则、超时、输出上限、成员工具、提示词注入方式等，只作用于当前会话；关掉开关不会丢配置，重新打开还在。
- **存储**：会话配置存在 `$DSH_HOME/data/dsh-multi-model-council-fork/sessions.json`（`$DSH_HOME` 默认 `~/.dsh`），不写会话日志、不改 profile 配置。插件级配置只作为「新启用会话的初始模板」。
- 包名 `dsh-multi-model-council-fork`，版本 `1.5.1-fork.1`，与上游插件**不要同时启用**（命令 `/council` 与路由 `/council/*` 会冲突）。

## 安装

从本仓库目录安装（Windows 下必须用 `file:E:/...` 盘符形式）：

```
dsh plugin --profile web add -w "file:E:/dsh-plugins/dsh-multi-model-council"
```

装好后 DSH 会热加载，无需重启；刷新页面即可在会话顶部看到「多模型」标签。也可以在 DSH 的插件页里添加本目录。

要求：DSH 0.2 及以上；零运行时依赖，纯 JS，没有构建步骤。

## 使用

1. 打开要启用多模型的会话，切到顶部「**多模型**」标签页。
2. 打开右上角「多模型」开关。开启后该会话每轮自动召集成员并把意见折回本轮上下文，同时主模型可按需调用 `council` 工具。
3. 在页面里调整当前会话的协同模式、参与模型与高级设置；保存立即生效，不需要重启。
4. 其他会话（QQ、闲聊、普通问答等）保持默认关闭即可，不会产生任何额外请求或提示词注入。

### 五种协同方式

| 模式 | 运行机制 | 调用次数 | 适合 |
| --- | --- | --- | --- |
| **并行征询** `parallel`（默认） | 同一问题分发给所有成员，各自独立作答 | N 次（并发） | 多视角参考、交叉验证 |
| **投票聚合** `vote` | 各自作答后首行结论投票，给出过半共识 | N 次（并发，输出截短） | 有明确选项或短答案 |
| **两轮辩论** `debate` | 第一轮各自答；第二轮互相挑错并修正 | 2N 次 | 题目有坑、结论容易错 |
| **串行接力** `pipeline` | 前一个成员的输出作为后一个的输入 | N 次（串行） | 任务天然分阶段 |
| **规则路由** `router` | 按正则规则只选一个模型作答 | 1 次 | 问题类型明确、控制成本 |

### 成员可用工具

协同成员可以调用只读检索工具（联网搜索、网页正文提取、读文件、grep、glob），每个成员最多连续调用 2 轮（`memberToolRounds` 可调，上限 6）。只读白名单：不会改文件、跑命令或对外发消息。可在会话的「高级设置」里查看工具清单、关闭成员工具或切换提示词注入方式。

## 命令与工具

以下命令都作用于**当前会话**的配置：

```text
/council                       # 当前会话的多模型开关状态、模式、成员、超时
/council on | off              # 开启 / 关闭当前会话的多模型
/council models                # 列出可用 provider:model
/council add agent:glm-5.4     # 给当前会话加成员
/council remove agent:hy4std   # 删成员
/council test agent:glm-5.4    # 试跑一次，看是否可用 + 延迟
/council mode debate           # 切模式
/council skip agent:hy4std     # 加入跳过名单
/council set concurrency=8     # 改数值项
/council reset                 # 清空成员与跳过名单，恢复自动组阁
```

`council(question, mode?, members?)` 工具只在已开启多模型的会话里可用；未开启的会话里模型看不到它。

## 数据与隐私

- 会话级配置只存在本机 `$DSH_HOME/data/dsh-multi-model-council-fork/sessions.json`，不提交到任何仓库。
- 不会改写会话历史：自动协同结果作为一条来源为 `council` 的上下文消息附在当前回合上。
- 成员只看到问题原文，看不到会话历史、工具输出与文件；成员输出是别的模型的结果，不是已核实的事实。

## 许可

[MIT](./LICENSE)。原插件作者 KXL946；本 fork 的改动见 [CHANGELOG.md](./CHANGELOG.md)。
