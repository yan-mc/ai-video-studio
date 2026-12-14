/**
 * 图像「AI 源」注册表 —— 单一真源。
 *
 * ============================================================================
 * 这个模块解决什么
 * ============================================================================
 *
 * 本插件原先的图像链路**只有**一条：本机 ComfyUI 上的 H3-Image
 * （`backendId: 'h3-image'`）。想用云端模型（Seedream / Nano Banana / 任意
 * OpenAI 兼容图像 API）必须改代码。
 *
 * 现在图像生成多了一个维度「用哪个 AI 源」：
 *
 *   h3-image      本机 33B 扩散 Transformer，免费、可挂 LoRA、可局部重绘
 *   seedream      火山方舟 doubao-seedream-4.x/5.x，中文提示词友好、组图
 *   nano-banana   Google Gemini 原生图像模型，文字渲染与编辑强
 *   openai-image  任意 OpenAI 兼容图像 API（自建网关 / 中转站 / 本地 vLLM）
 *
 * ============================================================================
 * 设计约束（每条都来自真实踩坑）
 * ============================================================================
 *
 * 1) **能力差异必须显式声明**，不能靠调用方猜。
 *    `capabilities` 里每一项都对应一条真实差异：
 *      · `lora`        —— 只有本机有 LoRA 概念，云端 API 不认
 *      · `inpaint`     —— 只有本机支持"按 mask 逐像素保真"的局部重绘
 *      · `negative`    —— Gemini 原生没有负面提示词通道
 *      · `seed`        —— Ark 的 Seedream 没有 seed 参数（传了会被忽略）
 *      · `refsMax`     —— 各家参考图上限不同（14 / 14 / 4 / 16）
 *      · `sizeModes`   —— 尺寸表达方式完全不同（像素 / 档位 / 宽高比+档位）
 *    前端据此**隐藏**不支持的控件，而不是让它提交后被静默忽略。
 *
 * 2) **默认值必须在注册表里**，不能在适配器里各写一份。
 *    用户只配一个 API Key 就应当能出图，模型名与端点必须有合理默认。
 *
 * 3) 每个源的 `configKeys` 是配置白名单 —— `host/config.js` 的
 *    `sanitizeConfigPatch` 直接读它，避免"配置里写了个拼错的键，永远不生效"。
 *
 * @module services/image-sources/registry
 */

/** 本机源 id（其余都算外接源） */
export const LOCAL_IMAGE_SOURCE = 'h3-image';

/** 外接源 id 集合 —— 判断"要不要跳过 ComfyUI" 的唯一依据 */
export const EXTERNAL_SOURCE_IDS = Object.freeze(['seedream', 'nano-banana', 'openai-image']);

/**
 * 每个外接源允许落盘的配置键（写盘白名单）。
 *
 * ⚠️ 刻意**不含**任意 `extraBody`：那等于给了一个"改请求体任意字段"的入口，
 *    会让 `sanitizeConfigPatch` 的白名单形同虚设（SSRF/参数注入都从这里进）。
 *    需要额外字段的场景（例如某网关要 `quality`）请在这个列表里显式加一项。
 */
const COMMON_KEYS = Object.freeze([
  'apiKey', 'baseUrl', 'model', 'timeoutSec', 'sizeOverride', 'watermark', 'note',
]);

