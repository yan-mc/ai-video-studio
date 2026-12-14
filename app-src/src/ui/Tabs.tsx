export interface TabItem<V extends string = string> {
  value: V;
  label: string;
  badge?: string | number;
  /**
   * 置灰不可点。用于"当前上下文不支持这个 tab"（例如外接 AI 源下的局部重绘）。
   * 用 disabled 而不是不渲染：**要让用户看见能力存在、只是这台/这个源不行**，
   * 否则他会以为功能被删了。
   */
  disabled?: boolean;
  /** 置灰原因（作为 title 提示，不弹窗） */
  disabledHint?: string;
}

export interface TabsProps<V extends string = string> {
  items: ReadonlyArray<TabItem<V>>;
  value: V;
  onChange: (value: V) => void;
  className?: string;
  ariaLabel?: string;
}

export function Tabs<V extends string = string>({
  items,
  value,
  onChange,
  className,
  ariaLabel,
}: TabsProps<V>) {
  return (
    <div
      className={['jz-tabs', className ?? ''].filter(Boolean).join(' ')}
      role="tablist"
      aria-label={ariaLabel}
    >
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          role="tab"
          aria-selected={item.value === value}
          aria-disabled={item.disabled ? true : undefined}
          disabled={item.disabled === true}
          title={item.disabled ? (item.disabledHint ?? item.label) : undefined}
          className={['jz-tab', item.value === value ? 'jz-tab--active' : '']
            .filter(Boolean)
            .join(' ')}
          style={item.disabled ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
          onClick={() => { if (!item.disabled) onChange(item.value); }}
        >
          {item.label}
          {item.badge !== undefined ? (
            <span className="jz-badge" style={{ marginLeft: 6, height: 16, padding: '0 5px' }}>
              {item.badge}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

export default Tabs;