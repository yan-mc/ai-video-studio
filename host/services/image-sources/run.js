/**
 * 外接图像源的**执行入口** —— 与 `runH3Image` 同形，供 job-runner 调用。
 *
 * 与 `services/generator.js` 的关系：
 *   `runH3ImageLocal`   → 本机 ComfyUI（node 图组装、staging、轮询）
 *   `runExternalImage`  → 外接 HTTP API（本模块）
 *   两者都返回 `{ outputs, warnings, meta }`，由 `runAndArchive` 统一归档。
 *
 * 这里只做"编排"：校验 → 尺寸归一化 → 参考图归一化 → 调适配器 → 补 rel。
 * 各家协议全部在 `adapters/*`，保证"加一个新源"= 加一个适配器 + 注册表一项。
 *
 * @module services/image-sources/run
 */
import path from 'node:path';
import { loadConfig } from '../../config.js';
import { toRel } from '../comfy-client.js';
import { deleteIfTemporary } from '../ref-images.js';
import { IMAGE_SIZES } from '../h3-image.js';
import {
  assertSourceReady, normalizeSize, sourceConfig, isExternalImageSource, simplifyRatio,
} from './config.js';
import { imageSourceOf } from './registry.js';
import { sniffMime } from './adapters/common.js';
import * as ark from './adapters/ark.js';
import * as gemini from './adapters/gemini.js';
import * as openai from './adapters/openai.js';

/** protocol → 适配器 */
const ADAPTERS = Object.freeze({
  'ark-images': ark,
  'gemini-generate-content': gemini,
  'openai-images': openai,
});

/**
 * 从本机尺寸表 id 取出**比例**（`4:3` / `9:16` …）。
 *
 * 为什么不看像素：像素会被"32/64 对齐""档位取整""auto 继承参考图"等规则改写，
 * 反推出的比例可能已经不是用户选的那个（实测 `l-4x3` 2368×1792 出 1024² 方图）。
 * 尺寸表 id 是用户的**明确意图**，它是唯一可靠的来源。
 *
 * ⚠️ 返回的必须是**吸附后的常见比例**：2368×1792 的几何真值是 37:28，
 *    直接用它会让下游（Gemini 的枚举吸附）靠对数距离去猜，
 *    猜成 1:1 还是 4:3 不可控。尺寸表里的 id 本来就是按 4:3 命名的，
 *    用户要的就是 4:3，所以这里按常见比例表吸附一次。
 *
 * @param {string} sizeId
 * @param {object} cfg
 * @returns {string} 例如 '4:3'；`auto` 或未知 id 返回空串（交给像素兜底）
 */
export function aspectFromSizeId(sizeId, cfg) {
  const id = String(sizeId ?? '').trim();
  if (!id || id === 'auto' || id === '__custom__') return '';
  const row = IMAGE_SIZES.find((s) => s.id === id);
  if (!row || !row.w || !row.h) return '';
  return simplifyRatio(row.w, row.h, COMMON_ASPECTS);
}

/** 吸附用的常见画幅（与 Gemini 枚举取交集，超出范围的也在这里限住） */
const COMMON_ASPECTS = ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '4:5', '5:4', '21:9'];

/**
 * 执行一次外接源出图。
 *
 * @param {object} o
 * @param {object} o.job            运行中的 job（含 id / params）
 * @param {string} o.sourceId       源 id（seedream / nano-banana / openai-image）
 * @param {string} o.prompt         已编译的提示词
 * @param {number} [o.width]
 * @param {number} [o.height]
 * @param {string[]} [o.refImages]  参考图绝对路径（**顺序即语义**，与 H3-Image 一致）
 * @param {object} [o.cfg]
 * @param {(p:{pct:number,note:string})=>Promise<void>|void} [o.onProgress]
 * @returns {Promise<{outputs:object[], warnings:string[], meta:object}>}
 */
