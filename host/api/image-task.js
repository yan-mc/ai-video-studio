/**
 * 出图编排 —— REST 与 Agent 工具共用这一份。
 *
 * 两处各写一份的代价不是重复劳动，而是漂移：工具侧曾经漏了磁盘探测
 * （不存在的 LoRA 被静默接受）、漏了两类 warning、且不走 runAndArchive
 * （产物留在 outputs，素材库里查不到）。
 */
import { newJob, jobs as jobsStore } from '../services/job-store.js';
import { IMAGE_MAX_LORAS, splitBatchSeeds, IMAGE_SIZES as IMAGE_SIZE_TABLE } from '../services/h3-image.js';
import { solveImageLoraStack } from '../services/h3-image-lora.js';
import { runH3ImageLocal } from '../services/generator.js';
import { runExternalImage, isExternalImageSource, pixelsForSizeId } from '../services/image-sources/index.js';
import { safeId } from '../security.js';
import { runAndArchive } from './archive.js';
import { fireAndLog } from './errors.js';

export const EMPTY_SOLVED = Object.freeze({
  accepted: [], rejected: [], replaced: [], degraded: [], totalStrength: 0, warnings: [],
});

/** 求解图像 LoRA 栈（含一次磁盘探测） */
export function solveImageLoras(requested, { availableFiles = null, hasRefImages = false } = {}) {
  if (!Array.isArray(requested) || !requested.length) return EMPTY_SOLVED;
  return solveImageLoraStack(requested, {
    maxSlots: IMAGE_MAX_LORAS,
    ...(availableFiles ? { availableFiles } : {}),
    hasRefImages,
  });
}

/**
 * LoRA 求解结果 → 用户可见的 warnings。
 *
 * 五类缺一不可：单选类被替换、强度被夹紧、超槽被剔除、总强度过高、
 * 以及不在磁盘上的文件。少任何一类，Agent 触发的生成都会"看起来成功了"。
 */
export function imageLoraWarnings(solved) {
  const warnings = [];
  warnings.push(...(solved.warnings ?? []));
  for (const rp of solved.replaced ?? []) {
    warnings.push(`「${rp.category}」是单选类：「${rp.name}」被「${rp.by}」替换（同类只能挂 1 个）。`);
  }
  for (const rj of solved.rejected ?? []) {
    warnings.push(`LoRA「${rj.name}」未被使用：${rj.reason}`);
  }
  for (const dg of solved.degraded ?? []) {
    warnings.push(`LoRA「${dg.name}」强度 ${dg.from} → ${dg.to}（${dg.reason}）。`);
  }
  return warnings;
}

/** 把 ComfyUI 的三态进度写回 job（失败不阻断出图） */
export async function writeProgress(jobId, p) {
  try {
    const latest = await jobsStore().get(jobId);
    if (!latest) return;
    await jobsStore().upsert({
      ...latest,
      params: { ...(latest.params ?? {}), progress: { pct: p.pct, note: p.note, queue: p.queue ?? null } },
      updatedAt: Date.now(),
    });
  } catch { /* 进度失败不阻断 */ }
}

/**
 * 提交出图：拆批 → 建 job → runAndArchive 执行（产物自动进素材库）。
 *
 * 「AI 源」在这里分流（只有这一处分流，REST 与 Agent 工具都走它）：
 *   · 本机 `h3-image`  → `runH3ImageLocal`（ComfyUI 组图 + 轮询）
 *   · 外接源           → `runExternalImage`（同步 HTTP，产物直接落 outputs）
 *
 * ⚠️ 外接源**不接受 LoRA**（云端 API 没有这个概念）。如果用户同时挂了 LoRA，
 *    必须显式告知"这些 LoRA 不会被使用"，而不是让它们静默消失 ——
 *    「选了画风 LoRA 但出图完全没变」是最难自查的一类失败。
 *
 * @returns {Promise<{jobs: object[], batchId: string|null, seeds: number[]}>}
 */
