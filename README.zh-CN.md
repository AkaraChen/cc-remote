# cc-remote

[English](README.md) | 简体中文

**在本机使用 Claude Code，而本机既不用安装，也不用登录。**

cc-remote 让 Claude Code 跑在一台你能 ssh 上去的服务器上，而它调用的每个工具都在你自己的机器上执行。
模型、登录状态和订阅都留在服务器；代码、shell、工具链和编辑器都留在你身边。

它是一个 [ACP](https://agentclientprotocol.com) agent，可以直接接入终端里的 [acpc](https://github.com/AkaraChen/acpc)、Zed、paseo 以及任何 ACP 客户端。
在编辑器看来，它就是 Claude Code。

```
  本机                                           服务器
 ┌───────────────────────────────┐   ssh    ┌─────────────────────────┐
 │ Zed / paseo / 任意 ACP 客户端 │          │ claude（已登录）        │
 │        ⇅                      │ ───────► │  模型、提示词、         │
 │ cc-remote                     │ ◄─────── │  网页搜索、子代理、     │
 │  Read · Write · Edit · Bash   │          │  skills、服务器端 MCP   │
 │  Glob · Grep · 你的 MCP       │          │                         │
 └───────────────────────────────┘          └─────────────────────────┘
```

## 为什么用它

- **Claude 登录在别的机器上。** 开发机、公司服务器、某个能用 Claude 的地区的主机。
  在那里登录一次，你所有的电脑都能用。
- **代码留在本地。** 和 ssh 上去直接跑 `claude` 不同，被编辑的文件、被执行的命令都在你本机，
  用的是你本机的依赖、git 配置和构建工具。
- **本地的 MCP 服务器照样能用。** 编辑器传来的、以及本地 Claude Code 配置里的 MCP 服务器都在本机运行，
  需要 OAuth 登录的也支持。
- **服务器上什么都不用装。** 没有守护进程，不开端口，不装 agent。
  只要 `ssh <your-server> claude --version` 能跑通，cc-remote 就能用。
- **本机只需一个二进制，支持 macOS、Linux 和 Windows。** 本机不需要安装 `claude`，也不需要登录 Claude。
- **就是原汁原味的 Claude Code。** cc-remote 就是 Claude Code 的 ACP 适配器
  [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)，只改了一处：
  它启动的 `claude` 跑在服务器上。会话、权限确认、模式、模型、fork 和 diff 都和 claude-agent-acp 一样工作。

## 什么在哪里运行

| 在本机运行 | 在服务器运行 |
|---|---|
| Read、Write、Edit、NotebookEdit、Bash（Windows 上为 PowerShell）、Glob、Grep | 模型、系统提示词、会话 |
| ACP 客户端带来的 MCP 服务器，以及本地 Claude Code 配置里的 MCP 服务器 | 网页搜索、子代理、skills |
| 你的 `CLAUDE.md` 文件、git 状态、环境信息 | 服务器自己的设置和 MCP 服务器 |

## 前置条件

本文中的 `<your-server>` 指你的服务器，请替换成任何 `ssh` 接受的写法，比如主机名、`user@host`，
或 `~/.ssh/config` 里的 `Host` 别名。

开始之前，先准备好这两样：

- **能 ssh 到服务器。** `ssh <your-server>` 能免密登录（用密钥，端口、用户名和跳板机写进 `~/.ssh/config`）。
- **服务器上的 `claude` 已登录。** Claude Code 2.1.248 或更新版本，登录 shell 为 POSIX shell。
  在服务器上运行一次 `claude` 并登录，或者装好 cc-remote 后用 `cc-remote --cli auth login`。

预编译的二进制没有任何依赖，支持 macOS、Linux 和 Windows（仅从源码构建时需要 [Bun](https://bun.sh)）；
Windows 上还需要 Windows 10 及以上自带的 OpenSSH 客户端。

## 安装

**macOS / Linux**（安装到 `~/.local/bin/cc-remote`，可通过 `CC_REMOTE_INSTALL_DIR` 覆盖）：

```sh
curl -fsSL https://raw.githubusercontent.com/AkaraChen/cc-remote/main/installer.sh | sh
```

**Windows (PowerShell)**（安装到 `%LOCALAPPDATA%\cc-remote\bin\cc-remote.exe` 并自动加入用户 `PATH`，可通过 `CC_REMOTE_INSTALL_DIR` 覆盖）：

```powershell
irm https://raw.githubusercontent.com/AkaraChen/cc-remote/main/installer.ps1 | iex
```

重新运行同一条命令即可更新到最新版本。

### 从源码构建

如果需要从源码构建（需要 [Bun](https://bun.sh)）：

```sh
git clone https://github.com/AkaraChen/cc-remote && cd cc-remote
bun install
bun run compile    # 为当前机器构建二进制，输出到 dist/cc-remote
bun link           # 把 cc-remote 加到 PATH，位于 ~/.bun/bin
```

`bun run compile` 会根据当前机器选择对应的 `build:<os>-<arch>` 脚本。要一次构建所有平台
（`linux-x64`、`linux-arm64`、`darwin-arm64`、`darwin-x64`、`windows-x64`、`windows-arm64`），
运行 `bun run build`，产物在 `dist/`。

指定要用的主机，然后检查连接：

```sh
mkdir -p ~/.config/cc-remote && echo <your-server> > ~/.config/cc-remote/host
cc-remote doctor
```

cc-remote 按以下顺序查找主机：`--host`，然后 `$CC_REMOTE_HOST`，然后 `~/.config/cc-remote/host`。
主机可以是任何 `ssh` 接受的写法，端口、密钥和跳板机写进 `~/.ssh/config`。

如果需要换一个 ssh 命令，设置 `CC_REMOTE_SSH`，用法类似 rsync 的 `RSYNC_RSH`：

```sh
export CC_REMOTE_SSH="ssh -p 2222 -i ~/.ssh/id_ed25519"
```

如果服务器还没登录，运行 `cc-remote --cli auth login`。

## 使用

装好 cc-remote 后，任何支持 ACP 的客户端都能用。添加一个命令为 `cc-remote --host <your-server>` 的 agent
（如果上面已经写了 host 文件，直接用 `cc-remote` 也行）。

**acpc**，在终端里使用。[acpc](https://github.com/AkaraChen/acpc) 为任何 ACP agent 提供 Codex 的终端界面。
安装它，把 cc-remote 添加为 agent，然后开始会话：

```sh
curl -fsSL https://raw.githubusercontent.com/AkaraChen/acpc/main/install.sh | sh
acpc add --slug cc-remote --name "Claude (remote)" cc-remote --host <your-server>
acpc -a cc-remote
```

给 `acpc add` 加上 `--default`，直接运行 `acpc` 时就会用它。在 acpc 里，`/model` 和 Shift+Tab
可以切换 Claude 的模型和模式，`/resume` 重新打开会话，`/agent` 可以把对话在 cc-remote 和其他 agent 之间转移。

**Zed**，在 `settings.json` 中：

```json
"agent_servers": {
  "Claude (remote)": { "command": "cc-remote", "args": ["--host", "<your-server>"] }
}
```

**paseo**，在 `~/.paseo/config.json` 的 `agents.providers` 下：

```json
"claude-remote": {
  "extends": "acp",
  "label": "Claude (remote)",
  "command": ["cc-remote", "--host", "<your-server>"]
}
```

paseo 还有一个插件，在 [`paseo-plugin/`](paseo-plugin)。可以装插件代替手改配置：它会添加一个
"Claude (remote)" provider，以及设置主机、ssh 命令和可执行文件路径的界面
（Settings → Plugins → cc-remote）。界面上的 "Check" 按钮会运行 `cc-remote doctor`。

```sh
paseo plugin install github:AkaraChen/cc-remote:paseo-plugin
```

### 命令

```
cc-remote [--host <host>]                        在 stdio 上提供 ACP（客户端运行的就是这个）
cc-remote [--host <host>] doctor                 检查 ssh、远端 claude 版本和 daemon 状态
cc-remote [--host <host>] --cli <args...>        在服务器上运行 `claude <args...>`
cc-remote daemon <install|uninstall|status|kill|stop>   管理可选的服务端 daemon
cc-remote --version | --help
```

## 行为

**权限。** 权限请求会发到你的客户端，和其他 ACP agent 一样。Read、Glob 和 Grep 从不询问。
"Accept edits" 会批准会话目录内的 Write、Edit 和 NotebookEdit。Bash 命令需要确认时，提供的授权
针对的是命令前缀（比如 `npm test:*`），而不是整个 Bash。Windows 上的 PowerShell 命令同理。
含有 `;`、`&`、`|`、重定向、`$(…)`、反引号或换行的命令永远不会被自动批准。前缀授权在 cc-remote 退出前一直有效。

**会话。** 每个会话都会镜像到本机的 `~/.claude/projects/`，也就是本地 Claude Code 存放会话的位置。
客户端可以从那里列出、回放、加载和 fork 会话。如果恢复一个服务器没见过的会话（比如 fork 出来的），
cc-remote 会先把它复制到服务器。在服务器上，每个本地目录都有一个独立的空工作目录，位于
`~/.cc-remote/ws/<你的主机名>/<本地路径>/`。

**MCP 服务器。** 除了客户端传来的服务器，cc-remote 还会启动本地 Claude Code 会加载的那些：
`~/.claude.json` 里的用户级服务器、为当前目录添加的服务器，以及项目 `.mcp.json` 中你已批准的服务器
（在 `~/.claude/settings.json`、`.claude/settings.local.json` 中批准，或在本地 `claude` 中批准过）。
它们在本机运行，和客户端的服务器以同样方式接到 claude。名字冲突时，客户端的服务器优先于本地配置的，
两者都优先于服务器上同名的服务器。需要 OAuth 的 http 或 sse 服务器在你登录前会提供一个 `authenticate` 工具。
调用它会在本机浏览器打开登录页，在 `localhost` 接收回调，之后服务器真正的工具就会出现。
令牌保存在 `~/.config/cc-remote/mcp-auth/`，与 Claude Code 自己的分开。

**ssh。** 默认所有会话共享一个连接（`ControlMaster`，保持 10 分钟），即使通过
`CC_REMOTE_SSH` 自定义了 `ssh` 命令也会自动保留复用（除非你显式传入了 `-M`、`-S`、
`ControlMaster` 或 `ControlPath`）。每个连接都会设置 `ServerAliveInterval=15` 和
`ServerAliveCountMax=3`，连接断了大约一分钟内就会报错，而不是一直卡住。如果
`CC_REMOTE_SSH` 里更早出现了同名的 `-o`，则以那个为准。Windows 的 OpenSSH 不能共享连接，
所以在 Windows 上每个会话各开一个连接。

**可选服务端 daemon（SSH 断线双向续传）。** 默认情况下服务器不需要安装任何东西。如果希望会话在
SSH 短暂断线后保活并双向无损续传，可以在服务器上安装 `cc-remote` 并运行
`cc-remote daemon install`（会安装 `~/.local/bin/cc-remoted` 及 systemd user service 或后台进程；
升级后再次运行 `daemon install` 会自动重启旧进程）。检测到服务端已安装后，传输层走标准
NDJSON（协议 v2）：断线时保持 `claude` 运行，将 stdout 按行写入 `bun:sqlite` spool
（`~/.cc-remote/daemon.db`）并在重连时精确回放，同时保留 `stderr` 尾缓冲与真实退出码，并自动补发未确认的 `stdin` 行。
- 本地设置 `CC_REMOTE_DAEMON=off` 可强制关闭 daemon，完全退回直连 SSH。
- 本地设置 `CC_REMOTE_STEAL=1` 可接管仍在其他连接上占用的会话。
- daemon 只是传输加速器，`.jsonl` transcript 永远是唯一真相：如果 daemon 自身重启或退出，
  其中的 `claude` 会跟着退出，直接用 `/resume` 从 transcript 恢复即可。

**Windows。** shell 工具是 PowerShell 而不是 Bash，和 Windows 上的 Claude Code 一致。PATH 里有
PowerShell 7（`pwsh`）时用它，否则用 Windows PowerShell 5.1。Grep 需要 PATH 里有
[ripgrep](https://github.com/BurntSushi/ripgrep)（`rg`）。在服务器上，像 `C:\Users\me\app` 这样的本地目录
对应的工作目录是 `~/.cc-remote/ws/<你的主机名>/C/Users/me/app/`。

### 限制

- 项目的 `.claude/` 目录（commands、skills、agents、settings）不会发送到服务器。
  服务器上用户级的设置、skills 和 MCP 服务器仍然生效。
- 文件检查点和回退记录在服务器上，因此看不到你本地的修改。
- 从客户端桥接的 MCP 服务器只暴露工具，不暴露 resources 和 prompts。
- LSP、Monitor 和 worktree 相关工具已关闭。

## 工作原理

Claude Agent SDK 通过 stdin 和 stdout 与 `claude` 通信。claude-agent-acp 在你本机运行 SDK，
cc-remote 通过 `ssh -T` 启动 `claude`，于是同一条数据流就跨过了网络。

服务器上内置的文件和 shell 工具被关闭，cc-remote 换上名字和参数都相同的本地版本，
`claude` 通过 SDK 的工具通道调用它们，就像调用任何进程内 MCP 工具一样。客户端的 MCP 服务器也走同一通道。
数据流上的一个代理会把工具名改回内置名，这样客户端能照常渲染 diff 和终端；它还会把服务器上的路径映射回本地路径。

claude-agent-acp 只打了一处补丁（`patches/`）：一个改写每个会话 `query()` 选项的钩子。
完整设计见 [`PLAN.md`](PLAN.md)。

## 开发

```sh
bun install
bun test
bun src/main.ts --host <your-server>     # 在 stdio 上提供 ACP
bun run compile                   # dist/cc-remote，当前机器
bun run build                     # dist/cc-remote-{linux-x64,linux-arm64,darwin-arm64,darwin-x64,windows-x64,windows-arm64}
```

`test/e2e/` 里有一个最小的 ACP 客户端和一个假的 ssh，它会在本机用独立的 `HOME` 运行"远端"那一侧。
用法见 `test/e2e/client.ts` 的文件头。
