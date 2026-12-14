# 图像 AI 源（v4.2）

> 图像生成多了「**用哪个 AI 源**」这一维度：本机 H3-Image，或任意外接 HTTP API。
> 本文说明**为什么这么设计**、**怎么配**、**各源能力差异在哪**，以及**实现边界**。

---

## 一、能力矩阵

| 维度 | 本机 `h3-image` | `seedream`（火山方舟） | `nano-banana`（Gemini） | `openai-image`（兼容） |
|---|---|---|---|---|
| 协议 | ComfyUI 节点图 | `POST {baseUrl}/images/generations` | `POST {baseUrl}/models/{model}:generateContent` | `POST {baseUrl}/images/generations` |
| 鉴权 | 无（本机） | `Authorization: Bearer` | `x-goog-api-key` | `Authorization: Bearer` |
| LoRA | ✅ 6 槽（bypass 前向注入） | ❌ | ❌ | ❌ |
| 局部重绘（mask 逐像素保真） | ✅ | ❌ | ❌ | ❌ |
| 参考图上限 | 16 | 14 | 14 | 4（可关） |
| 负面提示词 | ❌（cfg=1，写进正面） | ✅ | ❌（官方要求用正面描述） | ✅ |
| seed | ✅ | ❌（无此参数） | ❌ | ❌ |
| 尺寸表达 | 像素表 + 32 倍数自定义 | 档位 `1K/2K/4K` **或** `宽x高`（互斥） | `aspectRatio` 枚举 + `imageSize` 档位 | `宽x高` 像素串 |
| 水印 | — | 官方默认 **true**，本项目默认关 | 强制 SynthID（不可关） | 网关决定 |
| 计费 | 免费（本机显卡） | 按张计费 | 按张/按 token 计费 | 网关决定 |

这些差异**全部**在 `host/services/image-sources/registry.js` 里以 `capabilities`
声明，前端据此**隐藏**不支持的控件（不是提交后静默忽略）。

---

## 二、配置

`data/config.json`：

```json
{
  "imageSourceId": "h3-image",
  "imageSources": {
    "seedream": {
      "apiKey": "ark-xxxx",
      "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
      "model": "doubao-seedream-4-0-250828",
      "timeoutSec": 180,
      "watermark": false,
      "sizeOverride": ""
    }
  }
}
```

也可以在 **设置 → 图像 AI 源** 里填（推荐）。

### 三条必须知道的规则

1. **`apiKey` 读回来永远是 `***`。**
   保存时把 `***` 原样回填 = **不修改**；填空白 = **删除**。
   这条由 `sanitizeImageSources()` 实现（`host/config.js`），
   不是前端约定 —— 直接改 `config.json` 把 `***` 写进去，运行时用不了。

2. **只允许该源 `configKeys` 里声明的键落盘。**
   `imageSources.foo.anything` 会被静默丢弃，`imageSources` 下一个拼错的源 id
   也不会落盘（否则用户会以为"配了却没用"）。
   registry 与 config 的二级白名单由 `assertSourceKeysInSync()` 启动期断言 ——
   以后加字段忘了同步，会在启动时暴露，而不是变成"某个 Key 保存不了"。

3. **`baseUrl` 必须自己填对。**
   本插件**不代理、不重试**，请求直达你填的端点。自建网关/中转站改
   `baseUrl` 即可；`comfyUrl` 的 loopback 限制**不适用于**外接源
   （它们本来就是外部服务）。

---

## 三、尺寸是怎么翻译的

用户在本机像素表里选 `1792×2368`（4.24MP），三家 API 认的东西完全不同：

```
normalizeSize() → { width:1792, height:2368, aspect:'3:4', pixelAspect:'28:37', tier:'2K' }
                                  ↑ 吸附到常见比例        ↑ 数学精确值
```

- **Seedream**：先试像素串 `"1792x2368"`；若总像素不在 `[921600, 16777216]`
  或宽高比不在 `[1/16, 16]`（例如选 4K 档 `5472×3072 = 16.8MP`），
  自动退到档位 `"4K"` 并在 warnings 里说明。档位模式下把
  `Frame aspect ratio: 3:4.` 附到提示词末尾。
- **Nano Banana**：`imageConfig.aspectRatio` 是**枚举**，`28:37` 会 400。
  `simplifyRatio(w, h, GEMINI_ASPECTS)` 取数值最接近的枚举值；
  `imageSize` 是 `1K/2K/4K`（大小写敏感，小写会被拒）。
- **OpenAI 兼容**：像素串吸附到 64 倍数（SDXL/Flux 系几乎都要求 64 对齐）。

> ⚠️ 记住 `aspect` 与 `pixelAspect` 是**两个值**：前者给人看/进提示词/给枚举，
> 后者才是几何真值。进提示词用精确比会让模型看到一个它不认识的画幅描述。

---

## 四、产物与任务

外接源是**同步 HTTP**，但仍走 `runJob`：

```
jobs.json: { backendId: 'h3-image', params: { sourceId: 'seedream', ... }, outputs: [...] }
```

- `backendId` **保持 `h3-image`** —— 它是"图像任务"的类型标记，`job-runner` 靠它
  判本地并发闸门、取消时发 `/interrupt`。真正的源记在 `params.sourceId`，
  这样历史 job 的语义不变，加源不需要迁移旧数据。