export async function submitImageJobs({ body, cfg, ctx, req0, refResolved, solvedLoras, warnings, wf }) {
  const seeds = splitBatchSeeds({ seed: req0.seed, count: req0.count });
  const batchId = seeds.length > 1 ? `imgbatch_${Date.now().toString(36)}` : null;
  const jobs = [];

  const sourceId = String(body.sourceId ?? body.imageSourceId ?? cfg?.imageSourceId ?? 'h3-image');
  const external = isExternalImageSource(sourceId);
  /**
   * 按需覆盖模型名（同一中转站同时挂多家模型时用）。
   * 本机源没有这个概念，忽略即可。
   */
  const modelOverride = external ? String(body.model ?? '').trim() : '';
  const allWarnings = [...warnings];

  /**
   * ---- 外接源的尺寸要在这里**解析成像素** ----
   *
   * ⚠️ 本机源靠 `sizeId` 在组图阶段查表；外接源只认 pixels。
   *    早期实现直接把 `req0.width/height`（未显式给时是 0）传下去，
   *    于是**任何 sizeId 都被当成"没指定"退到 2048²** ——
   *    用户选 1600×2400 的竖构图，实际出 2048² 方图（实测）。
   *    这里用 `pixelsForSizeId` 把像素表翻译成像素，再交给适配器按目标 API 归一。
   */
  let sizeW = req0.width || 0;
  let sizeH = req0.height || 0;
  if (external && (!sizeW || !sizeH)) {
    const px = pixelsForSizeId(req0.sizeId, IMAGE_SIZE_TABLE);
    sizeW = px.w || 0;
    sizeH = px.h || 0;
  }

  if (external && solvedLoras.accepted.length) {
    allWarnings.push(
      `图像源「${sourceId}」是外接 API，**不支持 LoRA** —— 本次选的 ${solvedLoras.accepted.length} 条 LoRA`
      + `（${solvedLoras.accepted.map((a) => a.name).join('、')}）不会生效，出图只由提示词与参考图决定。`
      + '要用 LoRA 请切回「本机 H3-Image」。',
    );
  }

  for (let i = 0; i < seeds.length; i += 1) {
    const job = newJob({
      projectId: body.projectId ? safeId(String(body.projectId)) : null,
      shotId: body.shotId ?? null,
      /**
       * backendId 保持 `h3-image`：它是"图像任务"的类型标记（job-runner 靠它判
       * 本地并发闸门、取消时发 /interrupt）。真正的**源**记在 `params.sourceId`，
       * 这样历史 job 的 backendId 语义不变，加源不需要迁移旧数据。
       */
      backendId: 'h3-image',
      prompt: req0.prompt,
      params: {
        kind: 'image',
        sourceId,
        ...(modelOverride ? { model: modelOverride } : {}),
        imageSizeId: req0.sizeId,
        /** 外接源已把 sizeId 解析成像素；本机源保持原样（由组图阶段查表） */
        width: (external ? sizeW : req0.width) || undefined,
        height: (external ? sizeH : req0.height) || undefined,
        seed: seeds[i],
        count: 1,
        /** 图像专用参考图（绝对路径，已解析；第 1 张 = 编辑目标） */
        imageRefs: refResolved.ok.map((r) => r.abs),
        refRels: refResolved.ok.map((r) => r.rel),
        imageLoras: solvedLoras.accepted.map((a) => ({ name: a.name, strength: a.appliedStrength })),
        ...(batchId ? { batchId, batchIndex: i + 1, batchSize: seeds.length } : {}),
      },
      mode: refResolved.ok.length ? 'edit' : 't2i',
    });
    job.kind = 'image';
    if (allWarnings.length) job.warnings = [...allWarnings];
    await jobsStore().upsert(job);
    jobs.push(job);

    const runner = external
      ? async (running, hooks) => runExternalImage({
        job: { ...running, sizeId: req0.sizeId },
        sourceId,
        prompt: req0.prompt,
        width: sizeW,
        height: sizeH,
        refImages: refResolved.ok.map((r) => r.abs),
        ...(modelOverride ? { model: modelOverride } : {}),
        cfg,
        onProgress: (p) => writeProgress(running.id, p),
      })
      : async (running, hooks) => runH3ImageLocal({
        workflow: wf,
        job: running,
        prompt: req0.prompt,
        shot: { imageSizeId: req0.sizeId },
        cfg,
        onSubmitted: hooks?.onSubmitted,
        onProgress: (p) => writeProgress(running.id, p),
      });

    fireAndLog(runAndArchive(job, runner, ctx), ctx, `image job ${job.id} (${sourceId})`);
  }

  return {
    jobs, batchId, seeds, sourceId, external,
    model: modelOverride || undefined,
    size: external ? { width: sizeW, height: sizeH } : null,
    warnings: allWarnings,
  };
}
