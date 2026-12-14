/**
 * Seedream（火山方舟 / ModelArk）适配器。
 *
 * 协议（官方图片生成 API）：
 *   POST {baseUrl}/images/generations
 *   Authorization: Bearer <ARK_API_KEY>
 *   { model, prompt, image?: string|string[], size, response_format, watermark,
 *     sequential_image_generation: 'disabled', output_format }
 *
 * 响应：
 *   { model, created, data: [{ url }] }        response_format = 'url'（24h 有效）
 *   { model, created, data: [{ b64_json }] }   response_format = 'b64_json'
 *
 * ============================================================================
 * 三个必须写对的地方
 * ============================================================================
 *
 * ① **size 的两种写法互斥**（官方原文「支持以下两种方式，不可混用」）：
 *      · 档位串：`1K` / `2K` / `4K`（模型自己决定宽高）
 *      · 像素串：`"2048x2048"`，且总像素必须落在 [921600, 16777216]、
 *        宽高比落在 [1/16, 16]
 *    用户在本机的像素表里选 1792×2368（4.24MP）时两者都合法；但选
 *    `h3-4k-169`（5472×3072 = 16.8MP）会**刚好越过** 16777216 上限被 400 拒。
 *    所以这里先按像素试，超限就自动退到档位串并写 warning —— 而不是让用户
 *    吃一条看不懂的 `InvalidParameter`。
 *
 * ② **watermark 默认 true**（官方默认），商用图不该带"AI 生成"角标，
 *    本项目默认关；用户可在设置里打开。
 *
 * ③ **response_format 用 b64_json**：url 只保留 24 小时，一旦下载失败就永久丢产物。
 *
 * @module services/image-sources/adapters/ark
 */
import {
  postJson, upstreamError, readBase64, sniffMime, writeOutput, download,
} from './common.js';

/** 官方限制 */
const PIXEL_MIN = 921600;
const PIXEL_MAX = 16777216;
const RATIO_MIN = 1 / 16;
const RATIO_MAX = 16;

/** 像素是否在官方允许区间内 */
function pixelsAllowed(w, h) {
  if (!(w > 0) || !(h > 0)) return false;
  const px = w * h;
  const ratio = w / h;
  return px >= PIXEL_MIN && px <= PIXEL_MAX && ratio >= RATIO_MIN && ratio <= RATIO_MAX;
}

/**
 * 决定 size 参数。
 * @returns {{ value:string, kind:'pixel'|'tier', warnings:string[] }}
 */
export function arkSize(width, height, tier, override) {
  const warnings = [];
  if (override) return { value: override, kind: /^\d+x\d+$/i.test(override) ? 'pixel' : 'tier', warnings };
  // 尺寸不需要 32 对齐（官方只约束总像素与宽高比），原样送更贴近用户意图
  const w = Math.round(Number(width)) || 2048;
  const h = Math.round(Number(height)) || 2048;
  if (pixelsAllowed(w, h)) {
    return { value: `${w}x${h}`, kind: 'pixel', warnings };
  }
  warnings.push(
    `Seedream 不接受 ${w}×${h}（官方限制：总像素 ${PIXEL_MIN}–${PIXEL_MAX}、宽高比 1/16–16），`
    + `已改用档位「${tier}」，最终尺寸由模型按提示词里的画幅描述决定。`,
  );
  return { value: tier, kind: 'tier', warnings };
}

/**
 * 跑一次 Seedream 出图。
 *
 * @param {object} job  见 adapters/common.js 的契约
 */
export async function run(job) {
  const { config: c, prompt, width, height, aspect, tier, refImages, outputDir } = job;
  const warnings = [];

  const size = arkSize(width, height, tier, c.sizeOverride);
  warnings.push(...size.warnings);

  /**
   * 参考图的两种表达：单张给字符串、多张给数组（官方两种都收）。
   * 用 data URL 传，避免要求图片先公开可访问。
   */
  const images = (Array.isArray(refImages) ? refImages : [])
    .filter((r) => r?.abs)
    .slice(0, c.capabilities?.refsMax ?? 14)
    .map((r) => `data:${r.mime || sniffMime(r.abs)};base64,${readBase64(r.abs)}`);

  const payload = {
    model: c.model,
    prompt,
    size: size.value,
    /** 单图模式（组图要 sequential_image_generation=auto，本项目按任务拆张数） */
    sequential_image_generation: 'disabled',
    response_format: 'b64_json',
    watermark: c.watermark === true,
    output_format: 'png',
    ...(images.length ? { image: images.length === 1 ? images[0] : images } : {}),
  };

  /** 画幅提示：用档位表达时，靠提示词告诉模型要什么比例 */
  if (size.kind === 'tier') {
    payload.prompt = `${prompt}\n\nFrame aspect ratio: ${aspect}.`;
  }

  if (typeof job.onProgress === 'function') {
    await job.onProgress({ pct: 20, note: `Seedream 请求已发出（${c.model} · ${size.value} · ${images.length} 张参考图）` });
  }

  const r = await postJson(
    `${c.baseUrl}/images/generations`,
    { Authorization: `Bearer ${c.apiKey}` },
    payload,
    c.timeoutSec * 1000,
  );

  if (!r.ok) {
    throw upstreamError('IMAGE_SOURCE_HTTP', r.status, r.text, {
      source: c.id, endpoint: `${c.baseUrl}/images/generations`, model: c.model,
    });
  }

  const data = Array.isArray(r.body?.data) ? r.body.data : [];
  if (!data.length) {
    throw upstreamError('IMAGE_SOURCE_EMPTY', r.status, r.text, {
      source: c.id, hint: '上游返回成功但 data 为空（常见于内容审核静默拦截）',
    });
  }

  const outputs = [];
  for (let i = 0; i < data.length; i += 1) {
    const item = data[i] ?? {};
    let buf = null;
    let mime = 'image/png';
    if (item.b64_json) {
      buf = Buffer.from(String(item.b64_json), 'base64');
    } else if (item.url) {
      buf = await download(String(item.url), c.timeoutSec * 1000);
    }
    if (!buf) continue;
    if (typeof job.onProgress === 'function') {
      await job.onProgress({ pct: 85, note: '正在落盘产物' });
    }
    outputs.push(writeOutput({
      outputDir, jobId: job.jobId, index: i, buffer: buf, mime,
      sourceId: c.id,
    }));
  }
  if (!outputs.length) {
    throw upstreamError('IMAGE_SOURCE_EMPTY', r.status, r.text, { source: c.id, hint: '返回里既没有 b64_json 也没有 url' });
  }

  return {
    outputs,
    warnings,
    meta: {
      sourceId: c.id,
      model: c.model,
      size: size.value,
      sizeKind: size.kind,
      aspect,
      refCount: images.length,
      watermark: c.watermark === true,
      /** 官方回包里的 usage（若有）—— 便于核对计费 */
      usage: r.body?.usage ?? null,
    },
  };
}