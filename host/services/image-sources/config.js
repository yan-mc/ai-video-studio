/**
 * 外接源的**配置与校验** —— 注册表（静态声明）+ config.json（用户填写）的连接层。
 *
 * 职责：
 *   1) 把 `cfg.imageSources[id]` 归一化成调用适配器需要的形状（含默认值）
 *   2) 入参校验（缺 Key / 非法 URL / 非法档位 → 带 code 的 Error）
 *   3) 尺寸归一化：把本机那套"像素表"翻译成各家 API 认的表达
 *
 * ============================================================================
 * 为什么尺寸要单独一层
 * ============================================================================
 *
 * 三条链路的尺寸语义**完全不同**，硬凑成一个字段必然出错：
 *
 *   本机 H3-Image   像素表（sq-2048 = 2048×2048），且宽高必须是 32 的倍数
 *   Seedream        `size` 是档位串（1K/2K/4K）**或** "宽x高"（两个互斥）；
 *                   总像素 [921600, 16777216]，宽高比 [1/16, 16]
 *   Nano Banana     `imageConfig.imageSize` 是 1K/2K/4K（大写），
 *                   `aspectRatio` 是 "16:9" 这种**枚举**，未列出的比例直接 400
 *   OpenAI 兼容      `size` 是 "1024x1024" 这种像素串，各网关取值不同
 *
 * 所以这里只做"把用户选的像素/比例翻译成目标 API 能接受的表达"，
 * **不**在这里做任何默认值猜测 —— 默认值一律来自注册表。
 *
 * @module services/image-sources/config
 */
import { imageSourceOf, isExternalImageSource, LOCAL_IMAGE_SOURCE, EXTERNAL_SOURCE_IDS } from './registry.js';

/** 一个带 code 的错误（路由层按 code 映射状态码） */
function fail(code, message, detail) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  if (detail) e.detail = detail;
  return e;
}

/** 脱敏：`sk-abcdef...` → `sk-a***`（日志/接口回显不泄露 Key） */
export function maskKey(key) {
  const s = String(key ?? '');
  if (!s) return '';
  if (s.length <= 6) return '***';
  return `${s.slice(0, 4)}***${s.slice(-2)}`;
}

/**
 * 取某个源的运行时配置（含注册表默认值）。
 *
 * @param {string} id
 * @param {object} cfg  loadConfig() 的结果
 * @param {{model?:string}} [over]
 *   **按需覆盖模型名**。同一个中转站（一条 baseUrl）往往同时挂载多家模型
 *   （实测 apiyi.com：`seedream-5-5-261028` 与 `gemini-3-pro-image` 都在
 *   `/v1/images/generations` 上），而一个源只能存一个默认模型。
 *   有了这个覆盖，一次请求就能指名用哪个，不必为每个模型各配一个源。
 * @returns {object|null} 未知源返回 null
 */
