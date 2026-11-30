# 多自定义 provider：服务端与界面之间的契约

本文件是「允许无限多个 custom provider」这次改动的**唯一契约**。服务端
（`lib/index.js`、`lib/providers.js`、`lib/custom-providers.js`）与界面
（`lib/client-src/*`、`lib/client.js`）都按它实现，任何一侧改动都要先改这里。

## 1. 存储形态

`config.yml` 新增**一个**键 `customProviders`，值是 **JSON 数组字符串**：

```
customProviders: '[{"id":"gw1","label":"公司网关","baseUrl":"https://gw.example.com/v1","endpointStyle":"auto","headers":"X-Tenant: a","apiKeyEnv":"MY_GW_KEY","model":"m1"}]'
```

- 缺失 / 空串 / 解析失败 → 空列表，**绝不抛错**（守卫是 fail-open 的）。
- 数组顺序即界面顺序。
- 老的单槽字段（`customBaseUrl` / `customEndpointStyle` / `customHeaders` /
  `customApiKeyEnv` / `customModel` / `customApiKey`）**保留读取**，不再写入。

## 2. 条目字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | `[a-z0-9][a-z0-9-]*`，不得与内置预设 id 或 `server` 冲突 |
| `label` | 否 | 显示名，缺省 = `id` |
| `baseUrl` | 是 | `http(s)://` 地址，`validateBaseUrl` 校验 |
| `endpointStyle` | 否 | `auto` / `decisions` / `systemone`，缺省 `auto` |
| `headers` | 否 | `名称: 值; 名称2: 值2`，与旧的 `customHeaders` 同格式 |
| `apiKeyEnv` | 否 | 环境变量/凭据 ref 名；缺省 `<ID>_API_KEY`（id 大写、非字母数字转 `_`） |
| `model` | 否 | 模型 id；留空 = 不发送 model 字段 |
| `apiKey` | 否 | **只有 `keyStorage: config` 时才出现**；`credentials` 模式下密钥只进凭据文件 |

坏条目（id 非法、baseUrl 非法）**不丢弃**：保留在列表里并标记 `valid: false`
+ `error`，否则用户既看不到它、也无法在界面上修好它。

## 3. `GET /api/decision-engine/status` 新增/变化

```jsonc
{
  "providerCatalog": [
    // 内置预设不变……
    { "id": "gw1", "label": "公司网关", "labelEn": "公司网关",
      "baseUrl": "https://gw.example.com/v1", "endpointStyle": "auto",
      "models": [], "requiresModel": false,
      "customizable": true, "userDefined": true,
      "keyField": "", "modelField": "", "keyEnvField": "",
      "apiKeyEnv": "MY_GW_KEY", "hint": "…", "hintEn": "…" }
  ],
  "customProviders": [
    { "id": "gw1", "label": "公司网关", "baseUrl": "https://gw.example.com/v1",
      "endpointStyle": "auto", "headers": "X-Tenant: a", "apiKeyEnv": "MY_GW_KEY",
      "model": "m1", "keyConfigured": true, "keyHint": "…abcd",
      "valid": true, "error": "" }
  ],
  "providerValid": true, "providerError": "",
  "baseUrl": "https://gw.example.com/v1/systemone",
  "detectedEndpoint": "https://gw.example.com/v1/systemone"
}
```

- `customProviders` **永远不含明文 key**，只有 `keyConfigured` 与末四位 `keyHint`。
- 自定义条目的 `keyField` / `modelField` / `keyEnvField` 一律是**空串**：
  它们不再是 `config.yml` 的顶层字段名，界面必须走 `customProviders` 通道，
  不得按字段名往 `draft` 里写。

## 4. `PUT /api/decision-engine/config` 新增可写键

| 键 | 形态 | 说明 |
|---|---|---|
| `customProviders` | JSON 数组**字符串** | 整份列表；服务端解析后校验、规范化、落盘 |
| `customProviderKeys` | `{ "<entryId>": "<明文 key>" }` | 只写密钥，按 `keyStorage` 落到凭据文件或条目的 `apiKey` |

规则：

1. `customProviders` 里的 `apiKey` 字段在 `credentials` 模式下**被剥离**（不落盘），
   由 `customProviderKeys` 单独写；`config` 模式下保留在 JSON 里。
2. `customProviderKeys` 里空串 = 删除该条目的密钥。
3. `provider` 可以是任意内置 id **或任意自定义条目 id**；未知 id → 400，
   错误文案列出当前可选 id。
4. 选了某个自定义 id 但它的 `baseUrl` 为空/非法 → 400（与今天选 `custom`
   却没填地址同一条规则）。

## 5. `DELETE /api/decision-engine/config/key`

body `{ "provider": "<entryId>" }`：删除该条目的密钥（按 `keyStorage` 决定
删凭据文件还是条目里的 `apiKey`），条目本身保留。

## 6. 迁移

`customProviders` 为空/缺失 **且** 老字段 `customBaseUrl` 非空时，在内存里
合成一条 `id: "custom"`、`label: "custom"` 的条目（其余字段取自老字段）。
老键**原样保留在文件里**，不在加载期写盘；用户下一次在界面上保存时，
整份列表被写入 `customProviders`。

`provider: "custom"` 的旧配置因此行为逐字不变。

## 7. 界面要求

1. 「服务提供方」grid = 内置预设按钮 + 每个自定义条目一个按钮 + 末尾一个
   「＋ 自定义」按钮。
2. 选中自定义条目时，连接分组下方出现「自定义 provider」编辑区：
   名称、Base URL（必填）、端点风格、附加请求头、密钥变量名、模型
   （可下拉可手填）、API Key、删除该条目。
3. 新增条目默认 `id` 为 `custom`（已被占用则 `custom-2`、`custom-3`……），
   名称默认 `自定义`，`endpointStyle: "auto"`。
4. 删除条目 = 从列表移除；若删的是当前选中项，选中项回落到第一个内置预设。
5. 所有改动仍走现有的自动保存链路（离散控件即存，文本框防抖）。