- `params.applied` 落盘**实际生效值**（`size`/`sizeKind`/`aspect`/`model`/`usage`），
  事后排查"为什么这次是 2K 不是 2048²"只能靠它。
- 产物落 `<dataDir>/outputs/<jobId>.png`，`runAndArchive` 自动归档进素材库。

---

## 五、错误码

| code | HTTP | 含义 |
|---|---|---|
| `UNKNOWN_IMAGE_SOURCE` | 400 | 源 id 不对（回 `valid` 清单） |
| `IMAGE_SOURCE_NOT_CONFIGURED` | 503 | 缺 API Key / 端点 / 模型 |
| `IMAGE_SOURCE_BAD_URL` / `BAD_MODEL` | 400 | 端点非法 / 模型 id 含空格或斜杠 |
| `IMAGE_SOURCE_HTTP` | 502 | 上游非 2xx（`detail.upstreamCode` 原样带出） |
| `IMAGE_SOURCE_BLOCKED` | 422 | 内容审核拦截（Gemini `blockReason`/`IMAGE_SAFETY`） |
| `IMAGE_SOURCE_EMPTY` / `NO_IMAGE` | 502 | 上游 200 但没图 |
| `INPAINT_LOCAL_ONLY` | 400 | 用外接源调局部重绘 |

上游错误**永远原样带出**（含 `upstreamCode` / `upstreamMessage`）——
把 401、限流、参数非法统一换成"图像生成失败"，排查时就没有线索了。

---

## 六、实现边界（**刻意不做**的事）

1. **不代理、不重试、不缓存。** 重试语义要统一，属于 job-runner 的职责；
   适配器里加重试会让"到底请求了几次"变得不可知。
2. **不猜模型能力。** 模型名可以是任意字符串（含 Endpoint ID / 中转站别名），
   能力只由 registry 的 `capabilities` 声明。
3. **不把 API Key 写进 job / 日志 / 响应。** 只有 `sourceConfig()` 在内存里持有，
   `maskConfig()` 出口一律 `***`。
4. **不支持外接源的局部重绘。** 云端 API 没有"mask 逐像素保真"语义
   （Nano Banana 3 有 hard-mask，但那是另一个模型/另一个 API 形态，未接入）。
5. **OpenAI 兼容源的参考图是"尽力而为"**：标准 `/images/generations` 不支持参考图，
   但多数中转站/Flux API 收 `image` 字段。被 400 拒时自动回退一次纯文本请求，
   并把原因写进 warnings。

---

## 六·五、中转站（聚合网关）实战要点

用真实中转站（apiyi.com）跑过来的结论，**与官方直连的差异全部在这里**：

| 现象 | 说明 | 本插件的处理 |
|---|---|---|
| 多家厂商模型挂在**同一套 OpenAI 兼容协议**下 | `seedream-5-5-261028` 与 `gemini-3-pro-image` 都打到 `/v1/images/generations` | 用 `sourceId: openai-image` + **按需 `model`** 点名，不必为每家配一个源 |
| 上游把**JPEG 塞进 `b64_json`** | gemini 通道实测返回 `image/jpeg`（`/9j/`），而 seedream 返回 PNG | 落盘前用**魔数**判定 MIME，扩展名跟着变（否则扩展名与内容不符） |
| `watermark` 不传就默认烧角标 | 官方默认 `true`，右下角出现 "AI generated"，还会污染周边像素 | 适配器**显式发** `watermark: false`（Ark 与 OpenAI 兼容两条通道都发） |
| 原生 Gemini 协议回的是 **CDN URL** | `candidates[].content.parts[].text` 里是图片链接，不是 `inlineData` | `extractImages` 两种形态都认，URL 形态自动下载落盘 |
| `aspectRatio` 可能被忽略 | 实测 4:3 请求仍出 1024² 方图 | 比例从**尺寸表 id** 取并吸附常见比例，同时把像素一起发；若仍不生效，换 Seedream 出图 |
| 响应里的 `model` 带网关前缀 | 请求 `seedream-5-5-261028`，回包 `dola-seedream-5-5-261028` | `meta.upstreamModel` 记下回显名，计费对账用 |

> ⚠️ 中转站的**计费与限流**由它自己决定，本插件不代理、不重试；
> 上游错误（含 `error.code`）原样带出，不做统一包装。

---

## 七、加一个新源的步骤

1. `registry.js` 加一项（含 `capabilities` / `configKeys` / 默认 model）。
2. `adapters/<name>.js` 实现 `run(job)` → `{ outputs, warnings, meta }`。
   `adapters/common.js` 已提供 `postJson` / `writeOutput` / `upstreamError` / `sniffMime`。
3. `run.js` 的 `ADAPTERS` 加一行 protocol → adapter。
4. `config.js` 的 `imageSourcesWritableKeys()` 同步加键（`assertSourceKeysInSync()`
   会在启动期检查，不同步会报出来）。
5. `IMAGE_SOURCE_FORMS`（`SettingsPage.tsx`）加表单，`EXTERNAL_SOURCE_IDS` 自动生效。

**不需要**动路由、工具、job 表结构 —— 它们只认 `sourceId`。