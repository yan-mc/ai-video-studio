/**
 * 设置页 —— 后端配置（模型与接口 / 生成默认值）+ 外观 + 关于。
 *
 * 注意：host/config.js 的 WRITABLE_CONFIG_KEYS 是白名单，只有其中的键能落盘；
 * 这里只渲染白名单内的键，避免"改了但没存住"的错觉。
 */
import { useEffect, useState } from 'react';

import { describeError, ensureToken } from '../api/client';
import { ToolboxPanel } from './ToolboxPage';
import type { AccelPlan, BackendId, ImageSourceConfig } from '../api/types';
import { BACKEND_LABELS } from '../api/types';
import { useProjectStore, useUiStore } from '../store';
import {
  Alert,
  Badge,
  Button,
  Field,
  Icon,
  Input,
  KeyValue,
  Loading,
  Page,
  Panel,
  Select,
  Tabs,
  useT,
} from '../ui';
import { useTheme } from '../ui/theme';
import { useToast } from '../ui/Toast';


/** 后端下拉选项 —— 唯一来源是 api/types 的 BACKEND_LABELS，避免与 host 枚举漂移 */
const BACKEND_OPTIONS = BACKEND_LABELS.map((b) => ({ value: b.value, label: b.label }));

type Section = 'backend' | 'imageSources' | 'defaults' | 'promptLib' | 'appearance' | 'tools' | 'pricing' | 'shortcuts' | 'logs' | 'about';

/**
 * 图像 AI 源的**表单定义**（与后端 registry 的 configKeys 一一对应）。
 *
 * ⚠️ 前端刻意**不**从 `/image/meta` 动态生成表单：那是"页面挂载必调的接口"，
 *    为了设置页去请求它会把两件事绑在一起；而源的数量极少、字段极稳。
 *    真正决定"哪些键能落盘"的是后端 `sanitizeImageSources`，
 *    前端这些字段只是**协作约束**（写错也只会被后端丢掉，不会写坏配置）。
 */
const IMAGE_SOURCE_FORMS: ReadonlyArray<{
  id: string;
  label: string;
  hint: string;
  docs: string;
  needsKey: boolean;
  keyPlaceholder: string;
  baseUrl: string;
  models: Array<{ id: string; label: string }>;
  extra?: 'watermark' | 'sendRefs';
}> = [
  {
    id: 'seedream',
    label: 'Seedream（火山方舟 / Ark）',
    hint: '中文提示词友好、支持 14 张参考图与组图。控制台开通模型后复制 Model ID 或 Endpoint ID。',
    docs: 'https://www.volcengine.com/docs/4/1336270',
    needsKey: true,
    keyPlaceholder: 'ARK_API_KEY',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    models: [
      { id: 'doubao-seedream-4-0-250828', label: 'Seedream 4.0' },
      { id: 'doubao-seedream-4-5-251128', label: 'Seedream 4.5' },
      { id: 'doubao-seedream-5-0-260128', label: 'Seedream 5.0' },
    ],
    extra: 'watermark',
  },
  {
    id: 'nano-banana',
    label: 'Nano Banana（Google Gemini）',
    hint: '文字渲染与编辑强，1K/2K/4K + 宽高比枚举。没有负面提示词通道。',
    docs: 'https://ai.google.dev/gemini-api/docs/image-generation',
    needsKey: true,
    keyPlaceholder: 'GEMINI_API_KEY',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: [
      { id: 'gemini-2.5-flash-image', label: 'Nano Banana（2.5 Flash Image）' },
      { id: 'gemini-3.1-flash-lite-image', label: 'Nano Banana 2 Lite' },
      { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2' },
      { id: 'gemini-3-pro-image', label: 'Nano Banana Pro' },
      { id: 'gemini-nano-banana-3', label: 'Nano Banana 3' },
    ],
  },
  {
    id: 'openai-image',
    label: 'OpenAI 兼容图像 API（任意）',
    hint: '任意 OpenAI 兼容网关 / 中转站 / 本地服务。参考图能力因网关而异，被 400 拒会自动回退为纯文本。',
    docs: 'https://platform.openai.com/docs/api-reference/images',
    needsKey: true,
    keyPlaceholder: 'sk-...',
    baseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-image-1', label: 'OpenAI gpt-image-1' },
      { id: 'dall-e-3', label: 'OpenAI DALL·E 3' },
      { id: 'flux-1.1-pro', label: 'Flux 1.1 Pro' },
    ],
    extra: 'sendRefs',
  },
];

