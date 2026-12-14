/**
 * 外接图像源的**协议适配器** —— 每个文件只懂一家 API。
 *
 * 统一契约（所有适配器都必须实现）：
 *
 *   async function run(job) -> { outputs: [{role,path,rel,bytes,mime}], warnings[], meta }
 *
 *   其中 `job` 是已经归一化好的入参：
 *     {
 *       sourceId, config, prompt, negativePrompt,
 *       width, height, aspect, tier,     // 尺寸（normalizeSize 的结果）
 *       count, seed,                    // count 由调用方拆成独立任务，这里恒为 1
 *       refImages: [{ abs, mime }],     // 本地绝对路径 + MIME
 *       jobId, outputDir, onSubmitted, onProgress, signal
 *     }
 *
 * 硬约束：
 *   1) **绝不**在适配器里改提示词语义（编译器已经做过了）。
 *   2) 上游返回的错误必须**原样带出**（含 error.code），不能统一换成
 *      "图像生成失败" —— 排查 401 / 内容审核 / 参数非法时，原始 code 是唯一线索。
 *   3) 产物必须落到 `outputDir` 并用 `toRel` 换算 rel（前端靠 rel 预览）。
 *   4) 适配器不做重试：重试由 job-runner 层负责（重试语义要统一）。
 *
 * @module services/image-sources/adapters
 */
import fs from 'node:fs';
import path from 'node:path';
import { toRel } from '../../comfy-client.js';

/** 一个带 code 的上游错误 */
export function upstreamError(prefix, status, bodyText, extra = {}) {
  let parsed = null;
  try { parsed = JSON.parse(bodyText); } catch { /* 非 JSON */ }
  const code = parsed?.error?.code || parsed?.code || parsed?.error?.status
    || (status ? `HTTP_${status}` : 'UNKNOWN');
  const message = parsed?.error?.message || parsed?.message
    || parsed?.error?.type || String(bodyText ?? '').slice(0, 400);
  const e = new Error(`${prefix}: ${code} · ${message}`);
  e.code = `${prefix}`;
  e.status = status;
  e.detail = { upstreamCode: code, upstreamMessage: String(message).slice(0, 800), ...extra };
  return e;
}

/** 读文件并转 base64（大图会占内存，但参考图上限只有 4–14 张） */
export function readBase64(abs) {
  return fs.readFileSync(abs).toString('base64');
}

/**
 * 从文件名/头字节猜 MIME —— 上游 API 对 MIME 是严格校验的
 * （Gemini 的 `inline_data.mime_type` 传错会直接 400）。
 */
export function sniffMime(abs) {
  const ext = path.extname(String(abs ?? '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  if (ext === '.tif' || ext === '.tiff') return 'image/tiff';
  if (ext === '.heic' || ext === '.heif') return 'image/heic';
  try {
    const b = fs.readFileSync(abs);
    if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50) return 'image/png';
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
    if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF') return 'image/webp';
  } catch { /* ignore */ }
  return 'image/png';
}

/** 按 MIME 决定落盘扩展名 */
export function extForMime(mime) {
  const m = String(mime ?? '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  return '.png';
}

/**
 * 按**魔数**判定图片 MIME。
 *
 * ⚠️ 别名：`openai.js` 里曾自建一份 `sniffMimeFromBytes`，与这里完全重复 ——
 *    统一到一处，避免两套判定漂移。"上游把 JPEG 塞进叫 png 的字段"
 *    是本项目实测过的真实形态（apiyi 中转站的 gemini-3-pro-image），
 *    不是假想。
 */
export function sniffMimeFromBytes(buf) {
  if (!buf || buf.length < 12) return 'image/png';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return 'image/png';
}

/** 下载相关的别名（gemini 适配器用这个名字，语义是"从响应体判定"） */
export const sniffMimeFromResponse = sniffMimeFromBytes;

/** 把 base64 写成产物文件，返回 output 描述 */
export function writeOutput({ outputDir, jobId, index, buffer, mime, sourceId }) {
  fs.mkdirSync(outputDir, { recursive: true });
  const suffix = index > 0 ? `_${index + 1}` : '';
  const dest = path.join(outputDir, `${jobId}${suffix}${extForMime(mime)}`);
  fs.writeFileSync(dest, buffer);
  return {
    role: 'image',
    path: dest,
    /** rel 由调用方（知道 cfg）换算，这里留空；见 image-sources/run.js */
    rel: '',
    bytes: buffer.length,
    mime: mime || 'image/png',
    source: sourceId,
  };
}

/**
 * 下载远端产物 URL → Buffer。
 *
 * ⚠️ Seedream 的 `response_format: 'url'` 只保留 24 小时，而且下载失败时
 *    错误发生在**我们**这一侧；所以默认一律用 b64_json（见 registry 的
 *    `capabilities.responseFormat`），这个函数只作为兜底。
 */
export async function download(url, timeoutMs = 120000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw upstreamError('IMAGE_SOURCE_DOWNLOAD', res.status,
      await res.text().catch(() => ''), { url: String(url).slice(0, 200) });
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * 统一的 JSON POST。
 *
 * @returns {Promise<{ ok:boolean, status:number, body:any, text:string }>}
 */
export async function postJson(url, headers, payload, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => '');
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* 非 JSON（网关 502 HTML 常见） */ }
  return { ok: res.ok, status: res.status, body, text };
}

export { toRel };