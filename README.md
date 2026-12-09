# XioCode 🦈

本地优先的终端 AI 编程助手，直连官方模型接口，具备内核级进程监督、按轮文件回滚与崩溃续跑能力。

[English](./README.en.md)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node.js-22.13%2B-green.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-1.6.0-informational.svg)](./package.json)
[![CI](https://github.com/Xio-Shark/xiocode/actions/workflows/ci.yml/badge.svg)](https://github.com/Xio-Shark/xiocode/actions/workflows/ci.yml)

## 主要特性

- **基于 xioflow 内核的进程与文件监督**：所有受监督命令和 MCP 服务运行在 [`@xioflow/kernel`](https://github.com/Xio-Shark/xioflow)（Kernel ABI v1）上。启动前先记账，退出或取消时由驱动确认整棵进程树停下再释放租约，崩溃重启后自动核验遗留进程，并支持 `xio kernel prune` / `/kernel prune` 安全压缩 SQLite 日志与 WAL。详细接线见 [ARCHITECTURE.md](./ARCHITECTURE.md)。
- **按轮快照与文件回滚**：每轮修改前自动记录轻量快照，随时用 `/rollback turn` 撤销上一轮改动，或用 `/rollback` 回到会话基线，不影响你原本未提交的代码。开启 `/confine on` 后可按平台启用 `sandbox-exec`（macOS）或 `landlock` / `bubblewrap` / `srt`（Linux）写入限制。
- **因果防脏改与并行编辑**：内置 `read` / `edit` / `write` / `bash` 通过内核 `SessionView` 跟踪已读文件版本，磁盘被外部改动时会附紧凑 diff 拦下误写，注释或无关符号改动自动放行；多个独立任务可通过 `parallel_edit` 在隔离分叉中并发修改并做冲突校验。
- **后台服务与跨进程仲裁**：开发服务器和 watcher 通过 `bash`（`background: true`）作为内核常驻服务启动，由 `jobs` 工具查看输出与停止，会话结束自动清理。需要多客户端共享工作区时可通过 `xio kernel arbiter` 管理本机 UDS 仲裁器。
- **失败教训沉淀与下游引用提示**：执行 `/rollback` 或 `!` 强干预后会把踩坑结论记为项目规则，避免后续轮次重复犯错；每次编辑后自动提取改动的导出符号并检查下游调用方。
- **断点续跑**：对话历史、工具调用与执行账本持续写入本地，终端关闭或意外中断后执行 `xio resume` 即可接着跑，已中断的工具调用会自动回填内核记录的真实状态。
- **直连官方模型与实时计费**：直接调用 DeepSeek、通义千问（DashScope）、硅基流动、智谱 GLM、Anthropic Claude、OpenAI、Google Gemini 官方端点，按真实 Token 用量与内置价目表（支持 `config.toml` 自定义）在终端状态栏和 Web 控制台实时算账。
- **终端 TUI + 本地 Web 控制台**：自带高响应终端界面（语法高亮、`@` 文件引用、命令面板、历史搜索）和零依赖本地 Web 控制台（`xio web`），方便回看完整工具调用链路、Diff 与时间线。
- **串行化浏览器 MCP 操作**：同一浏览器驱动（如 Playwright）的 MCP 工具共享串行队列，`navigate → click → type` 可以在一轮内按序跑完。配置说明见 [docs/browser-mcp.md](./docs/browser-mcp.md)。

## 安装

需要 **Node.js 22.13 或更新版本**（内核账本使用内置 `node:sqlite`），支持 macOS、Linux 与 Windows（WSL）。

```bash
# 一键安装脚本
curl -fsSL https://raw.githubusercontent.com/Xio-Shark/xiocode/main/install.sh | bash

# 或使用 npm 全局安装
npm install -g @xioshark/xiocode
```

安装指定版本：

```bash
export XIO_INSTALL_VERSION=1.6.0
curl -fsSL https://raw.githubusercontent.com/Xio-Shark/xiocode/main/install.sh | bash
```

安装完成后即可运行 `xio` 或 `xiocode`。如需把命令执行临时切回内置 supervisor，设置环境变量 `XIOCODE_PROCESS_KERNEL=0`。

## 快速上手

在任意项目目录下启动：

```bash
xio
```

首次运行输入 `/connect` 选择模型提供商并填入 API Key（凭证本地保存在 `~/.xiocode/`），然后直接描述你的任务：

```text
> 给用户认证模块加上 JWT 刷新逻辑，并补齐单元测试
```

常用操作：

- **运行中插话**：生成期间直接回车发送补充指示，或输入 `!指示` 立即打断改向；
- **引用文件**：输入 `@` 模糊搜索项目文件加入上下文；
- **查看快捷键**：空输入行按 `?` 打开键位说明。

### 常用工作流

```bash
xio resume        # 恢复上次中断的会话
xio web           # 打开本地 Web 控制台（默认 http://127.0.0.1:3080，端口被占时自动顺延）
xio doctor        # 检查 Node、xioflow 内核驱动、写入隔离、配置和模型连通性
xio kernel prune  # 清理过期产物、孤儿分叉并安全压缩 SQLite 日志
```

### 语言与配色

终端界面与 Web 控制台共用同一套语言和主题配置（写入 `~/.xiocode/config.toml`）：

```toml
[ui]
language = "zh"   # "zh"（默认）或 "en"
theme = "light"   # groknight | light | claude | minimal | nord，也可在会话内用 /theme 切换
```

未配置主题时，启动会自动检测终端背景色选择浅色或深色。`XIO_THEME` 可覆盖主题，`NO_COLOR` 关闭色彩输出，`XIO_SPLASH=1` 显示启动像素图。

## 命令参考

### CLI 命令

| 命令 | 说明 |
| :--- | :--- |
| `xio` | 启动交互式终端界面 |
| `xio "任务描述"` | 单次执行任务后退出（等同于 `xio -p "任务描述"`） |
| `xio resume` | 恢复最近一次会话（`--list` 列表选择，`--prune --yes` 清理空会话，`--delete <id>` 删除） |
| `xio web` | 启动本地 Web 控制台（`--port 0` 随机端口，`--strict-port` 端口冲突时报错） |
| `xio doctor` | 一键诊断 Node、`@xioflow/kernel` 驱动与隔离、配置、主题与模型连通性（`--offline` 跳过联网） |
| `xio models` | 查看已配置模型、单价与接口状态（`--refresh` 刷新模型列表） |
| `xio kernel` | 查看执行域（`status [--all]`）、管理仲裁器（`arbiter [--ensure\|--shutdown]`）、清理并压缩日志（`prune [--max-age-hours <n>] [--keep-ops <n>] [--no-compact] [--vacuum]`）或裁决未决操作（`adjudicate <opId>`） |

### 会话内指令

| 指令 | 说明 |
| :--- | :--- |
| `/connect` | 配置或切换模型提供商 API Key |
| `/model` | 动态切换当前会话模型 |
| `/rollback [turn]` | 撤销上一轮（`turn`）或整次会话的文件改动 |
| `/rewind` | 按轮次同时或分别回退文件与对话（快捷键 `Esc Esc`） |
| `/kernel [prune\|adjudicate]` | 查看当前内核域状态、压缩日志或裁决未决操作 |
| `/confine on\|off` | 开启或关闭工作区系统级写入限制 |
| `/permission auto\|full\|strict` | 切换工具权限模式（`Shift+Tab` 循环切换） |
| `/immunity [clear]` | 查看或清空沉淀的项目约束规则 |
| `/compact` | 压缩会话上下文 |
| `/theme` | 查看或切换界面配色 |
| `/help` | 查看快捷键与命令手册 |

## 隐私与安全

- API 请求直接发往你配置的官方模型端点，不经过任何中转服务。
- 不采集源码、提示词或遥测数据，会话与配置仅保存在本地 `~/.xiocode/`。
- 破坏性 Shell 命令与高危文件覆写默认暂停等待确认，支持仅本次允许、本会话允许或带理由拒绝。

## 开源协议

基于 [MIT License](./LICENSE) 开源。
