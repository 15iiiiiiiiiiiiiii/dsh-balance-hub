# 平台配方

面板不内置任何平台逻辑：一个平台就是「地址 + 鉴权方式 + JSON 字段路径」。下面这些配方都是照着各家官方接口写的，抄进去就能用；字段名对不上时用面板里的「测试取数」看原始响应再改路径。

## 字段速查

| 表单字段 | 作用 |
| --- | --- |
| 请求地址 | 完整的 `https://` URL；自建网关可以用 `http://127.0.0.1:3000/...` 或内网 `http://192.168.x.x/...` |
| 方法 | 余额接口基本都是 `GET` |
| 鉴权方式 | `bearer` = `Authorization: Bearer <key>`；`header` / `query` 用于自定义头或查询参数；`none` = 不需要鉴权 |
| 凭证名 | 本机凭证库里的变量名，例如 `DEEPSEEK_API_KEY`；面板只显示「已配置 / 未配置」，不回显 |
| 余额字段路径 | `a.b[0].c`、`data["带点的键"]` 都支持 |
| 币种字段（可选） | 让上游自己给币种，例如 `balance_infos[0].currency`；留空用「币种」里填的 |
| 扣除字段（可选） | 显示 `余额字段 − 扣除字段`，用于只给总额和已用额度的接口 |
| 换算（可选） | 上游以「分」或其它最小单位计价时填 100、1000、500000 等，实际显示 `值 ÷ 换算` |

## DeepSeek

| 项 | 值 |
| --- | --- |
| 类型 | 通用 HTTP |
| 地址 | `https://api.deepseek.com/user/balance` |
| 鉴权 | `bearer`，凭证名 `DEEPSEEK_API_KEY` |
| 余额路径 | `balance_infos[0].total_balance` |
| 币种路径 | `balance_infos[0].currency` |

响应里还有 `granted_balance`（赠送）和 `topped_up_balance`（充值），想分开看就再建一行平台，路径换掉即可。预设里已经内置这一条。

## 火山引擎

| 项 | 值 |
| --- | --- |
| 类型 | 火山引擎（AK/SK 签名） |
| 凭证名 | `VOLC_ACCESS_KEY` / `VOLC_SECRET_KEY`，两条都要填 |
| 余额路径 | `Result.AvailableBalance` |

签名（`QueryBalanceAcct`、`HMAC-SHA256`、`cn-north-1`）在宿主里做，不需要你手算。只填 AK 不填 SK 时面板会明确报缺哪一条。

## Moonshot / Kimi

| 项 | 值 |
| --- | --- |
| 地址 | `https://api.moonshot.cn/v1/users/me/balance` |
| 鉴权 | `bearer`，凭证名 `MOONSHOT_API_KEY` |
| 余额路径 | `data.available_balance` |
| 币种 | `CNY` |

同一份响应里 `data.voucher_balance`（代金券）和 `data.cash_balance`（现金）可以各建一行。

## OpenRouter

这是典型的「只给总额和已用」的接口，用扣除字段：

| 项 | 值 |
| --- | --- |
| 地址 | `https://openrouter.ai/api/v1/credits` |
| 鉴权 | `bearer`，凭证名 `OPENROUTER_API_KEY` |
| 余额路径 | `data.total_credits` |
| 扣除字段 | `data.total_usage` |
| 币种 | `USD` |

## 硅基流动 SiliconFlow

| 项 | 值 |
| --- | --- |
| 地址 | `https://api.siliconflow.cn/v1/user/info` |
| 鉴权 | `bearer`，凭证名 `SILICONFLOW_API_KEY` |
| 余额路径 | `data.totalBalance` |
| 币种 | `CNY` |

字段名以「测试取数」返回的原始响应为准：这份响应里通常还有 `data.balance`、`data.chargeBalance`，看清楚再填。

## 自建网关（one-api / new-api / LiteLLM）

| 项 | 值 |
| --- | --- |
| 地址 | `http://127.0.0.1:3000/api/user/self`（本机或内网才允许明文 http） |
| 鉴权 | 按网关要求选 `header`（多数是 `Authorization`）或 `query` |
| 余额路径 | 以探针返回为准，one-api 系一般是 `data.quota` |
| 换算 | one-api 系常以 500000 quota = $1 计价，填 `500000`，币种 `USD` |

## 找不到数字时

1. 点「测试取数」，看底部原始响应。
2. 按 JSON 结构把路径写成 `a.b[0].c`；键里带点就写 `["a.b"]`。
3. 数字是字符串（`"12.34"`）也能识别，带千分位（`"1,234.5"`）也可以。
4. 显示的是总额而不是余额 → 补「扣除字段」。
5. 数字差 100 / 1000 倍 → 补「换算」。
