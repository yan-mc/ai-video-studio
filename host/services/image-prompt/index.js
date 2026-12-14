/**
 * 图像侧提示词编译器 —— 门面。
 *
 * ============================================================================
 * 它解决的问题
 * ============================================================================
 *
 * H3-Image 官方两个模板在采样器前都有一个 prompt expander（PE，Qwen3.8-27B），
 * 默认开启，把一句简短需求改写成详细英文描述。**我们的工作流里没有这一步**。
 *
 * 没有 PE 意味着：用户写一句"画画一个在海边的女孩"，模型只能照字面理解，
 * 缺场景细节、缺光线、缺质感 —— 出图平庸。官方模板之所以随便一句就能出好图，
 * 一半功劳在 PE 上。
 *
 * 这个模块就是补上这一环，用**规则 + 词典 + 模板**（不调外部模型）：
 *   · 中文 → 完整英文描述（按官方八段顺序）
 *   · 自动补画风约束（含 2D 反 3D 化）
 *   · 自动补画风锚的提示词片段
 *   · lint 提示缺什么
 *
 * ============================================================================
 * 两种输入路径
 * ============================================================================
 *
 *   ① 用户写的是短需求 / 中文 → 走 expand 展开
 *   ② 用户写的是**已完整的英文长描述** → 只做 lint + 反 3D 注入，**不重写**
 *      （重写只会覆盖他已经定好的细节，官方实测 PE 也会犯这个错）
 *
 * @module services/image-prompt
 */
import { expandToSections } from './expand.js';
import { lintImagePrompt, looksLikeFullDescription } from './lint.js';
import { anti3dClause, applyAnti3d, anti3dCatalog } from './anti3d.js';
import { styleAnchorClause, styleAnchorAdvice, referencedPictures } from './style-anchor.js';
import {
  IMAGE_PROMPT_MAX_CHARS, SECTION_ORDER, SECTIONS, ANCHOR_MODES, ANCHOR_STRENGTHS,
  NO_TEXT_SENTENCE, noTextSentence, STYLE_NONE, TEXT_MENTION_RE, NEGATED_TEXT_RE,
  MAX_PICTURES,
} from './spec.js';
import { STYLE_PRESETS } from '../../bridge/prompt/styles.js';

/**
 * 清洗最终文本：去 Markdown 记号、压空白。
 *
 * ⚠️ 规则必须与 `h3-image.js` 的 `normalizeImagePrompt` **逐条一致**，
 *    否则"编译器报的字符数 / lint 的判定 / 路由层最终校验"会是三个数。
 *    实测曾经不一致：编译器没剥 `![x](长路径.png)`，lint 报超长（提示会被 400 拒绝），
 *    而路由剥掉图片后其实没超；反过来中文 3430 字符（前端全绿）编译后 5516
 *    被 400 拒。现在两边都剥 Markdown，同一口径。
 *    长度仍**不做**断言（拒绝统一在路由层）。
 */
