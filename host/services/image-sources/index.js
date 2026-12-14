/**
 * 图像 AI 源子系统 —— 对外唯一门面。
 *
 * 业务层只 import 这里（与 `bridge/index.js` 的做法一致）：
 * 内部拆成 registry / config / adapters / run 四个文件，任一文件改名都不用动调用方。
 *
 * @module services/image-sources
 */
export {
  IMAGE_SOURCES, IMAGE_SOURCE_BY_ID, EXTERNAL_SOURCE_IDS, LOCAL_IMAGE_SOURCE, DEFAULT_IMAGE_SOURCE,
  imageSourceOf, isExternalImageSource, writableSourceKeys,
} from './registry.js';

export {
  sourceConfig, sourceStatus, assertSourceReady, normalizeSize, simplifyRatio,
  maskKey, pixelsForSizeId,
} from './config.js';

export { runExternalImage, cleanupTemporaryRefs } from './run.js';

export { GEMINI_ASPECTS, GEMINI_IMAGE_SIZES, buildGeminiPayload } from './adapters/gemini.js';
export { OPENAI_PRESET_SIZES, openaiSize } from './adapters/openai.js';
export { arkSize } from './adapters/ark.js';