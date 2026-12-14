/**
 * Nano Banana（Google Gemini 原生图像模型）适配器。
 *
 * 协议（v1beta generateContent，官方 REST）：
 *   POST {baseUrl}/models/{model}:generateContent
 *   x-goog-api-key: <GEMINI_API_KEY>
 *   {
 *     contents: [{ parts: [ {text}, {inline_data:{mime_type,data}} … ] }],
 *     generationConfig: {
 *       responseModalities: ['IMAGE'],
 *       imageConfig: { aspectRatio: '16:9', imageSize: '2K' }
 *     }
 *   }
 *
 * 响应：
 *   { candidates: [{ content: { parts: [{ inlineData: { mimeType, data } }] } }],
 *     promptFeedback: { blockReason }, usageMetadata }
 *
 * ============================================================================
 * 四个必须写对的地方（全部来自官方文档）
 * ============================================================================
 *
 * ① `responseModalities` **必须**含 IMAGE，只给 ['TEXT'] 会直接 400。
 *
 * ② `imageConfig.imageSize` 区分大小写，只认 `1K` / `2K` / `4K`
 *    （小写 `1k` 会被拒）；`aspectRatio` 是**枚举**，传 7:5 之类未列出的
 *    比例同样 400 → 必须吸附到最近的枚举值。
 *
 * ③ 参考图走 `inline_data`（官方文档写的是 `inlineData`，REST 两种写法都收，
 *    这里统一用 snake_case，和 REST 示例一致），`mime_type` 必须**准确**。
 *
 * ④ 模型可能在 parts 里夹一段文本再给图（`interleaved`），也可能被
 *    安全策略拦掉 → `promptFeedback.blockReason` / `finishReason: IMAGE_SAFETY`
 *    必须原样回给用户，否则表现为"提交成功但没图"。
 *
 * 说明：图像模型不支持 `maxOutputTokens`（官方明确要求省略），
 * 这里不发 `generationConfig.maxOutputTokens`。
 *
 * @module services/image-sources/adapters/gemini
 */
import {
  postJson, upstreamError, readBase64, sniffMime, writeOutput, download, sniffMimeFromBytes,
} from './common.js';
import { simplifyRatio } from '../config.js';

/** 官方枚举（顺序与文档一致） */
export const GEMINI_ASPECTS = Object.freeze([
  '1:1', '1:4', '4:1', '1:8', '8:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9',
]);
export const GEMINI_IMAGE_SIZES = Object.freeze(['1K', '2K', '4K']);

/**
 * 组装 generateContent 请求体（导出供离线校验/测试）。
 *
 * @param {object} o
 * @param {string} o.prompt
 * @param {Array<{abs:string,mime?:string}>} [o.refImages]
 * @param {number} o.width
 * @param {number} o.height
 * @param {string} o.tier          '1K'|'2K'|'4K'
 * @param {string} [o.sizeOverride] 形如 "16:9" 或 "2K"
 * @returns {{ payload:object, aspect:string, imageSize:string, warnings:string[] }}
 */
export function buildGeminiPayload({
  prompt, refImages = [], width, height, tier, sizeOverride, aspectHint,
}) {
  const warnings = [];

  /**
   * ⚠️ 比例优先用调用方给的 `aspectHint`（来自本机尺寸表 id），
   *    而不是从像素宽高反推。
   *
   *    实测：选 `l-4x3`（2368×1792，明确是 4:3 横构图）时，像素宽高被
   *    `normalizeSize`/`openaiSize` 一类逻辑或对齐规则改写后，反推会得到 1:1，
   *    Gemini 于是只出 1024² 方图 —— 而 imageConfig 里写的 aspectRatio 根本
   *    没生效。尺寸表 id 才是用户**明确的意图**，像素只是它的实现细节。
   */
  let aspect;
  if (aspectHint && /^\d+:\d+$/.test(String(aspectHint))) {
    aspect = simplifyRatio(
      Number(String(aspectHint).split(':')[0]) || 1,
      Number(String(aspectHint).split(':')[1]) || 1,
      GEMINI_ASPECTS,
    );
  } else {
    aspect = simplifyRatio(width, height, GEMINI_ASPECTS);
  }
  let imageSize = GEMINI_IMAGE_SIZES.includes(String(tier)) ? String(tier) : '2K';

  const ov = String(sizeOverride ?? '').trim();
  if (ov) {
    if (/^\d+:\d+$/.test(ov)) {
      if (GEMINI_ASPECTS.includes(ov)) aspect = ov;
      else {
        const snapped = simplifyRatio(
          Number(ov.split(':')[0]) || 1, Number(ov.split(':')[1]) || 1, GEMINI_ASPECTS,
        );
        warnings.push(`画幅「${ov}」不在 Gemini 支持列表里，已吸附到「${snapped}」。`);
        aspect = snapped;
      }
    } else if (GEMINI_IMAGE_SIZES.includes(ov.toUpperCase())) {
      imageSize = ov.toUpperCase();
    } else {
      warnings.push(`尺寸覆盖值「${ov}」无法识别（应为 16:9 或 1K/2K/4K），已忽略。`);
    }
  }

  const parts = [];
  for (const r of (Array.isArray(refImages) ? refImages : [])) {
    if (!r?.abs) continue;
    parts.push({
      inline_data: {
        mime_type: r.mime || sniffMime(r.abs),
        data: readBase64(r.abs),
      },
    });
  }
  // 文本放最后：官方示例是"先图后指令"
  parts.push({ text: prompt });

  return {
    payload: {
      contents: [{ parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio: aspect, imageSize },
      },
    },
    aspect,
    imageSize,
    warnings,
  };
}

