# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [한국어](README.ko.md) | [Changelog](CHANGELOG.md)

![playwright-mcp-dualhead](./assets/cover.jpg)

**让 AI 浏览网页，把有风险的步骤交给人。**

这是一个基于 [`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp) 构建的 MCP 服务器。AI 平时在无头浏览器中工作。当某个步骤需要人来处理时（登录、CAPTCHA、两步验证、不可撤销的操作），只把这一步交接到本地窗口或你的手机上。人处理完后，登录状态会交还给 AI。

> 快速链接: [设计理念](#设计理念) · [演示](#演示) · [AI 与人的分工](#ai-与人的分工) · [安装与配置](#安装与配置) · [MCP 工具](#mcp-工具) · [有风险的选项](#有风险的选项) · [能保护什么，不能保护什么](#能保护什么不能保护什么) · [支持的语言](#支持的语言) · [CLI 参考](#cli-参考)

---

## 设计理念

1. **大部分时间由 AI 操作，关键时刻由人接手**
   浏览器始终以无头模式运行。需要人来操作时，会在你的 Mac 上打开一个窗口，或者签发一个供手机使用的一次性 URL。也可以两者同时提供，哪个先被操作就用哪个。
2. **绝不让 AI 看到密码**
   密码保留在 Bitwarden / 1Password 中，只在输入前一刻才取出。明文既不会写入磁盘，也不会出现在工具响应中。保存时，要先由人确认内容，然后才写入。
3. **拿不准时就停下来，询问人或 AI**
   如果无法识别输入框，就什么都不输入，转而询问调用方 AI 该怎么做。如果密码被拒绝，该项目不会再次提交。有风险的操作交给人来做。
4. **有风险的功能默认关闭**
   那些虽然方便但会降低安全性的功能，只有在你通过启动选项显式启用后才会运行。

---

## 演示

### 1. 交接到手机（CDP Screencast + 推送通知）

![playwright-mcp-dualhead remote mobile demo](./assets/demo-remote.gif)

*当流程停在两步验证页面时，会通过 ntfy 发送一次性 URL。在手机上完成操作后点按“完成并关闭”，登录状态就会返回到无头浏览器一侧。*

### 2. 交接到本地窗口与自动登录

![playwright-mcp-dualhead demo](./assets/demo.gif)

*`browser_auto_login` 填入已保存的信息，并为两步验证打开一个本地窗口。批准后点击“完成并关闭”，即可同步回无头浏览器一侧。*

---

## AI 与人的分工

| 场景 | AI | 人 | 服务器强制执行的规则 |
| --- | --- | --- | --- |
| 日常浏览与操作 | 全部完成 | — | — |
| 已保存的登录 | 调用 `browser_auto_login` | — | 密码按需取出，并在响应中打码 |
| 无法识别输入框 | 回答哪个输入框对应哪个值名称 | — | 不向 AI 传递任何值 |
| CAPTCHA、两步验证、通行密钥 | 发起交接请求并等待 | 在本地窗口或手机上操作 | 远程交接期间拒绝 AI 的浏览器操作 |
| 出现登录错误 | 用 `report_login_failure` 上报 | 修正该项目 | 修正并同步之前，不提交该项目 |
| 保存手动登录 | — | 检查后保存 | 未经确认的内容不会保存 |
| 运行任意代码 | 交给人处理 | 如有需要，自己执行 | 该工具默认隐藏，即使被调用也会拒绝 |

---

## 工作原理

```text
MCP 客户端 (stdio / Streamable HTTP)
  └─▶ playwright-mcp-dualhead（常驻的无头 Chromium）
        ├─ 标准 @playwright/mcp 工具
        ├─ browser_auto_login ─┬─ 已保存的输入框记录 → 按名称匹配 → 询问 AI
        │                      ├─ 提交前限制次数，提交后检查是否被拒绝
        │                      └─ CAPTCHA / 无信息 / 已停用 ────┐
        ├─ handoff_to_human ◀──────────────────────────────────┘
        │     ├─ local : 在 Mac 上打开可见的浏览器（锁屏时不使用）
        │     ├─ remote: 通过一次性 URL 将无头浏览器画面推送到手机
        │     └─ auto  : 两者同时提供，采用先被操作的一方
        │     结束时: 同步 Cookie 和 localStorage，清空密码框
        ├─ report_login_failure（只能停用项目，无法解除）
        └─ sync_credentials（从 Bitwarden / 1Password 构建不含密码的索引）
```

---

## 功能

### 交接给人（`handoff_to_human`）
- **本地窗口**：打开一个带有无头浏览器一侧 Cookie 和 `localStorage` 的可见浏览器（`960×620`）。如果 Mac 处于锁屏状态，则不会打开。
- **手机**：通过由 24 个随机字节生成的一次性 URL（有效期 60–900 秒，同一时间仅限一台设备），显示 AI 正在使用的那个页面。画面会适配手机屏幕宽度，结束后恢复原状。
- **先操作者优先（`auto`）**：两种方式同时提供，保留先被使用的那一个。
- **通知**：`--notify-webhook` 将 URL 发送到 ntfy / Discord / Slack / 通用 Webhook。ntfy 的链接可以直接从锁屏通知打开。
- **公网访问**：Tailscale Serve（`--remote-url`）或 Cloudflare Quick Tunnel（`--remote-tunnel cloudflare`）。
- **拒绝**：手机页面上有“拒绝”按钮。你可以选择理由（我没有账号 / 现在无法确认 / 不登录，直接继续 / 我不清楚这个请求 / 网站拒绝了我的登录）并附上留言。URL 随即失效，不保存任何内容，AI 会在下一次调用工具时得知结果。
- *限制*：在手机交接过程中，无法使用本地设备上的通行密钥和摄像头。如有需要，请指定 `target: "local"`。

### 密码管理器集成
- **自动登录（`browser_auto_login`）**：根据 URL 的主机名选择项目，并在输入前一刻取出密码。支持单步和两步登录。有多个账号时，用 `id`（`MCP_KEY`、项目名称、邮箱等）或 `--pick` 来选择。
- **三个及以上输入框的表单**：从手动登录保存时，填写过哪些输入框（只记名称，不记值）会记录在 `mcp_form` 中。公司 ID 之类的额外值保存在隐藏的自定义字段里。从下次起会自动填写。
- **确认输入框**：“再次输入密码”之类的输入框会根据名称识别，并填入相同的值。
- **保存与覆盖**：手动登录时输入的值仅暂存在内存中。登录完成后会出现“保存前确认”按钮（覆盖现有项目时为“覆盖前确认”）。你在确认界面检查内容后再保存。已有项目会被覆盖，但备注、TOTP 以及你自己创建的自定义字段会保留。
- **账号注册（`browser_register_account`）**：将输入框列表和页面的限制条件（字符类型、长度、规则说明文字）传给 AI，由 AI 返回要输入的值。密码由服务器生成，并在输入之前以“（未确认）”标记保存到 Bitwarden。AI 永远看不到密码。表单由 AI 提交，确认注册成功后，调用 `confirm` 去掉“（未确认）”。输入后页面显示的错误文字会返回给 AI，以便它修正输入。
- **两步验证码（`--allow-totp`）**：密码通过后，如果出现身份验证器验证码输入框，会从密码管理器取出验证码并输入一次。不支持短信和邮件验证码。
- **使用记录**：将自动登录、两步验证、交接、保存和注册等事件记录到与索引同一文件夹下的 `playwright-usage-log.jsonl` 中。不记录任何值。可用 `usage-log` 查看。
- **重新同步（`sync_credentials`）**：刚添加完项目，就可以由 AI 直接更新索引。
- **解锁**：如果 Bitwarden 处于锁定状态，会通过 macOS 输入对话框解锁。钥匙串中只保存临时会话密钥。

### 安全防护
- **防止账号被锁定**：如果提交后密码框仍然存在，就视为被拒绝。在修正并同步之前，该项目不会再次提交。每个项目在任意 15 分钟内最多提交 3 次。
- **询问 AI**：当无法识别某个输入框时，只把带编号的输入框列表和值名称交给 AI，由它回答该怎么做。
- **错误上报**：如果登录后页面上显示错误，AI 会用 `report_login_failure` 停用该项目。
- **交接期间的保护**：远程交接期间，AI 的浏览器操作（包括读取）都会被拒绝。结束后，先清空页面上的密码框，再把控制权交还给 AI。
- **交接前重新加载（`--handoff-reload`，默认开启）**：如果 AI 在页面中运行过代码，远程交接前会重新打开同一 URL，以清除可能被植入的脚本，并关闭这些代码打开的标签页。
- **机密保护（`--protect-secrets`，默认开启）**：当任一标签页中存有密码时拒绝 `browser_evaluate`，当密码处于可见状态时拒绝截图，还会拒绝对密码框执行 `browser_type` / `browser_fill_form` / `browser_press_key` / `browser_drop`，以及不经过打码处理的文件输出（`filename`）。无法检查的目标（快照 ref 以外的任何写法）同样会被拒绝。AI 运行过代码的页面，会在自动登录或注册之前重新打开，并关闭这些代码打开的标签页。

### 共享浏览器的 Streamable HTTP 模式（`--http-port`）
- 以带 Bearer 认证的 HTTP MCP 服务器启动（`--api-key-file` 支持热重载）。
- 所有会话共享一个浏览器。即使是每次调用后就断开连接的客户端，标签页和 Cookie 也会保留。
- 启动时，`User-Agent` 会与最新的稳定版 Chrome 保持一致（用 `--no-auto-ua` 关闭）。

---

## 有风险的选项

以下选项默认全部禁用（最后一行的两个选项用于关闭默认开启的保护）。请在理解其作用之后再启用。

| 选项 | 启用的功能 | 风险 |
| --- | --- | --- |
| `--handoff-prefill local` | 切换到手动登录时，在本地窗口中预先填入已保存的值（不提交） | 如果有人在本地屏幕上点击网站的“显示密码”，就能看到 |
| `--handoff-prefill all` | 手机交接时也预先填入 | **任何知道 URL 的人，只要通过 CAPTCHA 就能登录** |
| `--allow-unsafe-code` | 开放 `browser_run_code_unsafe`（在本机运行任意代码） | AI 获得等同于 shell 的权限，还能绕过其他安全防护 |
| `--allow-totp` | 自动登录时输入两步验证码 | **能使用密码管理器的人也就能通过两步验证。第二重因素的价值大部分丧失** |
| `--remote-tunnel cloudflare` | 将一次性 URL 暴露到互联网 | URL 一旦泄露，任何人都能打开。推荐使用 Tailscale Serve |
| `--protect-secrets off` / `--handoff-reload off` | 关闭默认开启的保护 | AI 又能通过页面读取密码 |

即使启用了预先填入，被拒绝过的项目和达到重试上限的项目也只会填入 ID。如果无法识别输入框，则什么都不填。

---

## 支持的语言

| 语言 | 代码 | README |
| --- | --- | --- |
| English（英语） | `en` | [README.md](README.md) |
| 日本語（日语） | `ja` | [README.ja.md](README.ja.md) |
| 简体中文 | `zh-CN` | [README.zh-CN.md](README.zh-CN.md) |
| 한국어（韩语） | `ko` | [README.ko.md](README.ko.md) |

- **翻译范围**：交接界面、对话框、桌面通知和 Webhook 通知，以及写入已保存的密码管理器项目中的备注。MCP 工具说明、工具返回结果和 CLI 输出为英文。
- **启动时**：依次按 `--lang`、`PLAYWRIGHT_DUALHEAD_LANG`、区域设置（`LC_ALL` / `LANG`）决定，都没有时使用英语。不支持 `zh_TW` 等繁体中文区域设置，会使用英语；`--lang zh` 会选择 `zh-CN`。
- **在远程交接页面上**：可从 URL 旁边的列表中选择语言。所选语言会应用到该页面，以及服务器持续运行期间之后的交接。本地窗口和 macOS 对话框仍使用启动时的语言。
- **登录表单**：可根据英语、日语、中文（简体，以及常见的繁体词语）和韩语文字识别输入框和按钮。
  - 只标注“验证码”或“인증번호”的输入框通常用于短信或图片验证码，因此仅当页面提到身份验证器应用时，`--allow-totp` 才会填写。
- 中文和韩语的翻译及关键词**尚未经过母语者校对**。欢迎指正。

---

## 环境要求

- **Node.js** `>= 20`
- 使用自动登录时（可选）：[Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/) 或 [1Password CLI (`op`)](https://developer.1password.com/docs/cli/)

---

## 安装与配置

### 1. 最简配置（stdio）

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "playwright-mcp-dualhead", "--storage-state", "/path/to/storage.json"]
    }
  }
}
```

### 2. 构建密码管理器索引

创建一个专用的文件夹 / 保险库（默认名称：`For Playwright MCP`），其中只放允许 AI 使用的项目，然后同步出一个不含密码的索引。

```bash
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"
bw login && npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

两条命令都运行时，结果会合并到同一个索引中。之后也可以用 MCP 工具 `sync_credentials` 来更新。

### 3. 启用自动登录并启动

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json
```

### 4. 常驻运行并交接到手机

```bash
npx -y playwright-mcp-dualhead \
  --http-port 8789 --api-key-file ~/.config/playwright-mcp-dualhead/api-keys \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --handoff-mode auto --remote-url https://your-host.ts.net:8444 --remote-port 8790 --remote-ttl 900 \
  --notify-webhook https://ntfy.sh/your-secret-topic
```

### 5. 预先登录（`save-storage`）

```bash
npx playwright-mcp-dualhead save-storage https://example.com --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

### 6. 以编程方式使用

```js
import { startMcpServer } from 'playwright-mcp-dualhead';

await startMcpServer({
  storageStatePath: '/path/to/storage.json',
  credentialsPath: '/path/to/credentials.json',
  lang: 'en',
});
```

---

## MCP 工具

除标准的 `@playwright/mcp` 工具（`browser_run_code_unsafe` 除外）之外，本服务器还提供以下工具。

| 工具 | 说明 | 主要参数 |
| --- | --- | --- |
| `handoff_to_human` | 将当前页面交接给人。完成后同步并返回 | `reason?`, `url?`, `waitTimeoutSeconds?`, `target?`（`auto` / `local` / `remote`） |
| `browser_auto_login` | 用已保存的信息登录。失败时交接给人 | `id?`, `pick?`, `fields?`（仅在收到“Login fields need your help”提示之后）, `waitTimeoutSeconds?` |
| `report_login_failure` | 停用出现登录错误的项目（无法解除） | `message?` |
| `sync_credentials` | 从 Bitwarden / 1Password 重建索引 | `provider?`, `folder?`, `vault?`, `waitTimeoutSeconds?` |
| `browser_register_account` | 账号注册。服务器生成并保存密码，由 AI 提交 | 无参数（列出输入框）→ `fields`, `loginId?`, `passwordRules?`, `newPassword?` → `confirm: true` |

只有指定了 `--credentials-file` 时，才会开放 `browser_auto_login`、`report_login_failure` 和 `sync_credentials`。`browser_register_account` 还要求 Bitwarden CLI 可用才会开放。服务器通过 MCP 的 `instructions` 引导 AI 按此流程操作。

---

## 能保护什么，不能保护什么

**能保护的内容**
- 密码绝不会以明文写入磁盘（索引、日志、命令参数）。密码通过标准输入或环境变量传给 `bw`。
- 工具响应中的密码框的值，以及处理过的任何密码，都会替换为 `<secret>password</secret>`。
- 错误的密码不会被反复提交。
- 未经确认的内容不会保存到密码管理器。

**不能保护的内容**
- **本服务器并非完备的屏障。** 请只连接你信任的 AI 客户端。
- 交接到本地窗口并重新加载之后，Service Worker 依然存在。重新加载会清除正在输入的内容和 SPA 状态。
- 无法阻止 `browser_evaluate` 向输入框写入值（当密码框为空时）。
- 如果被拒绝后跳转到没有密码框的页面，则无法检测到。表单停留超过 8 秒的登录会被计为拒绝（用 `reset-login-guard` 解除）。
- 如果 AI 拥有本服务器之外的 shell 或浏览器，它就可以打开一次性 URL。

**推荐做法**
- 将 AI 可使用的项目限定在专用的文件夹 / 保险库内。
- 在 HTTP 模式下务必设置 Bearer 密钥。
- 通过 Tailscale Serve（仅限 tailnet 内部）和私密的 ntfy 主题进行手机交接。

---

## CLI 参考

### 子命令

| 命令 | 说明 |
| --- | --- |
| `serve` *（默认）* | 启动 stdio MCP 服务器；设置了 `--http-port` 时启动 Streamable HTTP 服务器 |
| `sync-1password` | 从 1Password 同步不含密码的索引（`--vault <name>` / `--all-vaults`、`--json-out <path>`、`--no-merge`） |
| `sync-bitwarden` | 从 Bitwarden 同步不含密码的索引（`--folder <name>`、`--json-out <path>`、`--no-merge`、`--no-keychain`、`--write-secrets-env --out <path>`） |
| `unlock-bitwarden` | 解锁 Bitwarden，且只将临时的 `BW_SESSION` 保存到 macOS 钥匙串 |
| `lock-bitwarden` | 锁定 Bitwarden CLI，并从钥匙串中删除 `BW_SESSION` |
| `set-1password-token` | 将 `OP_SERVICE_ACCOUNT_TOKEN` 保存到 macOS 钥匙串 |
| `clear-1password-token` | 从 macOS 钥匙串中删除 `OP_SERVICE_ACCOUNT_TOKEN` |
| `save-storage <url>` | 打开交互式浏览器（`playwright codegen`），预先保存 Cookie / `localStorage` |
| `reset-login-guard [<item name or id>]` | 解除某个项目或所有项目的自动登录停用状态（`--credentials-file <path>`；省略时使用 CLI 的默认索引） |
| `usage-log [--tail <n>]` | 显示使用记录（默认最近 50 条；`--credentials-file <path>`） |

### 服务器选项

| 选项 | 说明 |
| --- | --- |
| `--storage-state <path>` | Cookie 和 `localStorage` 的读取与保存位置（`chmod 600`） |
| `--credentials-file <path>` | 指定不含密码的索引 JSON，以启用 `browser_auto_login` / `sync_credentials` |
| `--handoff-prefill <off\|local\|all>` | 手动登录时预先填入已保存值的范围（默认：`off`）。见[有风险的选项](#有风险的选项) |
| `--allow-unsafe-code` | 开放 `browser_run_code_unsafe`（默认：禁用）。见[有风险的选项](#有风险的选项) |
| `--allow-totp` | 自动填写两步验证码（默认：禁用）。见[有风险的选项](#有风险的选项) |
| `--handoff-reload <on\|off>` | 远程交接前重新加载页面（默认：`on`） |
| `--protect-secrets <on\|off>` | 拒绝可能读出密码的 AI 操作（默认：`on`） |
| `--bitwarden-file <path>` | `--credentials-file` 的向后兼容别名 |
| `--bitwarden-folder <name>` | 默认的 Bitwarden 文件夹，用于服务器运行期间的 `sync_credentials`，也是手动登录的保存位置 |
| `--1password-vault <name>` | 服务器运行期间 `sync_credentials` 使用的默认 1Password 保险库 |
| `--secrets <path>` | 可选的 dotenv 文件（用于 `@playwright/mcp` 的脱敏和本地覆盖） |
| `--output-dir <path>` | 快照和控制台日志的输出目录 |
| `--user-agent <ua>` | 显式指定的 `User-Agent` 字符串 |
| `--no-auto-ua` | 禁止自动获取最新 Chrome 的 `User-Agent` |
| `--pick <newest\|oldest>` | 省略 `id` 且匹配到多个账号时的选择策略（默认：`newest`） |
| `--wait-timeout <sec>` | `handoff_to_human` 的空闲超时秒数（`5–45`，默认：`20`） |
| `--lang <en\|ja\|zh-CN\|ko>` | 交接界面、对话框和通知的语言（默认：根据 `LANG` 自动判断；见[支持的语言](#支持的语言)） |
| `--handoff-mode <auto\|local\|remote>` | 交接方式（设置了 `--remote-url` / `--remote-tunnel` 时默认为 `auto`） |
| `--remote-url <https://...>` | 一次性远程 URL（`/s/<token>`）的公开基础 URL，例如 Tailscale Serve |
| `--remote-tunnel <none\|cloudflare>` | 隧道功能（`cloudflare` 会自动启动一个临时的 `cloudflared tunnel --url`） |
| `--remote-port <port>` | 远程交接使用的 HTTP/WebSocket 端口（`0` 表示自动选择空闲端口） |
| `--remote-bind <host>` | 远程交接 HTTP 服务器的绑定地址（默认：`127.0.0.1`） |
| `--remote-ttl <sec>` | 一次性远程 URL 的有效期（`60–900`，默认：`300`） |
| `--notify-webhook <url>` | 签发远程 URL 时通知的 Webhook（`ntfy.sh`、Discord、Slack、通用 JSON） |
| `--http-port <port>` | 不使用 stdio，改为在 `<port>` 上启动共享浏览器的 Streamable HTTP MCP 服务器 |
| `--http-host <host>` | HTTP 模式的绑定地址（默认：`127.0.0.1`） |
| `--http-path <path>` | HTTP 模式的 MCP 端点路径（默认：`/mcp`） |
| `--health-endpoint <path>` | HTTP 模式的健康检查路径（默认：`/healthz`） |
| `--api-key-file <path>` | HTTP 模式的 Bearer 密钥文件（每行一个密钥，`mtime` 变化时热重载） |
| `--api-key <token>` | HTTP 模式的单个 Bearer 密钥 |
| `--no-notify` | 禁用操作系统桌面通知 |
| `--no-startup-unlock` | 禁用 MCP 启动时的 Bitwarden 自动解锁对话框 |

### 环境变量

| 变量 | 用途 |
| --- | --- |
| `PLAYWRIGHT_STORAGE_STATE` | `--storage-state` 的默认路径 |
| `PLAYWRIGHT_CREDENTIALS_FILE` | `--credentials-file` 的默认路径（兼容：`PLAYWRIGHT_BITWARDEN_FILE`） |
| `PLAYWRIGHT_SECRETS_FILE` | `--secrets` 的默认路径（兼容：`PLAYWRIGHT_MCP_SECRETS_FILE`） |
| `PLAYWRIGHT_OUTPUT_DIR` | `--output-dir` 的默认路径 |
| `PLAYWRIGHT_AUTOLOGIN_DEFAULT_PICK` | `--pick` 的默认值（`newest` / `oldest`） |
| `PLAYWRIGHT_HANDOFF_WAIT_SECONDS` | `--wait-timeout` 的默认空闲超时秒数 |
| `PLAYWRIGHT_DUALHEAD_LANG` | 显示语言（`en` / `ja` / `zh-CN` / `ko`） |
| `PLAYWRIGHT_HANDOFF_MODE` | `--handoff-mode` 的默认值（`auto` / `local` / `remote`） |
| `PLAYWRIGHT_REMOTE_URL` / `PLAYWRIGHT_REMOTE_TUNNEL` | 远程公开基础 URL / 隧道设置 |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | 远程 HTTP 的绑定端口、地址和有效期（`60–900`） |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | `--notify-webhook` 的默认 URL |
| `PLAYWRIGHT_HANDOFF_PREFILL` | `--handoff-prefill` 的默认值（`off` / `local` / `all`） |
| `PLAYWRIGHT_ALLOW_UNSAFE_CODE` | 设为 `1` 等同于 `--allow-unsafe-code` |
| `PLAYWRIGHT_ALLOW_TOTP` | 设为 `1` 等同于 `--allow-totp` |
| `PLAYWRIGHT_HANDOFF_RELOAD` / `PLAYWRIGHT_PROTECT_SECRETS` | `--handoff-reload` / `--protect-secrets` 的默认值（`on` / `off`） |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | 设为 `1` 会跳过启动时的 Bitwarden 解锁提示 |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden 目标文件夹（`sync-bitwarden`、`sync_credentials` 和手动保存的默认值）/ 可执行文件路径 / 会话密钥 |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password 目标保险库（`sync-1password` 和 `sync_credentials` 的默认值）/ 可执行文件路径 / Service Account 令牌 |

---

## 更新日志与许可证

- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 许可证：[MIT](LICENSE)
