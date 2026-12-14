/**
 * OpenAI 兼容图像 API 适配器（自建网关 / 中转站 / 本地 vLLM / OpenAI 官方）。
 *
 * 协议：
 *   POST {baseUrl}/images/generations
 *   Authorization: Bearer <API Key>
 *   { model, prompt, n, size, response_format }
 *
 * 响应（两种形态都要认，中转站实现极不统一）：
 *   { data: [{ b64_json }] }   或   { data: [{ url }] }
 *
 * ============================================================================
 * 为什么要有这条"通用"源
 * ============================================================================
 * Seedream 与 Nano Banana 都是**特定厂商**的协议。但用户手里往往还有
 * "OpenAI 兼容"的网关（例如把多家模型统一成 /v1/images/generations 的中转站、
 * 或本地部署的 Flux / SDXL 服务）。它们共用同一套 REST 契约，差异只在
 * baseUrl / model / size 取值，所以单独一条源就能覆盖。
 *
 * 参考图：标准 OpenAI Images API **不支持**参考图（编辑要走 /images/edits，
 * 且各网关实现差异极大）。所以这里的策略是：
 *   · 配置里 `sendRefs`（默认 true）打开时，把参考图作为 `image` 字段附上
 *     —— 兼容那些支持 image 的网关（多数国内中转站与 Flux API 都收）；
 *   · 上游若因未知字段报 400，**自动重试一次不带 image 的请求**，
 *     并把原因写进 warnings（用户至少能出图，不至于全盘失败）。
 *
 * @module services/image-sources/adapters/openai
 */
import {
  postJson, upstreamError, readBase64, sniffMime, writeOutput, download, sniffMimeFromBytes,
} from './common.js';

/** 常见像素尺寸（部分网关只认白名单，用户可在设置里覆盖） */
export const OPENAI_PRESET_SIZES = Object.freeze([
  '1024x1024', '1536x1024', '1024x1536', '1024x1792', '1792x1024', '2048x2048',
]);

/** 把像素吸附到 64 倍数（SDXL/Flux 系列几乎都要求 64 对齐） */
function align64(v) {
  return Math.max(256, Math.round(Number(v) / 64) * 64);
}

/**
 * 决定 size 参数（导出供测试）。
 * @returns {{ value:string, warnings:string[] }}
 */
export function openaiSize(width, height, override) {
  const warnings = [];
  const ov = String(override ?? '').trim();
  if (ov) {
    if (/^\d+x\d+$/i.test(ov)) return { value: ov.toLowerCase(), warnings };
    if (OPENAI_PRESET_SIZES.includes(ov)) return { value: ov, warnings };
    warnings.push(`尺寸覆盖值「${ov}」无法识别（应为 1024x1024 这类像素串），已忽略。`);
  }
  const w = align64(width || 1024);
  const h = align64(height || 1024);
  return { value: `${w}x${h}`, warnings };
}

/**
 * 从一条 data[] 项里取出图像 Buffer 与 MIME。
 *
 * ⚠️ 必须**嗅探真实格式**，不能假定 png。
 *
 * 实测（apiyi.com 中转站）：`gemini-3-pro-image` 走 OpenAI 兼容协议时，
 * `b64_json` 解出来是 **JPEG**（`/9j/` 开头），不是 PNG；
 * 而 `seedream` 解出来是 PNG。写死 `.png` 会让产物扩展名与内容不符 ——
 * 大多数查看器能容忍，但 ffmpeg / 图片头解析（本项目 `image-dims.js`）会当成坏文件。
 */
export function decodeImageItem(item) {
  if (!item) return null;
  const raw = item.b64_json ?? item.image_base64 ?? null;
  if (typeof raw === 'string' && raw) {
    const buf = Buffer.from(raw, 'base64');
    return { buffer: buf, mime: sniffMimeFromBytes(buf) };
  }
  return null;
}

/** 按魔数判定图片 MIME —— 见 `common.js` 的 `sniffMimeFromBytes`（唯一实现） */
export { sniffMimeFromBytes };

