import type { ComponentChildren } from 'preact';
import styles from './kit.module.css';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'md' | 'sm' | 'icon';

interface ButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Renders an anchor styled exactly like a button. */
  href?: string;
  type?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
  loading?: boolean;
  title?: string;
  ariaLabel?: string;
  onClick?: (e: MouseEvent) => void;
  children?: ComponentChildren;
  class?: string;
}

const variantClass: Record<ButtonVariant, string> = {
  primary: styles.btnPrimary,
  secondary: '',
  ghost: styles.btnGhost,
  danger: styles.btnDanger,
};

const sizeClass: Record<ButtonSize, string> = {
  md: '',
  sm: styles.btnSm,
  icon: styles.btnIcon,
};

/**
 * The kit's button (adr/web-ui-redesign.md phase 1). One component for every
 * action; an href renders the same element as an <a>. States matrix: normal,
 * hover, active, focus-visible, disabled, loading — see components/README.md.
 */
export function Button({ variant = 'primary', size = 'md', href, type = 'button', disabled, loading, title, ariaLabel, onClick, children, class: extra }: ButtonProps) {
  const cls = `${styles.btn} ${variantClass[variant]} ${sizeClass[size]} ${extra ?? ''}`.trim();
  const common = {
    class: cls,
    title,
    'aria-label': ariaLabel,
    'data-loading': loading ? 'true' : undefined,
    disabled: disabled || loading || undefined,
  };
  if (href) {
    return (
      <a href={href} {...common} onClick={onClick} aria-disabled={disabled || loading || undefined}>
        {children}
      </a>
    );
  }
  return (
    <button type={type} {...common} onClick={onClick}>
      {children}
    </button>
  );
}
