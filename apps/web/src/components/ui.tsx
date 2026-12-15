import type { ReactNode } from "react";
import { Icon, type IconName } from "./Icon";

/** 基础组件：语义化类名统一在 styles.css，图标统一走 Icon 组件 */

export function Button({
  children,
  onClick,
  variant = "primary",
  className = "",
  disabled,
  icon,
  iconRight,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "primary" | "ghost" | "danger";
  className?: string;
  disabled?: boolean;
  icon?: IconName;
  iconRight?: IconName;
}) {
  const variantClass = {
    primary: "ui-btn-primary",
    ghost: "ui-btn-ghost",
    danger: "ui-btn-danger",
  }[variant];
  return (
    <button
      className={`ui-btn ${variantClass} ${className}`}
      onClick={onClick}
      disabled={disabled}
      type="button"
    >
      {icon && <Icon name={icon} size={17} />}
      {children}
      {iconRight && <Icon name={iconRight} size={17} />}
    </button>
  );
}

export function Card({
  children,
  className = "",
  hover = false,
}: {
  children: ReactNode;
  className?: string;
  hover?: boolean;
}) {
  return (
    <div className={`ui-card ${hover ? "ui-card-hover" : ""} ${className}`}>{children}</div>
  );
}

export function SectionTitle({
  icon,
  children,
  aside,
}: {
  icon?: IconName;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3">
      <div className="flex items-center gap-2 text-sm font-semibold tracking-wide text-muted">
        {icon && <Icon name={icon} size={16} className="text-accent" />}
        <span>{children}</span>
      </div>
      {aside}
    </div>
  );
}

export function Chip({
  children,
  className = "",
  icon,
}: {
  children: ReactNode;
  className?: string;
  icon?: IconName;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-[10px] border border-line bg-panel2 px-2.5 py-1 text-xs ${className}`}
    >
      {icon && <Icon name={icon} size={13} />}
      {children}
    </span>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className="ui-toggle disabled:cursor-not-allowed disabled:opacity-40"
      data-on={checked}
    >
      <span className="ui-toggle-thumb" />
    </button>
  );
}

/** 设置页统一行：图标 + 标题 + 说明 + 右侧控件 */
export function SettingRow({
  icon,
  title,
  desc,
  control,
  last = false,
}: {
  icon?: IconName;
  title: string;
  desc?: string;
  control: ReactNode;
  last?: boolean;
}) {
  return (
    <div className={`flex items-center justify-between gap-5 py-4 ${last ? "" : "border-b border-line"}`}>
      <div className="flex min-w-0 items-start gap-3">
        {icon && (
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <Icon name={icon} size={18} />
          </div>
        )}
        <div className="min-w-0">
          <div className="text-sm font-medium">{title}</div>
          {desc && <p className="mt-1 text-xs leading-relaxed text-muted">{desc}</p>}
        </div>
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}
