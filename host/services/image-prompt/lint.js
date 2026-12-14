/**
 * 图像侧提示词 lint —— 只提示，不阻断提交。
 *
 * 与视频侧 lint 的区别：图像侧**允许**写"不要 X"（cfg=1 无负面通道，
 * 官方要求把要避免的也写进正面提示词），所以这里不把否定句当违规。
 * 真正要查的是：段落覆盖、无信息量风格词、中文未翻译、长度、文字声明。
 *
 * @module services/image-prompt/lint
 */
import {
  CJK_RE, IMAGE_PROMPT_MAX_CHARS, REQUIRED_SECTIONS, SECTION_ORDER,
  VAGUE_STYLE_WORDS, TEXT_MENTION_RE, NEGATED_TEXT_RE,
} from './spec.js';

/**
 * 检测文本里出现的无信息量风格词。
 *
 * ⚠️ 只检查**用户自己写的那部分**，不检查画风预设自带的英文串 ——
 * 预设里出现 `masterpiece` / `cinematic` 是画风作者的选择，
 * 拿它去告警用户属于误报（用户根本没写这些词）。
 *
 * @param {string} text 用户输入部分
 * @returns {string[]}
 */
function vagueHits(text) {
  const lower = String(text ?? '').toLowerCase();
  return VAGUE_STYLE_WORDS.filter((w) => lower.includes(w.toLowerCase()));
}

/**
 * 从自由文本里粗略判断段落覆盖（用于用户直接给整段英文的场景）。
 * 只做关键词启发，认不出就算没覆盖 —— 宁可多提示一句，不要假装检查过。
 *
 * ⚠️ 主体词表**不能只有 8 个常见词**：一段写 samurai / warrior / dancer /
 *    silhouette 的完整英文描述曾被判成"缺少主体"（实测），用户看到假警报后
 *    只会习惯性忽略所有 lint。这里按"人 / 动物 / 器物 / 群体"四类放宽。
 */
const SECTION_PROBES = {
  subject: /\b(?:man|woman|girl|boy|child|children|person|people|figure|silhouette|crowd|character|subject|hero|heroine|knight|warrior|samurai|soldier|dancer|singer|monk|priest|wizard|witch|mage|queen|king|prince|princess|mother|father|elder|baby|elderly|cat|dog|fox|wolf|horse|dragon|bird|fish|creature|robot|android|animal|beast|statue|doll|robot|ship|boat|car|train|building|tree|flower|object|product|item)\b/i,
  setting: /\b(?:in|at|on|inside|outside|among|beneath|under|along|across)\b[^.]{0,60}\b(?:street|room|forest|field|beach|shore|city|town|village|house|home|caf[eé]|bar|garden|park|station|bridge|rooftop|roof|mountain|river|lake|sea|ocean|sky|desert|ruins|stage|studio|temple|shrine|market|alley|corridor|hall|kitchen|office|classroom|hospital|prison|tunnel|cave|snow|rain|night|dawn|dusk|sunset|sunrise)\b/i,
  lighting: /\b(?:light|lighting|lit|backlit|backlight|rim light|shadow|shadows|sunlight|moonlight|neon|golden hour|contrast|glow|flare|highlight|ambient|key light|fill light|candlelight|lantern|lamp)\b/i,
};

/**
 * 跑一遍 lint。
 *
 * @param {string} prompt 最终提示词
 * @param {object} [ctx]
 * @param {Record<string,string>} [ctx.sections] 若由编译器展开，直接用它判断覆盖
 * @param {string[]} [ctx.untranslated] 未能翻译的中文片段
 * @param {boolean} [ctx.wantsText] 用户是否提到画面文字
 * @param {boolean} [ctx.hasLettering] 是否已生成 lettering 段
 * @param {string} [ctx.styleId]
 * @param {boolean} [ctx.anti3dApplied]
 * @returns {string[]} 中文告警（可能为空数组）
 */