export function sourceConfig(id, cfg, over = {}) {
  const decl = imageSourceOf(id);
  if (!decl) return null;
  const raw = (cfg?.imageSources && typeof cfg.imageSources === 'object')
    ? (cfg.imageSources[id] ?? {})
    : {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const pickedModel = String(over?.model ?? '').trim();
  return {
    id: decl.id,
    label: decl.label,
    kind: decl.kind,
    protocol: decl.protocol,
    needsKey: decl.needsKey,
    docs: decl.docs,
    capabilities: decl.capabilities,
    configKeys: decl.configKeys,
    models: decl.models,
    modelHint: decl.modelHint,
    baseUrl: String(raw.baseUrl ?? decl.baseUrl ?? '').replace(/\/+$/, ''),
    apiKey: String(raw.apiKey ?? ''),
    /** 接口路径里不能带斜杠/空格（模型 id 直接拼进 URL） */
    model: pickedModel || String(raw.model ?? decl.defaultModel ?? '').trim(),
    timeoutSec: Math.max(30, Math.min(900, num(raw.timeoutSec, 180))),
    /** 用户强制指定尺寸（覆盖本机像素表翻译结果），空 = 不覆盖 */
    sizeOverride: String(raw.sizeOverride ?? '').trim(),
    /** Seedream 默认加水印（官方默认 true），这里默认关 —— 商用图不该带"AI 生成"角标 */
    watermark: raw.watermark === true,
    /** OpenAI 兼容网关是否支持传参考图（很多中转站不支持 /images/edits） */
    sendRefs: raw.sendRefs !== false,
    note: String(raw.note ?? ''),
    /** 是否已配置完整（缺 Key 时 UI 显示"未配置"而不是让用户提交后吃 401） */
    get ready() {
      if (!decl.needsKey) return true;
      return Boolean(this.apiKey && this.baseUrl && this.model);
    },
  };
}

/**
 * 校验一次外接源请求的**前置条件**（Key / 端点 / 模型 / 参考图数量）。
 *
 * @param {string} id
 * @param {object} cfg
 * @param {{refCount?:number}} [info]
 * @throws 带 code 的 Error（IMAGE_SOURCE_NOT_CONFIGURED / IMAGE_SOURCE_BAD_URL / …）
 */
export function assertSourceReady(id, cfg, info = {}) {
  const decl = imageSourceOf(id);
  if (!decl) {
    throw fail('UNKNOWN_IMAGE_SOURCE', `${JSON.stringify(String(id))} 不是已知的图像源`, {
      valid: [LOCAL_IMAGE_SOURCE, ...EXTERNAL_SOURCE_IDS],
    });
  }
  if (decl.id === LOCAL_IMAGE_SOURCE) return;
  const c = sourceConfig(id, cfg, { model: info.model });
  if (decl.needsKey && !c.apiKey) {
    throw fail('IMAGE_SOURCE_NOT_CONFIGURED',
      `图像源「${decl.label}」还没有填 API Key。请到「设置 → 图像 AI 源」里填写。`,
      { source: id, field: 'apiKey' });
  }
  if (!c.baseUrl) {
    throw fail('IMAGE_SOURCE_BAD_URL', `图像源「${decl.label}」缺少 baseUrl`);
  }
  let u;
  try { u = new URL(c.baseUrl); } catch {
    throw fail('IMAGE_SOURCE_BAD_URL', `图像源「${decl.label}」的 baseUrl 不是合法 URL：${c.baseUrl}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw fail('IMAGE_SOURCE_BAD_URL', `只支持 http/https，收到 ${u.protocol}`);
  }
  if (!c.model) {
    throw fail('IMAGE_SOURCE_BAD_MODEL', `图像源「${decl.label}」缺少模型 id`);
  }
  if (/[\s/\\]/.test(c.model)) {
    throw fail('IMAGE_SOURCE_BAD_MODEL',
      `模型 id 不能含空格或斜杠（它会被直接拼进 URL）：${JSON.stringify(c.model)}`);
  }
  const refsMax = Number(c.capabilities?.refsMax ?? 0);
  if (Number(info.refCount) > refsMax) {
    throw fail('IMAGE_TOO_MANY_REFS',
      `「${decl.label}」最多接受 ${refsMax} 张参考图，本次传了 ${info.refCount} 张。`,
      { refsMax, refCount: Number(info.refCount) });
  }
}

/* ==========================================================================
 * 尺寸归一化
 * ========================================================================== */

/** 常见画幅（人类可读的提示词/枚举子集） */
const COMMON_ASPECTS = Object.freeze([
  '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '4:5', '5:4', '21:9', '1:4', '4:1', '1:8', '8:1',
]);

/**
 * 把本机的像素尺寸翻译成**目标源可接受的表达**。
 *
 * @param {string} id 源 id
 * @param {object} want
 * @param {{width?:number,height?:number}} want  已解析的像素（0/缺省 = 自动）
 * @param {string} [want.sizeId]  本机像素表 id（仅用于兜底推导比例）
 * @param {object} cfg
 * @returns {{width:number, height:number, aspect:string, pixelAspect:string, tier:string, label:string}}
 *   `aspect`     吸附到常见比例的版本（给人看 / 进提示词 / 给 Gemini 枚举）
 *   `pixelAspect` 数学精确比例（排障用，例如 1792×2368 → 28:37）
 */
export function normalizeSize(id, want, cfg, over = {}) {
  const c = sourceConfig(id, cfg, over);
  const override = String(c?.sizeOverride ?? '').trim();

  let w = Math.max(0, Math.round(Number(want?.width) || 0));
  let h = Math.max(0, Math.round(Number(want?.height) || 0));

  if (override) {
    const m = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(override);
    if (m) { w = Number(m[1]); h = Number(m[2]); }
  }

  // 未指定像素时按 2048² 兜底（与本机 auto 的默认一致），再由各源翻译
  if (!w || !h) { w = 2048; h = 2048; }

  const pixelAspect = simplifyRatio(w, h);
  /**
   * ⚠️ 进提示词/给枚举的比例必须是**常见比例**：
   *    1792×2368 的精确比是 28:37，写进提示词会让模型看到一个它不认识的
   *    画幅描述（"Frame aspect ratio: 28:37."），对遵循度只有坏处。
   */
  const aspect = simplifyRatio(w, h, COMMON_ASPECTS);

  /**
   * 档位：按**长边**映射到最后一家都认的三档。
   *   长边 ≤ 1280 → 1K；≤ 2560 → 2K；否则 4K
   * 这三档是 Seedream / Gemini 的共同子集。
   */
  const long = Math.max(w, h);
  const tier = long <= 1280 ? '1K' : (long <= 2560 ? '2K' : '4K');

  return {
    width: w,
    height: h,
    aspect,
    pixelAspect,
    tier,
    label: `${w}×${h}（${aspect} · ${tier}）`,
  };
}

/** 最大公约数 */
function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) { const t = x % y; x = y; y = t; }
  return x || 1;
}

/**
 * 把像素比简化成 `16:9` 这类比例，并**吸附到目标 API 的枚举**。
 *
 * Nano Banana 的 `aspectRatio` 是枚举，传 7:5 会 400。所以简化后取
 * 数值上最接近的枚举值（差值最小），而不是简单挑第一个。
 *
 * @param {number} w
 * @param {number} h
 * @param {string[]} [allowed] 允许的比例枚举；不传则只做数学简化
 */
export function simplifyRatio(w, h, allowed = null) {
  const g = gcd(w, h);
  const rw = Math.round(w / g);
  const rh = Math.round(h / g);
  const exact = `${rw}:${rh}`;
  if (!Array.isArray(allowed) || !allowed.length) return exact;
  if (allowed.includes(exact)) return exact;
  const target = (Number(w) || 1) / (Number(h) || 1);
  let best = allowed[0];
  let bestDiff = Infinity;
  for (const a of allowed) {
    const m = /^(\d+):(\d+)$/.exec(a);
    if (!m) continue;
    const v = Number(m[1]) / Number(m[2]);
    const d = Math.abs(Math.log(v) - Math.log(target));
    if (d < bestDiff) { bestDiff = d; best = a; }
  }
  return best;
}

/** 本机像素表 id → {w,h}（外接源没有像素表，但 UI 仍可能带 sizeId） */
export function pixelsForSizeId(sizeId, sizes) {
  const row = (Array.isArray(sizes) ? sizes : []).find((s) => s.id === String(sizeId ?? ''));
  if (!row) return { w: 0, h: 0 };
  return { w: Number(row.w) || 0, h: Number(row.h) || 0 };
}

/**
 * 该源当前是否"可用"（供 `/image/meta` 展示 —— 不探测网络，只查配置完整性）。
 *
 * ⚠️ 不在这里发测试请求：`/image/meta` 是页面挂载时必调的接口，
 *    每多一次外部网络往返，图像页打开就慢一分；探测失败还会让整页报错。
 *    真正的连通性错误在**提交时**报（带上游 error.code 与 message）。
 */
export function sourceStatus(id, cfg) {
  const decl = imageSourceOf(id);
  if (!decl) return { id, ok: false, reason: '未知图像源' };
  if (!isExternalImageSource(id)) {
    return { id, ok: true, reason: '', external: false };
  }
  const c = sourceConfig(id, cfg);
  const problems = [];
  if (decl.needsKey && !c.apiKey) problems.push('缺少 API Key');
  if (!c.baseUrl) problems.push('缺少 baseUrl');
  if (!c.model) problems.push('缺少模型 id');
  return {
    id,
    label: decl.label,
    ok: problems.length === 0,
    reason: problems.join('、'),
    external: true,
    model: c.model,
    baseUrl: c.baseUrl,
    keyMasked: maskKey(c.apiKey),
    capabilities: decl.capabilities,
  };
}

export { LOCAL_IMAGE_SOURCE, isExternalImageSource, imageSourceOf };