/** 所有源（含本机）的声明 */
export const IMAGE_SOURCES = Object.freeze([
  {
    id: LOCAL_IMAGE_SOURCE,
    label: '本机 H3-Image',
    kind: 'local',
    protocol: 'comfy',
    needsKey: false,
    docs: '本地 MiniMax H3-Image（33.1B DiT，6 步 PDD 蒸馏，guidance 1.0，无 CFG/负面提示词）',
    defaultModel: '',
    /** 本机模型槽位由 checkImageModels 探测，这里只给人类可读的提示 */
    modelHint: '模型文件由 ComfyUI 侧决定（w4a8 / int8 / bf16），见「模型状态」',
    models: Object.freeze([]),
    configKeys: Object.freeze([]),
    capabilities: Object.freeze({
      lora: true,
      inpaint: true,
      negative: false,
      seed: true,
      refsMax: 16,
      /** 本机尺寸是像素表（IMAGE_SIZES），支持 32 倍数自定义 */
      sizeModes: Object.freeze(['pixel-table', 'custom-pixel']),
      /** 一次任务拆成 N 个独立采样（DiT 拒绝 batch>1） */
      countMode: 'split-jobs',
    }),
  },
  {
    id: 'seedream',
    label: 'Seedream（火山方舟 / Ark）',
    kind: 'http',
    protocol: 'ark-images',
    needsKey: true,
    docs: 'POST {baseUrl}/images/generations，鉴权 Authorization: Bearer <API Key>',
    /**
     * 端点与模型默认值来自火山方舟官方文档（图片生成 API）。
     *
     * ⚠️ 模型 ID 带日期后缀，官方会陆续下架旧 ID —— 这里给的是**文档当前**
     *    可用的版本，用户可以在设置里换成自己开通的任意 Model ID 或 Endpoint ID。
     */
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seedream-4-0-250828',
    modelHint: '填控制台里开通的 Model ID（doubao-seedream-…）或 Endpoint ID（ep-…）',
    models: Object.freeze([
      { id: 'doubao-seedream-4-0-250828', label: 'Seedream 4.0（组图 / 14 张参考图）' },
      { id: 'doubao-seedream-4-5-251128', label: 'Seedream 4.5（编辑一致性与多图融合更强）' },
      { id: 'doubao-seedream-5-0-260128', label: 'Seedream 5.0' },
    ]),
    configKeys: COMMON_KEYS,
    capabilities: Object.freeze({
      lora: false,
      inpaint: false,
      negative: true,
      /** Seedream 没有 seed 参数（传了也不会被识别，官方文档无该字段） */
      seed: false,
      refsMax: 14,
      sizeModes: Object.freeze(['tier', 'custom-pixel']),
      countMode: 'split-jobs',
      /** 官方限制：总像素 921600 ~ 16777216，宽高比 1/16 ~ 16 */
      pixels: Object.freeze({ min: 921600, max: 16777216, ratioMin: 1 / 16, ratioMax: 16 }),
      /** 返回 URL 只有 24 小时有效期 → 默认强制 b64_json */
      responseFormat: 'b64_json',
    }),
  },
  {
    id: 'nano-banana',
    label: 'Nano Banana（Google Gemini）',
    kind: 'http',
    protocol: 'gemini-generate-content',
    needsKey: true,
    docs: 'POST {baseUrl}/models/{model}:generateContent，鉴权 x-goog-api-key',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash-image',
    modelHint: '填 Gemini 图像模型 id（gemini-2.5-flash-image / gemini-3-pro-image …）',
    models: Object.freeze([
      { id: 'gemini-2.5-flash-image', label: 'Nano Banana（2.5 Flash Image，快而便宜）' },
      { id: 'gemini-3.1-flash-lite-image', label: 'Nano Banana 2 Lite（3.1 Flash Lite）' },
      { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2（3.1 Flash Image）' },
      { id: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1' },
      { id: 'gemini-3-pro-image', label: 'Nano Banana Pro（3 Pro Image，质量最好）' },
      { id: 'gemini-nano-banana-3', label: 'Nano Banana 3（8K / 透明通道 / 分层）' },
    ]),
    configKeys: COMMON_KEYS,
    capabilities: Object.freeze({
      lora: false,
      inpaint: false,
      /** Gemini 原生没有负面提示词通道（官方要求"用正面描述替代 negative"） */
      negative: false,
      seed: false,
      refsMax: 14,
      sizeModes: Object.freeze(['aspect+imageSize']),
      countMode: 'split-jobs',
      /**
       * `imageConfig.imageSize` 只接受这些档位（区分大小写，`1k` 会被 400 拒）；
       * `aspectRatio` 只接受下列比例，未列出的比例同样 400。
       */
      imageSizes: Object.freeze(['1K', '2K', '4K']),
      aspectRatios: Object.freeze(['1:1', '1:4', '4:1', '1:8', '8:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']),
    }),
  },
  {
    id: 'openai-image',
    label: 'OpenAI 兼容图像 API（任意）',
    kind: 'http',
    protocol: 'openai-images',
    needsKey: true,
    docs: 'POST {baseUrl}/images/generations，鉴权 Authorization: Bearer <API Key>',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-image-1',
    modelHint: '填任意 OpenAI 兼容图像模型的 id；中转站/自建网关请把 baseUrl 一起改掉',
    models: Object.freeze([
      { id: 'gpt-image-1', label: 'OpenAI gpt-image-1' },
      { id: 'dall-e-3', label: 'OpenAI DALL·E 3' },
      { id: 'flux-1.1-pro', label: 'Flux 1.1 Pro（经中转网关）' },
    ]),
    configKeys: Object.freeze([...COMMON_KEYS, 'sendRefs']),
    capabilities: Object.freeze({
      lora: false,
      inpaint: false,
      negative: true,
      seed: false,
      refsMax: 4,
      sizeModes: Object.freeze(['custom-pixel', 'pixel-preset']),
      countMode: 'split-jobs',
    }),
  },
]);

/** id → 声明 */
export const IMAGE_SOURCE_BY_ID = Object.freeze(
  Object.fromEntries(IMAGE_SOURCES.map((s) => [s.id, s])),
);

/** 默认源（本机） */
export const DEFAULT_IMAGE_SOURCE = LOCAL_IMAGE_SOURCE;

/** 是否外接源 */
export function isExternalImageSource(id) {
  return EXTERNAL_SOURCE_IDS.includes(String(id ?? ''));
}

/** 取源声明（未知 id 返回 null，由调用方报 UNKNOWN_IMAGE_SOURCE） */
export function imageSourceOf(id) {
  return IMAGE_SOURCE_BY_ID[String(id ?? '')] ?? null;
}

/** 所有源可写的配置键（给 config.js 的 sanitize 用） */
export function writableSourceKeys() {
  const out = {};
  for (const s of IMAGE_SOURCES) {
    if (s.configKeys.length) out[s.id] = s.configKeys;
  }
  return out;
}