/** 从响应里抽出所有图像块 */
export function extractImages(body) {
  const out = [];
  const cands = Array.isArray(body?.candidates) ? body.candidates : [];
  for (const cand of cands) {
    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
    for (const p of parts) {
      const inline = p?.inlineData ?? p?.inline_data;
      if (inline?.data) {
        out.push({ data: String(inline.data), mime: String(inline.mimeType ?? inline.mime_type ?? 'image/png') });
        continue;
      }
      /**
       * ⚠️ **中转站形态**：部分网关（实测 apiyi.com）虽然走原生
       * `:generateContent`，但不返回 inlineData，而是在 `parts[].text` 里
       * 塞一个 CDN 图片 URL。只认 inlineData 的话会判成"没有图"并抛
       * `IMAGE_SOURCE_NO_IMAGE` —— 而请求其实成功了。
       * 这里把"像图片 URL 的 text"也当图像来源，交给上层下载。
       */
      const t = String(p?.text ?? '').trim();
      if (/^https?:\/\/\S+\.(png|jpe?g|webp|gif)(\?\S*)?$/i.test(t)) {
        out.push({ url: t, mime: '' });
      }
    }
  }
  return out;
}

/** 一次 Gemini 出图 */
export async function run(job) {
  const { config: c, prompt, width, height, tier, refImages, outputDir } = job;
  const built = buildGeminiPayload({
    prompt,
    refImages,
    width,
    height,
    tier,
    sizeOverride: c.sizeOverride,
    /** 尺寸表 id 表达的比例才是"用户意图"，像素只作兜底（见 buildGeminiPayload 注释） */
    aspectHint: job.aspectHint,
  });
  const warnings = [...built.warnings];

  const url = `${c.baseUrl}/models/${encodeURIComponent(c.model)}:generateContent`;
  if (typeof job.onProgress === 'function') {
    await job.onProgress({
      pct: 20,
      note: `Gemini 请求已发出（${c.model} · ${built.aspect} · ${built.imageSize} · ${refImages?.length ?? 0} 张参考图）`,
    });
  }

  const r = await postJson(url, { 'x-goog-api-key': c.apiKey }, built.payload, c.timeoutSec * 1000);
  if (!r.ok) {
    throw upstreamError('IMAGE_SOURCE_HTTP', r.status, r.text, {
      source: c.id, endpoint: url, model: c.model,
    });
  }

  /**
   * 安全拦截必须单独报 —— 否则用户看到的是"成功但没图"。
   * 官方两条路径：promptFeedback.blockReason（整条请求被拦）与
   * candidates[].finishReason = IMAGE_SAFETY / PROHIBITED_CONTENT（候选被拦）。
   */
  const blockReason = r.body?.promptFeedback?.blockReason;
  const finishReasons = (Array.isArray(r.body?.candidates) ? r.body.candidates : [])
    .map((x) => x?.finishReason).filter(Boolean);
  const images = extractImages(r.body);

  if (!images.length) {
    const reason = blockReason || finishReasons.find((f) => /SAFETY|PROHIBITED|BLOCKLIST|RECITATION|NO_IMAGE/i.test(f)) || '';
    const e = upstreamError('IMAGE_SOURCE_BLOCKED', r.status, r.text, {
      source: c.id, model: c.model, blockReason: blockReason || null, finishReasons,
      hint: reason
        ? 'Gemini 的安全策略拦下了这次请求（提示词或参考图触发）。换一种正面描述、或换一张参考图再试。'
        : '响应里没有图像块（模型这次只回了文本）。',
    });
    if (!reason) e.code = 'IMAGE_SOURCE_NO_IMAGE';
    throw e;
  }

  const outputs = [];
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    let buffer = null;
    let mime = img.mime || 'image/png';
    if (img.data) {
      buffer = Buffer.from(img.data, 'base64');
    } else if (img.url) {
      // 中转站形态：图像以 CDN URL 返回（见 extractImages 注释）
      buffer = await download(img.url, c.timeoutSec * 1000);
      mime = sniffMimeFromResponse(buffer) || 'image/png';
      warnings.push(
        '该网关没有按官方形态返回 inlineData，而是给了图片 URL —— 已下载并落盘（内容一致，不影响产物）。',
      );
    }
    if (!buffer) continue;
    if (typeof job.onProgress === 'function') await job.onProgress({ pct: 85, note: '正在落盘产物' });
    outputs.push(writeOutput({
      outputDir,
      jobId: job.jobId,
      index: i,
      buffer,
      mime,
      sourceId: c.id,
    }));
  }
  if (!outputs.length) {
    throw upstreamError('IMAGE_SOURCE_EMPTY', r.status, r.text, {
      source: c.id, hint: '图像块既没有 inline data，也没有可下载的 URL',
    });
  }
  if (images.length > 1) {
    warnings.push(`上游一次返回了 ${images.length} 张图（Gemini 不保证张数），已全部落盘。`);
  }

  return {
    outputs,
    warnings,
    meta: {
      sourceId: c.id,
      model: c.model,
      aspect: built.aspect,
      imageSize: built.imageSize,
      refCount: refImages?.length ?? 0,
      usage: r.body?.usageMetadata ?? null,
      finishReasons,
    },
  };
}