export function SettingsPage() {
  const t = useT();
  const toast = useToast();

  const config = useProjectStore((s) => s.config);
  const configError = useProjectStore((s) => s.configError);
  const loadConfig = useProjectStore((s) => s.loadConfig);
  const saveConfig = useProjectStore((s) => s.saveConfig);
  const health = useUiStore((s) => s.health);
  const refreshHealth = useUiStore((s) => s.refreshHealth);
  const profileOptions = useProjectStore((s) => s.profileOptions);

  const { theme, accent, density, setTheme, setAccent, setDensity } = useTheme();

  const [section, setSection] = useState<Section>('backend');
  const [draft, setDraft] = useState<Record<string, string | number | boolean>>({});
  /**
   * 图像 AI 源的草稿（独立于 `draft`：它是**嵌套对象**，
   * 混进扁平 draft 会让 `set(key, value)` 那套写法失效）。
   */
  const [srcDraft, setSrcDraft] = useState<Record<string, ImageSourceConfig>>({});
  const [busy, setBusy] = useState(false);
  const [savedAt, setSavedAt] = useState(0);
  /**
   * 写操作令牌是否可用。`null` = 还没试过（显示"未知"而不是"缺失"）。
   *
   * 为什么要单独一个 state：token 是懒加载的，而 `getCachedToken()` 是
   * 非响应式读取 —— 设置页首次渲染时必然为空，徽章会恒显示「未获取」。
   */
  const [tokenReady, setTokenReady] = useState<boolean | null>(null);

  useEffect(() => {
    void loadConfig();
    void refreshHealth();
    // 主动取一次令牌，让「写操作令牌」徽章反映真实状态
    void ensureToken()
      .then(() => setTokenReady(true))
      .catch(() => setTokenReady(false));
  }, [loadConfig, refreshHealth]);

  // 配置到手后初始化草稿（只在首次/刷新后同步）
  useEffect(() => {
    if (!config) return;
    setDraft({
      comfyUrl: config.comfyUrl ?? '',
      comfyInputDir: config.comfyInputDir ?? '',
      defaultBackend: config.defaultBackend ?? 'h3-local',
      defaultProfile: config.defaultProfile ?? 'P12-draft',
      maxConcurrentLocal: config.maxConcurrentLocal ?? 1,
      accelPlan: config.accelPlan ?? 'dmad8',
      imageSourceId: config.imageSourceId ?? 'h3-image',
    });
    /**
     * 源草稿：`apiKey` 回显是 `***`，这里**照抄** `***` 而不是清空。
     * 清空会让"只改模型名"的操作顺手把 Key 删掉（后端把空串当"清空"）。
     */
    const srcs: Record<string, ImageSourceConfig> = {};
    for (const form of IMAGE_SOURCE_FORMS) {
      const cur = config.imageSources?.[form.id] ?? {};
      srcs[form.id] = {
        apiKey: cur.apiKey ?? '',
        baseUrl: cur.baseUrl ?? form.baseUrl,
        model: cur.model ?? form.models[0]?.id ?? '',
        timeoutSec: cur.timeoutSec ?? 180,
        sizeOverride: cur.sizeOverride ?? '',
        watermark: cur.watermark === true,
        sendRefs: cur.sendRefs !== false,
        note: cur.note ?? '',
      };
    }
    setSrcDraft(srcs);
  }, [config]);

  /* 加速方案：选项来自后端 /health（单一真源），前端不硬编码 */
  const accelPlans: AccelPlan[] = health?.accel?.plans ?? [];
  const accelCurrent = health?.accel?.current;
  const accelHint = (() => {
    const activeId = String(draft['accelPlan'] ?? accelCurrent ?? 'dmad8');
    const p = accelPlans.find((x) => x.id === activeId);
    if (!p) return '';
    const shiftText = p.shift ? ` · shift ${p.shift.video}` : '';
    return `${p.hint}（${p.steps} 步 · ${p.sampler} + ${p.scheduler}${shiftText}）`;
  })();

  async function handleSave() {
    setBusy(true);
    try {
      const patch: Record<string, unknown> = {
        comfyUrl: String(draft['comfyUrl'] ?? ''),
        comfyInputDir: String(draft['comfyInputDir'] ?? ''),
        defaultBackend: String(draft['defaultBackend'] ?? 'h3-local') as BackendId,
        defaultProfile: String(draft['defaultProfile'] ?? 'P12-draft'),
        maxConcurrentLocal: Number(draft['maxConcurrentLocal']) || 1,
        accelPlan: String(draft['accelPlan'] ?? 'dmad8'),
        theme,
        accent,
        imageSourceId: String(draft['imageSourceId'] ?? 'h3-image'),
        /**
         * 源配置只提交**该源允许的键**（后端 sanitizeImageSources 还会再过滤一次）。
         * `apiKey === '***'` 表示"保持不变"，由后端保留原值。
         */
        imageSources: Object.fromEntries(IMAGE_SOURCE_FORMS.map((form) => {
          const s = srcDraft[form.id] ?? {};
          return [form.id, {
            apiKey: String(s.apiKey ?? ''),
            baseUrl: String(s.baseUrl ?? ''),
            model: String(s.model ?? ''),
            timeoutSec: Number(s.timeoutSec) || 180,
            ...(String(s.sizeOverride ?? '').trim() ? { sizeOverride: String(s.sizeOverride).trim() } : {}),
            watermark: s.watermark === true,
            ...(form.extra === 'sendRefs' ? { sendRefs: s.sendRefs !== false } : {}),
            ...(String(s.note ?? '').trim() ? { note: String(s.note).trim() } : {}),
          }];
        })),
      };
      await saveConfig(patch);
      setSavedAt(Date.now());
      toast.ok(t('settings.configSaved'));
      void refreshHealth();
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  const set = (key: string, value: string | number | boolean) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const profiles = profileOptions();

  return (
    <Page
      title={t('settings.title')}
      subtitle={t('settings.subtitle')}
      actions={
        <>
          <Tabs<Section>
            items={[
              { value: 'backend', label: '后端与模型' },
              { value: 'imageSources', label: '图像 AI 源' },
              { value: 'defaults', label: 'AI 默认参数' },
              { value: 'promptLib', label: '提示词库' },
              { value: 'appearance', label: '外观' },
              { value: 'tools', label: '工具' },
              { value: 'pricing', label: '价格说明' },
              { value: 'shortcuts', label: '快捷键' },
              { value: 'logs', label: '运行日志' },
              { value: 'about', label: '关于' },
            ]}
            value={section}
            onChange={setSection}
            ariaLabel={t('settings.title')}
          />
          <Button
            variant="primary"
            loading={busy}
            icon={<Icon name="check" size={15} />}
            onClick={() => void handleSave()}
          >
            {t('settings.saveConfig')}
          </Button>
        </>
      }
    >
      {section === 'backend' ? (
        configError ? (
          <Alert tone="danger">{`${t('settings.configLoadFailed')} · ${configError}`}</Alert>
        ) : !config ? (
          <Loading text={t('app.loading')} />
        ) : (
          <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 880 }}>
            {savedAt > 0 ? <Alert tone="ok">{t('settings.configSaved')}</Alert> : null}

            <Panel title={t('settings.sectionModel')}>
              <div className="jz-col" style={{ gap: 'var(--jz-sp-3)' }}>
                <Field label={t('settings.comfyUrl')} hint={`${t('settings.comfyUrlHint')} · ${config.comfyUrl ?? ''}`}>
                  <Input
                    value={String(draft['comfyUrl'] ?? '')}
                    onChange={(e) => set('comfyUrl', e.target.value)}
                    mono
                    placeholder="http://127.0.0.1:8488"
                  />
                </Field>
                <Field label={t('settings.comfyInputDir')}>
                  <Input
                    value={String(draft['comfyInputDir'] ?? '')}
                    onChange={(e) => set('comfyInputDir', e.target.value)}
                    mono
                    placeholder="留空表示不额外指定"
                  />
                </Field>
              </div>
            </Panel>

            <Panel title={t('settings.sectionDefaults')}>
              <div className="jz-grid-3">
                <Field label={t('settings.defaultBackend')}>
                  <Select<string>
                    value={String(draft['defaultBackend'] ?? 'h3-local')}
                    onChange={(v) => set('defaultBackend', v)}
                    options={BACKEND_OPTIONS}
                  />
                </Field>
                <Field label={t('settings.defaultProfile')}>
                  <Select<string>
                    value={String(draft['defaultProfile'] ?? 'P12-draft')}
                    onChange={(v) => set('defaultProfile', v)}
                    options={
                      profiles.length ? profiles : [{ value: 'P12-draft', label: 'P12-draft' }]
                    }
                  />
                </Field>
                <Field label={t('settings.maxConcurrentLocal')}>
                  <Input
                    type="number"
                    min={1}
                    max={8}
                    value={Number(draft['maxConcurrentLocal'] ?? 1)}
                    onChange={(e) => set('maxConcurrentLocal', Number(e.target.value) || 1)}
                  />
                </Field>
              </div>

              {/*
                加速方案（蒸馏 LoRA）。
                选项由后端 /health 的 accel.plans 给出，前端不硬编码 ——
                以后加新方案不用改这里。
              */}
              <div style={{ marginTop: 'var(--jz-sp-3)' }}>
                <Field
                  label="加速方案"
                  hint={accelHint}
                >
                  <Select<string>
                    value={String(draft['accelPlan'] ?? accelCurrent ?? 'dmad8')}
                    onChange={(v) => set('accelPlan', v)}
                    options={
                      accelPlans.length
                        ? accelPlans.map((p) => ({ value: p.id, label: p.label }))
                        : [{ value: 'dmad8', label: 'DMAD 8步（推荐）' }]
                    }
                  />
                </Field>
                {accelPlans.length > 0 ? (
                  <div className="jz-row" style={{ gap: 'var(--jz-sp-2)', flexWrap: 'wrap', marginTop: 8 }}>
                    {accelPlans.map((p) => (
                      <Badge
                        key={p.id}
                        tone={p.id === String(draft['accelPlan'] ?? accelCurrent) ? 'ok' : 'default'}
                      >
                        {`${p.label}：${p.steps} 步 · ${p.sampler}${p.shift ? ` · shift ${p.shift.video}` : ''}`}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>

            </Panel>

            <Panel title={t('settings.health')} tight>
              <KeyValue
                rows={[
                  {
                    key: t('settings.healthH3'),
                    value: (
                      <Badge tone={health?.h3?.ok ? 'ok' : health ? 'danger' : 'default'}>
                        {health?.h3?.ok ? t('app.ready') : health ? t('app.offline') : t('app.unknown')}
                      </Badge>
                    ),
                  },
                  {
                    key: t('settings.healthBlender'),
                    value: (
                      <Badge tone={health?.blender?.ok ? 'ok' : 'default'}>
                        {health?.blender?.ok ? t('app.ready') : t('app.offline')}
                      </Badge>
                    ),
                  },
                  {
                    key: t('settings.tokenStatus'),
                    value: (
                      <span className="jz-row">
                        {/*
                          ⚠️ 这里以前直接 `getCachedToken()` —— 它是**非响应式**的读：
                          token 是懒加载的（第一次写操作才去取），所以设置页打开时
                          缓存为空 → 恒显示「未获取」，而且就算后来取到了，
                          组件也不会重渲染，徽章永远不更新。
                          用户看到「写操作令牌 未获取」会以为配置坏了。

                          现在改成主动 ensureToken() 并在 state 里跟住结果。
                        */}
                        <Badge tone={tokenReady === null ? 'default' : tokenReady ? 'ok' : 'danger'}>
                          {tokenReady === null
                            ? t('app.unknown')
                            : tokenReady ? t('settings.tokenReady') : t('settings.tokenMissing')}
                        </Badge>
                      </span>
                    ),
                  },
                ]}
              />
            </Panel>
          </div>
        )
      ) : section === 'imageSources' ? (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 920 }}>
          {savedAt > 0 ? <Alert tone="ok">{t('settings.configSaved')}</Alert> : null}
          <Alert tone="info">
            图像页可以在「本机 H3-Image」与这些<b>外接 API</b> 之间切换。
            填写后点右上角「保存配置」即生效，<b>不需要重启</b>。
            <div style={{ marginTop: 4 }} className="jz-xs">
              ⚠️ 外接源不支持 LoRA 与局部重绘；API Key 读回来永远是 <code className="jz-mono">***</code>，
              保存时保持 <code className="jz-mono">***</code> 即"不修改"，清空输入框即"删除"。
              <b>本插件不替你做任何请求重试或代理</b>，请求直达你填的端点。
            </div>
          </Alert>

          <Panel title="默认源" tight>
            <Field label="新建出图任务时默认用哪个源" hint="图像页打开时会选中它">
              <Select<string>
                value={String(draft['imageSourceId'] ?? 'h3-image')}
                onChange={(v) => set('imageSourceId', v)}
                options={[
                  { value: 'h3-image', label: '本机 H3-Image（免费，支持 LoRA / 局部重绘）' },
                  ...IMAGE_SOURCE_FORMS.map((f) => ({ value: f.id, label: f.label })),
                ]}
              />
            </Field>
          </Panel>

          {IMAGE_SOURCE_FORMS.map((form) => {
            const s = srcDraft[form.id] ?? {};
            const setSrc = (k: keyof ImageSourceConfig, v: string | number | boolean) =>
              setSrcDraft((prev) => ({ ...prev, [form.id]: { ...prev[form.id], [k]: v } }));
            const configured = Boolean(s.apiKey && s.apiKey !== '***');
            return (
              <Panel
                key={form.id}
                title={
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {form.label}
                    <Badge tone={configured ? 'ok' : 'default'}>{configured ? '已配置' : '未配置'}</Badge>
                  </span>
                }
              >
                <div className="jz-col" style={{ gap: 'var(--jz-sp-3)' }}>
                  <div className="jz-xs jz-muted">{form.hint}</div>
                  <div className="jz-grid-3" style={{ gap: 'var(--jz-sp-3)' }}>
                    <Field label="API Key" hint="读回来是 ***，保持不变即不修改">
                      <Input
                        value={String(s.apiKey ?? '')}
                        onChange={(e) => setSrc('apiKey', e.target.value)}
                        mono
                        type="password"
                        placeholder={form.keyPlaceholder}
                      />
                    </Field>
                    <Field label="模型 id">
                      <Input
                        value={String(s.model ?? '')}
                        onChange={(e) => setSrc('model', e.target.value)}
                        mono
                      />
                    </Field>
                    <Field label="单次超时（秒）">
                      <Input
                        value={String(s.timeoutSec ?? 180)}
                        onChange={(e) => setSrc('timeoutSec', Number(e.target.value) || 180)}
                        mono
                        placeholder="180"
                      />
                    </Field>
                  </div>

                  <Field label="端点 baseUrl" hint="自建网关/中转站改这里；改动会立即影响下一次请求">
                    <Input
                      value={String(s.baseUrl ?? '')}
                      onChange={(e) => setSrc('baseUrl', e.target.value)}
                      mono
                      placeholder={form.baseUrl}
                    />
                  </Field>

                  <div className="jz-row jz-wrap" style={{ gap: 6 }}>
                    {form.models.map((m) => (
                      <Button
                        key={m.id}
                        size="sm"
                        variant={String(s.model ?? '') === m.id ? 'primary' : 'default'}
                        onClick={() => setSrc('model', m.id)}
                      >
                        {m.label}
                      </Button>
                    ))}
                  </div>

                  <div className="jz-grid-3" style={{ gap: 'var(--jz-sp-3)' }}>
                    <Field
                      label="强制尺寸（可选）"
                      hint={form.id === 'nano-banana'
                        ? '例如 16:9 或 2K（该源用比例+档位）'
                        : '例如 2048x2048（留空 = 按图像页选的尺寸翻译）'}
                    >
                      <Input
                        value={String(s.sizeOverride ?? '')}
                        onChange={(e) => setSrc('sizeOverride', e.target.value)}
                        mono
                        placeholder={form.id === 'nano-banana' ? '16:9' : '2048x2048'}
                      />
                    </Field>
                    {form.extra === 'watermark' ? (
                      <Field label="加水印" hint="官方默认 true（右下角「AI 生成」），商用图建议关闭">
                        <Select<'on' | 'off'>
                          value={s.watermark ? 'on' : 'off'}
                          onChange={(v) => setSrc('watermark', v === 'on')}
                          options={[
                            { value: 'off', label: '不加（默认）' },
                            { value: 'on', label: '加「AI 生成」角标' },
                          ]}
                        />
                      </Field>
                    ) : null}
                    {form.extra === 'sendRefs' ? (
                      <Field label="发送参考图" hint="部分中转站不接受 image 字段；被 400 拒会自动回退">
                        <Select<'on' | 'off'>
                          value={s.sendRefs === false ? 'off' : 'on'}
                          onChange={(v) => setSrc('sendRefs', v === 'on')}
                          options={[
                            { value: 'on', label: '发送（支持图生图）' },
                            { value: 'off', label: '不发送（纯文本）' },
                          ]}
                        />
                      </Field>
                    ) : null}
                  </div>

                  <div className="jz-xs jz-muted">
                    官方文档：<a href={form.docs} target="_blank" rel="noreferrer">{form.docs}</a>
                  </div>
                </div>
              </Panel>
            );
          })}
        </div>
      ) : section === 'appearance' ? (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 640 }}>
          <Panel title={t('settings.sectionAppearance')}>
            <div className="jz-col" style={{ gap: 'var(--jz-sp-4)' }}>
              <Field label={t('settings.theme')}>
                <div className="jz-row" style={{ gap: 'var(--jz-sp-2)' }}>
                  <Button
                    variant={theme === 'inknight' ? 'primary' : 'default'}
                    icon={<Icon name="moon" size={15} />}
                    onClick={() => setTheme('inknight')}
                  >
                    {t('theme.inknight')}
                  </Button>
                  <Button
                    variant={theme === 'xuanpaper' ? 'primary' : 'default'}
                    icon={<Icon name="sun" size={15} />}
                    onClick={() => setTheme('xuanpaper')}
                  >
                    {t('theme.xuanpaper')}
                  </Button>
                </div>
              </Field>

              <Field label={t('settings.accent')}>
                <div className="jz-row jz-wrap" style={{ gap: 'var(--jz-sp-2)' }}>
                  {(
                    [
                      ['cinnabar', t('theme.accentCinnabar'), 'var(--jz-swatch-cinnabar)'],
                      ['indigo', t('theme.accentIndigo'), 'var(--jz-swatch-indigo)'],
                      ['gold', t('theme.accentGold'), 'var(--jz-swatch-gold)'],
                      ['pine', t('theme.accentPine'), 'var(--jz-swatch-pine)'],
                    ] as const
                  ).map(([id, label, color]) => (
                    <Button
                      key={id}
                      variant={accent === id ? 'primary' : 'default'}
                      size="sm"
                      onClick={() => setAccent(id)}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 11,
                          height: 11,
                          borderRadius: '50%',
                          background: color,
                          display: 'inline-block',
                        }}
                      />
                      {label}
                    </Button>
                  ))}
                </div>
              </Field>

              <Field label={t('theme.density')}>
                <div className="jz-row" style={{ gap: 'var(--jz-sp-2)' }}>
                  <Button
                    variant={density === 'comfort' ? 'primary' : 'default'}
                    size="sm"
                    onClick={() => setDensity('comfort')}
                  >
                    {t('theme.densityComfort')}
                  </Button>
                  <Button
                    variant={density === 'compact' ? 'primary' : 'default'}
                    size="sm"
                    onClick={() => setDensity('compact')}
                  >
                    {t('theme.densityCompact')}
                  </Button>
                </div>
              </Field>
            </div>
          </Panel>
        </div>
      ) : section === 'defaults' ? (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 720 }}>
          <Panel title="AI 默认参数">
            <div className="jz-col" style={{ gap: 'var(--jz-sp-3)' }}>
              <div className="jz-sm jz-muted">新建 AI 节点时使用的默认值</div>
              <Field label="默认后端">
                <Select<string>
                  value={String(draft['defaultBackend'] ?? 'h3-local')}
                  onChange={(v) => set('defaultBackend', v)}
                  options={BACKEND_OPTIONS}
                />
              </Field>
              <Field label="默认档位">
                <Select<string>
                  value={String(draft['defaultProfile'] ?? 'P12-draft')}
                  onChange={(v) => set('defaultProfile', v)}
                  options={[
                    { value: 'P12-draft', label: 'P12-draft · 864×480' },
                    { value: 'P16-std', label: 'P16-std · 960×544' },
                    { value: 'P24-quality', label: 'P24-quality · 1056×608' },
                    { value: 'P768-quality', label: 'P768-quality · 1344×768' },
                  ]}
                />
              </Field>
              <Field label="本地并发上限" hint="12G 显存建议 1">
                <Input
                  value={String(draft['maxConcurrentLocal'] ?? 1)}
                  onChange={(e) => set('maxConcurrentLocal', e.target.value)}
                  mono
                />
              </Field>
            </div>
          </Panel>
        </div>
      ) : section === 'promptLib' ? (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 880 }}>
          <Panel title="提示词库">
            <div className="jz-col" style={{ gap: 'var(--jz-sp-3)' }}>
              <div className="jz-sm jz-muted">
                系统提示词模板，可在 AI 文本节点中快速选用。
              </div>
              <Alert tone="info">
                内置 20 条系统模板。当前版本支持在节点内直接手写提示词；模板管理（增删改分类）待接入。
              </Alert>
              <div className="jz-col" style={{ gap: 6 }}>
                {[
                  ['电影感镜头描述', '文字', '描述一个电影感镜头的画面、光线、构图与情绪'],
                  ['角色外观固化', '角色', '把角色外观写成可复用的英文提示词（发色/发型/瞳色/服装/配饰）'],
                  ['分镜拆分', '分镜', '把一段剧本拆成 N 个可拍摄的镜头，每镜含景别/动作/台词'],
                  ['场景一致化', '场景', '为同一场景生成稳定的环境描述，保证多镜之间视觉连续'],
                ].map(([name, cat, desc]) => (
                  <div key={name} className="jz-card" style={{ padding: '8px 10px' }}>
                    <div className="jz-row" style={{ justifyContent: 'space-between' }}>
                      <b>{name}</b>
                      <Badge>{cat}</Badge>
                    </div>
                    <div className="jz-sm jz-muted" style={{ marginTop: 4 }}>{desc}</div>
                  </div>
                ))}
              </div>
            </div>
          </Panel>
        </div>
      ) : section === 'tools' ? (
        // 原「工具箱」页的 5 个域并入此处：
        // 模板/服化道/分镜导入/资源清理/运行日志 —— 都是低频维护操作，
        // 不该占一个顶级导航位。
        <ToolboxPanel />
      ) : section === 'pricing' ? (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 880 }}>
          <Panel title="价格说明">
            <div className="jz-col" style={{ gap: 'var(--jz-sp-3)' }}>
              <Alert tone="ok">
                本地 H3 生成不产生费用（仅消耗本机显卡）。Mock 后端只出占位色卡，不产生费用。
              </Alert>
              <KeyValue
                rows={[
                  { key: 'H3 本地 · 480p', value: '免费（约 140s / 5秒片）' },
                  { key: 'H3 本地 · 544p', value: '免费（约 170s）' },
                  { key: 'H3 本地 · 608p', value: '免费（约 211s）' },
                  { key: 'H3 本地 · 768p', value: '免费（约 336s）' },
                ]}
              />
            </div>
          </Panel>
        </div>
      ) : section === 'shortcuts' ? (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 720 }}>
          <Panel title="快捷键">
            <KeyValue
              rows={[
                { key: '撤销', value: 'Ctrl' },
                { key: '重做', value: 'Ctrl' },
                { key: '全选节点', value: 'Ctrl' },
                { key: '创建分组', value: 'Ctrl' },
                { key: '删除节点', value: 'Delete' },
                { key: '复制节点', value: 'Ctrl' },
                { key: '粘贴', value: 'Ctrl' },
                { key: '适应视图', value: 'F' },
              ]}
            />
          </Panel>
        </div>
      ) : section === 'logs' ? (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 880 }}>
          <Panel title="运行日志">
            <div className="jz-col" style={{ gap: 'var(--jz-sp-3)' }}>
              <Alert tone="info">
                实时日志在任务中心与预演页可查。此处显示最近的任务执行摘要。
              </Alert>
              <KeyValue
                rows={[
                  { key: 'H3 后端', value: String(health?.h3?.ok ? '在线' : '离线') },
                  { key: '预演引擎', value: String(health?.blender?.ok ? '在线' : '离线') },
                  
                  
                ]}
              />
            </div>
          </Panel>
        </div>
      ) : (
        <div className="jz-col" style={{ gap: 'var(--jz-sp-4)', maxWidth: 720 }}>
          <Panel title={t('settings.sectionAbout')}>
            <div className="jz-col" style={{ gap: 'var(--jz-sp-3)' }}>
              <div style={{ fontFamily: 'var(--jz-font-title)', fontSize: 'var(--jz-fs-xl)' }}>
                {t('app.name')}
              </div>
              <div className="jz-sm jz-secondary">{t('settings.about')}</div>
              <div className="jz-sm jz-muted">{t('settings.aboutModules')}</div>
              <div className="jz-divider" />
              <KeyValue
                rows={[
                  { key: t('app.version'), value: __APP_VERSION__ },
                  { key: 'API', value: <code className="jz-mono">/jiuzhang/api</code> },
                  { key: 'SPA', value: <code className="jz-mono">/jiuzhang/app</code> },
                  { key: t('settings.tokenHint'), value: '' },
                ]}
              />
            </div>
          </Panel>
        </div>
      )}
    </Page>
  );
}

export default SettingsPage;