function sanitize(text) {
  return String(text ?? '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '- ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 取画风预设（含 none） */
function resolveStyle(styleId) {
  const id = String(styleId ?? STYLE_NONE);
  if (!id || id === STYLE_NONE) return null;
  return STYLE_PRESETS.find((s) => s.id === id) ?? null;
}

/** 段落拼成最终文本（按官方顺序） */
function joinSections(sections) {
  return SECTION_ORDER
    .map((id) => String(sections[id] ?? '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 段落拼接前的补充清洗：去掉"不要出现任何文字"这类**否定文字要求**的子句。
 *
 * 它们不是画面内容，留在正文里会变成 "The main subject is a 不要出现任何文字."，
 * 既污染主体段，又让"未翻译中文"告警刷屏（实测）。语义由无文字声明承担。
 */
function stripNegatedTextClauses(text) {
  return String(text ?? '')
    .split(/([，。；,.;\n]+)/)
    .filter((seg) => !NEGATED_TEXT_RE.test(seg))
    .join('')
    .replace(/^[，。；,.;\s]+/, '')
    .trim();
}

/**
 * 编译一次图像提示词。
 *
 * @param {object} input
 * @param {string} [input.text]        短需求 / 中文原文（会展开）
 * @param {string} [input.rawPrompt]   用户直接写的完整提示词（完整英文时不重写）
 * @param {string} [input.styleId]     画风 id（STYLE_PRESETS 的 id 或 'none'）
 * @param {object} [input.styleAnchor] `{ index, mode, strength }` 画风锚
 * @param {string} [input.aspect]      '3:4' / '16:9' …
 * @param {string|string[]} [input.lettering] 画面文字（逐字进引号）
 * @param {string[]} [input.negativeHints] 要避免的东西（图像侧合法，会并进正面提示词）
 * @param {boolean} [input.noText]     显式声明画面无文字
 * @param {object} [opts]
 * @returns {{
 *   prompt: string,
 *   warnings: string[],
 *   sections: Record<string,string>,
 *   styleId: string,
 *   usedAnchor: boolean,
 *   usedRaw: boolean,
 *   untranslated: string[],
 *   chars: number,
 *   anti3dApplied: boolean,
 * }}
 */
export function compileImagePrompt(input = {}, opts = {}) {
  const styleId = String(input.styleId ?? STYLE_NONE);
  const style = resolveStyle(styleId);
  const rawPrompt = String(input.rawPrompt ?? '').trim();
  const shortText = String(input.text ?? '').trim();

  const warnings = [];
  const usedRaw = Boolean(rawPrompt) && looksLikeFullDescription(rawPrompt);

  /**
   * `lettering: []` 与「没给 lettering」必须同义。
   *
   * `Boolean([])` 是 `true` —— 早期实现用 `Boolean(input.lettering)` 判断
   * "要不要声明无文字"，空数组因此走了"用户给了字"的分支，结果
   * **既不说有字、也不说无字**（实测），lint 还反过来报"提到文字但没给内容"。
   */
  const letteringList = (Array.isArray(input.lettering) ? input.lettering : [input.lettering])
    .map((x) => String(x ?? '').trim())
    .filter(Boolean);
  const wantsText = letteringList.length > 0;

  let sections = {};
  let untranslated = [];
  let baseText = '';

  if (usedRaw) {
    /* ---- 路径 ②：已完整的英文描述，不重写 ---- */
    baseText = rawPrompt;
  } else {
    /* ---- 路径 ①：展开 ---- */
    const source = stripNegatedTextClauses([shortText, rawPrompt].filter(Boolean).join('，'));
    const expanded = expandToSections(source, {
      aspect: input.aspect,
      lettering: letteringList,
    });
    sections = expanded.sections;
    untranslated = expanded.untranslated;
    for (const n of (expanded.notes ?? [])) warnings.push(n);
    baseText = joinSections(sections);
  }

  /*
   * ---- 画风预设串 ----
   *
   * ⚠️ 这一段对**两条路径都执行**。早期实现把它写在 else 分支里，
   *    于是「用户直接给完整英文描述 + 选吉卜力」时画风**完全没进文本**，
   *    返回里却仍报 styleId=ghibli（实测）—— 用户以为选了画风，实际没选。
   *
   * 同时处理一个真实冲突：6 个画风预设自带 `NO subtitles, NO on-screen text.`，
   * 而用户这次**明确要画面文字**时，两条指令互相打脸（实测同时出现在最终文本里）。
   * 给字时把画风串里的文字禁令剔掉，反过来（不给字）保留禁令、由无文字声明兜底。
   */
  let styleTail = style ? String(style.en ?? '') : '';
  if (styleTail && wantsText) {
    styleTail = styleTail
      .split(/(?<=\.)\s+/)
      .filter((s2) => !/\bNO\s+subtitles\b|\bNO\s+on-screen text\b/i.test(s2))
      .join(' ');
  }
  if (styleTail) {
    if (usedRaw) baseText = `${baseText} ${styleTail}`.trim();
    else sections.texture = [sections.texture, styleTail].filter(Boolean).join(' ');
  }

  /*
   * 用户显式给了 lettering 时，把「文字段」写进正文。
   *
   * ⚠️ 早期实现靠 `expandToSections(opts.lettering)` 间接写入，而那条路
   *    只在展开路径有效；raw 路径（用户直接给完整英文描述）里 lettering
   *    被**完全丢弃**（实测 `hasLettering:false`，模型自己编乱码）。
   *    两条路径都必须吃这个字段，所以在这里统一补。
   */
  if (wantsText) {
    const list = letteringList;
    const sentence = list.length === 1
      ? `The only lettering in the image is the text "${list[0]}", set clearly and spelled exactly as written.`
      : `The lettering in the image reads ${list.map((t) => `"${t}"`).join(', ')}, each set clearly and spelled exactly as written.`;
    if (usedRaw) baseText = `${baseText} ${sentence}`.trim();
    else if (!sections.lettering || !sections.lettering.includes(list[0])) {
      sections.lettering = sentence;
      baseText = joinSections(sections);
    }
  }

  /* ---- 负面要求（图像侧合法：并进正面提示词） ---- */
  const hints = (Array.isArray(input.negativeHints) ? input.negativeHints : [])
    .map((h) => String(h ?? '').trim())
    .filter(Boolean);
  if (hints.length) {
    const sentence = `Avoid the following in the image: ${hints.join('; ')}.`;
    if (usedRaw) baseText = `${baseText} ${sentence}`.trim();
    else sections.texture = [sections.texture, sentence].filter(Boolean).join(' ');
  }

  if (!usedRaw) baseText = joinSections(sections);

  /*
   * ---- 文字段 ----
   *
   * `lettering` 与非 `lettering` 必须**二选一**，不能并存。曾经两者并存时
   * 一边写"周围招牌的霓虹"、一边写"画面无任何文字"，模型照字面画出
   * 一块带乱码的招牌 —— 自相矛盾的指令比缺指令更糟。
   *
   * ⚠️ 还要区分"提到文字"与"明确不要文字"：
   *    "一张海报，画面里不要出现任何文字" 命中 `TEXT_MENTION_RE`（含"文字"），
   *    早期实现因此把刚生成的**无文字声明清空**，同时主体段留下
   *    "The main subject is a 不要出现任何文字." → 海报 + 零压制 = 必出乱码招牌（实测）。
   *    现在否定语境直接跳过这条清空逻辑。
   */
  if (!usedRaw) {
    if (!wantsText && input.noText !== false) {
      const textProne = /neon|sign|poster|banner|board|screen|label|newspaper|book cover|霓虹|招牌|海报|黑板|标签|屏幕|报纸/i
        .test(`${shortText} ${rawPrompt} ${joinSections(sections)}`);
      sections.lettering = noTextSentence(textProne);
    }
    const userTextAll = `${shortText} ${rawPrompt}`;
    const negatesText = NEGATED_TEXT_RE.test(userTextAll);
    if (!wantsText && !negatesText && TEXT_MENTION_RE.test(userTextAll)) {
      sections.lettering = '';
    }
    baseText = joinSections(sections);
  } else if (!wantsText && input.noText !== false && !NEGATED_TEXT_RE.test(`${shortText} ${rawPrompt}`)) {
    // raw 路径也补无文字声明：一段完整英文描述里通常不会主动写它，
    // 不补就会出现"画面里出现了乱码招牌而提示词毫无约束"。
    sections.lettering = noTextSentence(false);
    baseText = `${baseText} ${sections.lettering}`.trim();
  }

  /* ---- 画风锚 ---- */
  let usedAnchor = false;
  const anchorIndex = Number(input.styleAnchor?.index);
  if (input.styleAnchor && Number.isFinite(anchorIndex)) {
    if (anchorIndex < 1 || anchorIndex > MAX_PICTURES) {
      warnings.push(
        `画风锚编号 <Picture ${anchorIndex}> 超出范围（1–${MAX_PICTURES}），本次未注入画风锚约束。`,
      );
    } else {
      const clause = styleAnchorClause({
        anchorIndex,
        mode: input.styleAnchor.mode,
        strength: input.styleAnchor.strength,
        // 本项目统一接 VAE，按像素级强约束措辞
        vae: input.styleAnchor.vae !== false,
      });
      if (clause) {
        // 锚说明放在最前：模型对开头的约束响应最强
        baseText = `${clause} ${baseText}`.trim();
        usedAnchor = true;
      }
    }
  }

  /* ---- 画风 id 写错时必须明说 ---- */
  //
  // 早期实现 `resolveStyle` 返回 null 后既不告警也不回退：用户传
  // `ghiblii` 时既没有画风串、`anti3dApplied` 还是 null（= "写实类不需要"），
  // 看上去一切正常，实际画风完全没生效（实测）。
  if (styleId && styleId !== STYLE_NONE && !style) {
    warnings.push(
      `画风 id「${styleId}」不存在（可用：${STYLE_PRESETS.map((s) => s.id).join(' / ')}），`
      + '本次按「不指定画风」处理。',
    );
  }

  /* ---- 反 3D（2D 画风） ---- */
  //
  // `satisfied` 回填"约束是否已具备"——它包含**画风预设自带**的反 3D 声明
  // （例如 ghibli 的 en 里已经有 "NOT 3D"）。只看"我们有没有追加"会误报
  // 「2D 画风但没注入反 3D」，而那其实已经满足了。
  const anti3dState = { satisfied: false };
  const withAnti3d = applyAnti3d(baseText, styleId, anti3dState);
  // applyAnti3d 的 satisfied 表示"追加前就已具备"；追加之后一定具备（或本就不需要）
  const anti3dSatisfied = anti3dState.satisfied === null
    ? null                                   // 写实类画风：不需要，也不算问题
    : Boolean(anti3dState.satisfied) || withAnti3d !== baseText;

  const prompt = sanitize(withAnti3d);

  /* ---- lint ---- */
  const finalSections = usedRaw
    ? { ...sections, raw: prompt }
    : { ...sections, texture: sections.texture ?? '' };
  const lintCtx = {
    /** 只把用户自己写的部分交给"无信息量风格词"检查：画风预设自带的词不算用户写的 */
    userText: `${shortText} ${rawPrompt}`.trim(),
    sections: usedRaw ? null : finalSections,
    untranslated,
    /**
     * `wantsText` 的判据是"用户真的给了字"，不是"文字段非空"：
     * 无文字声明（`noTextSentence`）本身就是个非空段，用它反推
     * 会得出"用户要文字"的相反结论。否定语境也一并排除。
     */
    wantsText: wantsText || (!usedRaw && NEGATED_TEXT_RE.test(`${shortText} ${rawPrompt}`)),
    hasLettering: Boolean(sections.lettering),
    styleId: style ? styleId : STYLE_NONE,
    anti3dApplied: anti3dSatisfied,
  };
  warnings.push(...lintImagePrompt(prompt, lintCtx));

  // 画风锚编号没被引用时提醒（模型不知道要借哪张）
  if (usedAnchor) {
    const refs = referencedPictures(prompt);
    const idx = Number(input.styleAnchor.index);
    if (!refs.includes(idx)) {
      warnings.push(`画风锚编号 <Picture ${idx}> 未在提示词中出现，模型可能不知道该借哪张。`);
    }
  }

  return {
    prompt,
    warnings,
    sections: usedRaw ? { raw: prompt } : sections,
    styleId,
    usedAnchor,
    usedRaw,
    untranslated,
    chars: prompt.length,
    anti3dApplied: anti3dSatisfied,
  };
}

/**
 * 供 `/image/meta` 用的元信息。
 * @returns {object}
 */
export function imagePromptMeta() {
  const styles = STYLE_PRESETS.map((s) => ({
    id: s.id,
    name: s.name,
    category: s.category,
    changesAppearance: s.changesAppearance,
  }));

  return {
    maxChars: IMAGE_PROMPT_MAX_CHARS,
    sections: SECTIONS,
    sectionOrder: SECTION_ORDER,
    styles: [{ id: STYLE_NONE, name: '不指定画风', category: '—' }, ...styles],
    anti3d: anti3dCatalog(),
    anchor: {
      modes: ANCHOR_MODES,
      strengths: ANCHOR_STRENGTHS,
      advice: styleAnchorAdvice(),
      maxAnchors: 2,
    },
    /** 中文能否直接提交：能，但会先被编译成英文描述 */
    acceptsChinese: true,
    note: '本地没有 prompt expander（官方模板有），所以中文/短需求由本编译器展开成完整英文描述。'
      + '已是完整英文长描述时不会重写，只做 lint 与画风约束注入。',
  };
}

export { STYLE_PRESETS };