export function lintImagePrompt(prompt, ctx = {}) {
  const text = String(prompt ?? '');
  const warnings = [];
  const sections = ctx.sections ?? null;

  /* ---- 1) 长度 ---- */
  if (text.length > IMAGE_PROMPT_MAX_CHARS) {
    warnings.push(
      `提示词 ${text.length} 字符，超过上限 ${IMAGE_PROMPT_MAX_CHARS}。`
      + '提交会被 400 拒绝（不会静默截断，以免你写的要求被悄悄丢掉）。',
    );
  }

  /* ---- 2) 段落覆盖 ---- */
  const missing = [];
  if (sections) {
    for (const id of REQUIRED_SECTIONS) {
      if (!String(sections[id] ?? '').trim()) missing.push(id);
    }
  } else {
    for (const id of REQUIRED_SECTIONS) {
      const probe = SECTION_PROBES[id];
      if (probe && !probe.test(text)) missing.push(id);
    }
  }

  /**
   * ---- 2.5) 场景与动作合句时不算缺场景 ----
   *
   * 编译器会把"站在海边"这类**带介词的场景短语**并进动作句
   * （"She is standing on the seaside."），此时 `sections.setting` 是空串，
   * 段落覆盖检查会误报"缺少场景"（实测：一段完整的
   * "一个女孩站在海边，柔和的侧逆光" 被判成缺场景）。
   *
   * ⚠️ 判定必须在**组装警告之前**做。早期实现是"先 push 再改写最后一条"，
   *    改写语句引用了上一段块的 `zh`（块级 const），于是**开这个分支就崩**
   *    （`ReferenceError: zh is not defined`）—— 只在"缺场景且正文里有介词短语"
   *    这一种组合下触发，比全崩更难发现。
   */
  const sceneInText = /\b(?:in|on|at|inside|outside|under|near|beside|behind|along|among)\s+(?:the|a|an)\b[^.]{0,40}\b(?:seaside|street|room|beach|caf[eé]|forest|city|park|garden|station|roof|rooftop|boat|bed|sofa|ground|stage|studio|river|lake|mountain|field|sky|night|rain|snow|dusk)\b/i.test(text);
  if (sceneInText) {
    const i = missing.indexOf('setting');
    if (i >= 0) missing.splice(i, 1);
  }

  if (missing.length) {
    const zh = { subject: '主体', setting: '场景', lighting: '光线' };
    warnings.push(
      `缺少${missing.map((m) => zh[m] ?? m).join('、')}的描述。`
      + '官方要求"整幅图的完整描述"：主体在做什么、在哪、光从哪来 —— 缺一项都会让模型自己猜。',
    );
  }

  /* ---- 3) 无信息量风格词（只看用户输入，不看画风预设自带的串） ---- */
  const vague = vagueHits(ctx.userText ?? text);
  if (vague.length) {
    warnings.push(
      `这些词模型无法据此做决定，写了等于没写：${vague.join('、')}。`
      + '换成**可观测的画法**，例如 flat cel shading / two-tone shadows / clean dark linework / 35mm photo。',
    );
  }

  /* ---- 4) 中文未翻译 ---- */
  //
  // 引号内的画面文字允许中文。⚠️ 必须同时剥**中文引号**：
  // 早期只剥 ASCII 双引号，`A small sign reads 「营业中」` 会被判成
  // "引号外仍有中文"（实测），而 expand.js 的 QUOTED_RE 明确支持「『“"。
  const QUOTED_ANY_RE = /[「『“"][^」』”"]*[」』”"]|"[^"]*"/g;
  const untranslated = (ctx.untranslated ?? []).filter(Boolean);
  if (untranslated.length) {
    warnings.push(
      `有中文未能翻译成英文并原样保留：${untranslated.slice(0, 6).join('、')}`
      + `${untranslated.length > 6 ? ` 等 ${untranslated.length} 段` : ''}。`
      + '模型要求英文描述，中文片段遵循度会明显下降 —— 建议改写成英文，或补进词典。',
    );
  } else if (CJK_RE.test(text.replace(QUOTED_ANY_RE, ''))) {
    // 引号内是画面文字，允许中文；引号外的中文是问题
    warnings.push('提示词里仍有引号外的中文。官方要求英文描述，中文只应出现在「画面文字」的引号内。');
  }

  /* ---- 5) 文字声明 ---- */
  //
  // ⚠️ 用户明确说「不要文字」时不能再报"没给具体文字内容" ——
  //    那是相反的诉求。早期实现在 "一张海报，画面里不要出现任何文字" 上
  //    同时报了这条提示，用户照着补一段文字进去，等于被自己踩坑。
  const wantsText = Boolean(ctx.wantsText)
    || (TEXT_MENTION_RE.test(text) && !NEGATED_TEXT_RE.test(text));
  const hasLettering = Boolean(ctx.hasLettering) || /lettering|the text "|reads "/i.test(text);
  if (wantsText && !hasLettering) {
    warnings.push(
      '提到了画面上的文字，但没有给出具体的文字内容。'
      + '请把要出现的字**逐字写进引号**并说明位置（例：the words "OPEN LATE" on a chalkboard by the door），'
      + '否则模型会自己编一串乱码。',
    );
  }

  /* ---- 6) 风格与反 3D ---- */
  // anti3dApplied === null 表示该画风不需要反 3D（写实类），不算问题
  if (ctx.styleId && ctx.styleId !== 'none' && ctx.anti3dApplied === false) {
    warnings.push(
      `画风 ${ctx.styleId} 属于 2D 类，但没有注入反 3D 约束。`
      + 'H3-Image 的底座在 2D 题材上天然偏 3D，不加约束容易出塑料感与 PBR 混血。',
    );
  }

  /* ---- 7) 结构提示（只给一次，避免刷屏） ---- */
  //
  // ⚠️ 早期实现比较的是 `SECTION_ORDER.filter(...)` 与它自己的子序列，
  //    两者恒等 → 这条检查**永远不会触发**（死代码）。真正要查的是
  //    "各段在最终文本里首次出现的位置是否与官方顺序一致"。
  if (sections) {
    const order = SECTION_ORDER.filter((id) => String(sections[id] ?? '').trim());
    const positions = order.map((id) => ({ id, at: text.toLowerCase().indexOf(String(sections[id]).trim().slice(0, 24).toLowerCase()) }));
    const located = positions.filter((p) => p.at >= 0);
    const sorted = [...located].sort((a, b) => a.at - b.at).map((p) => p.id);
    if (sorted.length > 1 && sorted.join('>') !== located.map((p) => p.id).join('>')) {
      warnings.push('段落顺序与官方推荐不一致（用途→布局→主体→动作→场景→光线→相机→质感→文字）。');
    }
  }

  return warnings;
}

/**
 * 判断一段文本是否"已经是完整的英文长描述"。
 * 是的话编译器只做 lint 与反 3D 注入，**不重写** —— 避免覆盖用户已经定好的细节。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeFullDescription(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  // 引号内的画面文字不算中文内容（必须与 lint 用同一套引号，含「」“”）
  const outsideQuotes = s.replace(/[「『“"][^」』”"]*[」』”"]|"[^"]*"/g, ' ');
  const cjk = (outsideQuotes.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (cjk > Math.max(2, outsideQuotes.length * 0.02)) return false;
  const words = outsideQuotes.split(/\s+/).filter(Boolean);
  return words.length >= 40;
}