export async function runExternalImage({
  job, sourceId, prompt, width = 0, height = 0, refImages = [], model, cfg = loadConfig(), onProgress,
}) {
  const decl = imageSourceOf(sourceId);
  if (!decl) {
    const e = new Error(`UNKNOWN_IMAGE_SOURCE: ${JSON.stringify(sourceId)} 不是已知的图像源`);
    e.code = 'UNKNOWN_IMAGE_SOURCE';
    throw e;
  }
  if (!isExternalImageSource(sourceId)) {
    const e = new Error(`UNKNOWN_IMAGE_SOURCE: ${sourceId} 是本机源，不能走外接适配器`);
    e.code = 'UNKNOWN_IMAGE_SOURCE';
    throw e;
  }

  /**
   * `model` 是**按需覆盖**：同一中转站常常同时挂载多家模型，一条源配置
   * 只能存一个默认模型。传了就以它为准（并写进 job.params/meta 便于对账）。
   */
  const modelOverride = String(model ?? '').trim();
  const config = sourceConfig(sourceId, cfg, { model: modelOverride });

  const refs = (Array.isArray(refImages) ? refImages : []).filter(Boolean);
  assertSourceReady(sourceId, cfg, { refCount: refs.length, model: modelOverride });

  const adapter = ADAPTERS[decl.protocol];
  if (!adapter) {
    const e = new Error(`IMAGE_SOURCE_NO_ADAPTER: 源「${decl.label}」的协议 ${decl.protocol} 没有适配器`);
    e.code = 'IMAGE_SOURCE_NO_ADAPTER';
    throw e;
  }

  /**
   * 尺寸：外接源不认本机的像素表 id，只认像素/档位/比例。
   * `normalizeSize` 已经处理了"用户强制覆盖"与"2048² 兜底"。
   *
   * `sizeIdAspect` 让"用户选的尺寸表 id"以**比例**的形式传下去：
   * Gemini 这类用枚举比例的 API，靠像素反推会在对齐/取整后偏成 1:1
   * （实测 l-4x3 → 1024² 方图）。意图必须从 id 传递，不能从像素倒推。
   */
  const sizeAspectHint = aspectFromSizeId(job?.sizeId, cfg);
  const size = normalizeSize(sourceId, { width, height }, cfg, { model: modelOverride });

  const refObjects = refs.map((abs) => ({ abs, mime: sniffMime(abs) }));
  const outputDir = path.join(cfg.dataDir, 'outputs');

  const result = await adapter.run({
    job,
    config,
    prompt: String(prompt ?? ''),
    width: size.width,
    height: size.height,
    aspect: size.aspect,
    aspectHint: sizeAspectHint,
    tier: size.tier,
    refImages: refObjects,
    count: 1,
    jobId: job.id,
    outputDir,
    onSubmitted: null,     // 外接源没有"远端任务 id"的概念，同步返回
    onProgress,
  });

  // 补 rel（适配器不知道 dataDir，不能自己算）
  const outputs = (result.outputs ?? []).map((o) => ({
    ...o,
    rel: o.rel || toRel(cfg, o.path),
  }));

  return {
    ...result,
    outputs,
    remoteId: null,
    meta: {
      ...(result.meta ?? {}),
      sourceId,
      sourceLabel: decl.label,
      /** 本次**实际使用**的模型名（含按需覆盖），排障与对账的唯一依据 */
      model: config.model,
      modelOverridden: Boolean(modelOverride),
      requestedSize: size.label,
    },
  };
}

/**
 * 任务结束后清理临时参考图（`tmp-inline/` 的 dataURL 落盘副本）。
 *
 * ⚠️ 只删 `tmp-inline` 下的（`deleteIfTemporary` 内部判定），
 *    用户自己的素材图绝不能被删。
 */
export function cleanupTemporaryRefs(refImages) {
  for (const abs of (Array.isArray(refImages) ? refImages : [])) {
    try { deleteIfTemporary(abs); } catch { /* 清理失败不影响产物 */ }
  }
}

export { isExternalImageSource, sourceConfig };