/** 跑一次 OpenAI 兼容出图 */
export async function run(job) {
  const { config: c, prompt, width, height, refImages, outputDir } = job;
  const warnings = [];

  const size = openaiSize(width, height, c.sizeOverride);
  warnings.push(...size.warnings);

  const refs = (Array.isArray(refImages) ? refImages : [])
    .filter((r) => r?.abs)
    .slice(0, c.capabilities?.refsMax ?? 4);
  const sendRefs = c.sendRefs !== false && refs.length > 0;

  /**
   * 模型名有时需要**加前缀**才能被网关正确路由。
   *
   * 实测 apiyi：请求 `seedream-5-5-261028`，响应回 `"model":"dola-seedream-5-5-261028"`
   * —— 网关内部补了 `dola-` 前缀。用户从计费单/控制台抄到的名字可能带前缀，
   * 也可能不带；适配器不做改写，但把上游回显的 model 放进 meta，便于对账。
   */
  const base = {
    model: c.model,
    prompt,
    n: 1,
    size: size.value,
    response_format: 'b64_json',
    /**
     * 水印必须在**请求里显式关掉**。
     *
     * 实测（apiyi 中转站的 `seedream-5-5-261028`）：不传 `watermark` 时上游按
     * 官方默认值 true 处理，右下角会烧一个 "AI generated" 角标 ——
     * 商用图不能用，而且那块半透明水印会污染附近像素（肤色/背景一起偏移）。
     * 早期实现只对 Ark 协议发了这个字段，OpenAI 兼容通道漏了，
     * 于是"设置里关了水印、出图仍有水印"（实测）。两条通道必须都发。
     */
    watermark: c.watermark === true,
  };

  const buildBody = (withRefs) => (withRefs
    ? {
      ...base,
      image: refs.length === 1
        ? `data:${refs[0].mime || sniffMime(refs[0].abs)};base64,${readBase64(refs[0].abs)}`
        : refs.map((r) => `data:${r.mime || sniffMime(r.abs)};base64,${readBase64(r.abs)}`),
    }
    : base);

  const url = `${c.baseUrl}/images/generations`;
  const headers = { Authorization: `Bearer ${c.apiKey}` };

  if (typeof job.onProgress === 'function') {
    await job.onProgress({
      pct: 20,
      note: `OpenAI 兼容请求已发出（${c.model} · ${size.value}${sendRefs ? ` · ${refs.length} 张参考图` : ''}）`,
    });
  }

  let r = await postJson(url, headers, buildBody(sendRefs), c.timeoutSec * 1000);
  /**
   * 参考图字段被拒 → 退一次不带 image 的请求。
   *
   * 判据用"400 + 提示里出现 image/unknown/unexpected"，
   * 不能对所有 400 都重试（401/参数非法重试也没用，还会让用户多等一轮）。
   */
  if (!r.ok && sendRefs && r.status === 400
    && /image|unknown|unexpected|unsupported|extra/i.test(r.text || '')) {
    warnings.push(
      `该网关不接受参考图（400：${String(r.text).slice(0, 160)}），已自动改为纯文本出图。`
      + '需要图生图请换支持 /images/edits 的网关，或改用 Seedream / Nano Banana。',
    );
    r = await postJson(url, headers, buildBody(false), c.timeoutSec * 1000);
  }

  if (!r.ok) {
    throw upstreamError('IMAGE_SOURCE_HTTP', r.status, r.text, {
      source: c.id, endpoint: url, model: c.model,
    });
  }

  const data = Array.isArray(r.body?.data) ? r.body.data : [];
  if (!data.length) {
    throw upstreamError('IMAGE_SOURCE_EMPTY', r.status, r.text, {
      source: c.id, hint: '上游返回成功但 data 为空',
    });
  }

  const outputs = [];
  for (let i = 0; i < data.length; i += 1) {
    const item = data[i] ?? {};
    let buf = null;
    let mime = 'image/png';
    const decoded = decodeImageItem(item);
    if (decoded) {
      buf = decoded.buffer;
      mime = decoded.mime;
    } else if (item.url) {
      buf = await download(String(item.url), c.timeoutSec * 1000);
      mime = sniffMimeFromBytes(buf);
    }
    if (!buf) continue;
    if (typeof job.onProgress === 'function') await job.onProgress({ pct: 85, note: '正在落盘产物' });
    outputs.push(writeOutput({
      outputDir, jobId: job.jobId, index: i, buffer: buf, mime, sourceId: c.id,
    }));
  }
  if (!outputs.length) {
    throw upstreamError('IMAGE_SOURCE_EMPTY', r.status, r.text, {
      source: c.id, hint: 'data 里既没有 b64_json 也没有 url',
    });
  }

  return {
    outputs,
    warnings,
    meta: {
      sourceId: c.id,
      model: c.model,
      /** 上游回显的真实模型名（网关可能补前缀，例如 dola-…），对账用 */
      upstreamModel: r.body?.model ?? null,
      size: size.value,
      refCount: sendRefs ? refs.length : 0,
      /** 上游若回了 revised_prompt（DALL·E 系会改写提示词），带出来免得用户困惑 */
      revisedPrompt: data[0]?.revised_prompt ?? null,
      usage: r.body?.usage ?? null,
    },
  };
}