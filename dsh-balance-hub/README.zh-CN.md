# dsh-balance-hub

DeepSeek Harness 的多平台余额面板。侧边栏底部一颗胶囊，显示你每个账号还剩多少钱；点开是完整面板。
任何返回 JSON 的接口都能在界面里加进来 —— 只要地址、鉴权方式、取值路径三样，不用等作者适配。

```text
● ¥140.91  DeepSeek        ● ¥33.44  火山引擎
```

| 面板 | 显示设置 |
| --- | --- |
| ![余额面板](docs/panel.png) | ![显示设置](docs/settings.png) |

## 功能

- **两个内置预设**：DeepSeek（`/user/balance`）与火山引擎（`QueryBalanceAcct`，AK/SK 签名在宿主里算）。
- **其余平台全靠配置**：地址 + 方法 + 可选请求头/请求体 + 鉴权（`none` / `bearer` / 自定义头 / query 参数）+ JSON 路径。
- **路径按真实接口的写法来**：`a.b[0].c`、`data["带点.的键"]`、`a\.b` 都支持。
- **额度类接口也能出余额**：填「扣除字段」，显示 `总额 − 已用`（比如 OpenRouter 的 `total_credits` / `total_usage`）。
- **单位换算**：上游按「分」计价填 100，网关按 quota 计价填 500000。
- **先测再存**：「测试取数」会用草稿配置 + 你刚输入的凭证真打一次接口，并显示原始响应，不必先保存。
- **凭证不进浏览器**：面板只存 ref 名，值由宿主从凭证库解析；界面只知道「已配置 / 未配置」。
- **按平台刷新**：20 秒 – 24 小时，默认 5 分钟，读数带缓存。
- **显示设置**（设置 → 余额面板）：单行胶囊或多行列表、首选平台、最多几行、排序、隐藏未配置/失败的行。

## 安装

```bash
# 从 npm（发布之后）
dsh plugin --profile web add dsh-balance-hub

# 或直接从 GitHub 装 —— 无构建步骤，所以这条路是通的
dsh plugin --profile web add github:YG/dsh-balance-hub
```

装完重启一次 DSH Desktop。`dsh plugin` 只是把参数转发给 profile 里的 pnpm；harness 发现新依赖声明了
`dsh.bundle` 会自动写进 `dsh.profile.bundles`（不必再手工改）。刷新页面后侧边栏底部出现胶囊。

本地开发：

```bash
dsh plugin --profile web add link:D:/dsh-workspace/dsh-balance-hub
```

> 这个插件故意保持零构建：两个纯 `.js` 文件，没有打包器，没有 `prepare` 脚本。pnpm 会拦
> git 包的 `prepare`，需要编译的插件就没法用 `github:user/repo` 装 —— 这条约束别破坏。

## 使用

1. 点胶囊 → 面板列出所有平台、金额、币种、数据年龄。
2. **＋ 添加平台** → 选预设，或直接填自定义平台：
   - **名称 / 币种**：显示用。
   - **接口 URL / 方法**：`GET`，或 `POST` 并填请求体。
   - **鉴权**：`none` / `bearer`（`Authorization: Bearer <凭证>`）/ `header`（自定义头名）/ `query`（拼在 URL 上）。
   - **凭证名**：凭证库里的变量名，例如 `DEEPSEEK_API_KEY`，只能是大写字母、数字、下划线。
   - **余额路径**：指向数字的 JSON 路径；旁边可再填币种路径。
   - **扣除字段**：可选，显示 `余额路径 − 扣除字段`。
   - **换算**：读数除以它，用于分/厘/quota。
   - **刷新间隔**：20–86400 秒。
3. 表单下方按 ref 逐个出现凭证输入框，粘进去保存即写入本机凭证库；**留空表示不改动已存的值**。保存后立刻重新取数。
4. **测试取数**：保存前就能验证地址、鉴权和路径。

各平台现成配方（DeepSeek、火山引擎、Moonshot、OpenRouter、硅基流动、自建 one-api/new-api/LiteLLM）：
**[docs/platforms.md](docs/platforms.md)**。

火山引擎要两条凭证：控制台「访问控制 → 密钥管理」里的 **AccessKey ID + Secret AccessKey**；
方舟的 API Key 调不了账单接口。AK 所属账号需要 `BillingReadOnlyAccess`。签名在宿主里完成
（HMAC-SHA256，service `billing`，region `cn-north-1`，`Action=QueryBalanceAcct&Version=2022-01-01`）。

## 显示设置

设置 → 余额面板（也可以点面板右上角 ⚙ 直达）：

| 模式 | 胶囊长什么样 |
| --- | --- |
| 只显示首选平台 | 一行：圆点 + 金额 + 平台名 |
| 直接列出多个平台 | 每个平台一行；超出「最多显示几行」的折叠成 `+n` |

同一页还能调：首选平台（或「自动」= 第一个有余额的平台）、最多 1–8 行、显示平台名、
隐藏未配置或取数失败的平台、显示顺序。偏好存在浏览器 `localStorage`（键 `dsh-balance-hub:prefs`），
改完立即生效，不用重启宿主。

## 数据在哪

| 数据 | 位置 |
| --- | --- |
| 平台定义 | `$DSH_HOME/balance-hub/platforms.json`（临时文件 + rename 原子写） |
| API 凭证 | `$DSH_HOME/.credentials.yaml`，由 harness 凭证服务按 ref 解析 |
| 显示偏好 | 只在浏览器 `localStorage`，宿主不保存也不下发 |

## 安全

- `/api/balance-hub/*` 全部走同源栅栏：Host 必须是回环地址或监听地址、`Sec-Fetch-Site` 不能是
  `cross-site`、带 `Origin` 时必须与 Host 同 authority。随便一个网页读不到你的余额。
- `/secret` 只接受「已被某个已保存平台引用」的 ref，不是通用凭证写入器。
- 上游地址有栅栏：云元数据地址（`169.254.169.254`、`metadata.google.internal`、`100.100.100.200` 等）直接拒绝；
  明文 `http://` 只允许本机与内网，公网必须 https，key 不会裸奔。
- 响应体在**流式读取时**就截断到 256 KiB，请求体上限 64 KiB，上游超时 12 秒，测试取数限 30 次/分钟。

威胁模型与上报方式见 [SECURITY.md](SECURITY.md)。

## 排错

| 症状 | 原因 / 处理 |
| --- | --- |
| 胶囊不出现 | 刷新页面。仍在的话确认 `dsh.profile.bundles` 里有 `dsh-balance-hub`，然后重启。 |
| 设置里没有「余额面板」 | 刷新页面 —— 新的客户端 bundle 不会热更进已打开的标签页。 |
| 胶囊只显示一个平台 | 设置 → 余额面板 → 「直接列出多个平台」→ 保存。偏好按浏览器存。 |
| 显示「未配置」 | 该 ref 在 `.credentials.yaml` 里没有值，或名字拼错。 |
| `未配置火山引擎 AK/SK，缺少：VOLC_ACCESS_KEY` | 两条 ref 都要填，AccessKey ID 与 Secret AccessKey 是两个独立凭证。 |
| 火山返回 401 / 403 | 密钥无效，或这个 AK 没有 `BillingReadOnlyAccess`。 |
| 一直显示 `…` | 宿主还没取到数，约 1.5 秒后会自动重试一次；点 ↻ 手动触发。 |
| `在响应里找不到 <路径>` | 路径不对 —— 点「测试取数」看原始响应再改。 |

## 开发

零构建、零依赖。宿主是 `lib/index.js`，浏览器是 `lib/client.js`（一个
`window.__ModuleLoader__.load({...})` 信封）。改 `lib/client.js` 刷新页面，改 `lib/index.js` 重启 DSH Desktop。

```bash
npm test      # node --test test/*.test.js  宿主 helper 的 15 条用例
npm run check # 两个文件各做一次 node --check
```

开发循环与 PR 要求见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可

[MIT](LICENSE) © 2026 YG

[English](README.md)
