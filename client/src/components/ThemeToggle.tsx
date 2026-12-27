import { NEXT_THEME, useUIStore, type Theme } from '../store';
import { Icons } from '../icons';

const THEME_LABELS: Readonly<Record<Theme, string>> = {
  dark: 'Dark',
  amoled: 'AMOLED',
  light: 'Light',
};

interface ThemeToggleProps {
  /** `full` shows a labelled row, `icon` shows a compact icon button. */
  readonly variant?: 'full' | 'icon';
}

export function ThemeToggle({ variant = 'full' }: ThemeToggleProps) {
  const theme = useUIStore((s) => s.theme);
  const toggleTheme = useUIStore((s) => s.toggleTheme);
  const next = NEXT_THEME[theme] ?? 'dark';
  const nextLabel = THEME_LABELS[next];

  return (
    <button
      className={`theme-toggle ${variant}`}
      onClick={toggleTheme}
      title={`Switch to ${nextLabel} theme`}
      aria-label={`Switch to ${nextLabel} theme`}
    >
      <span className="tt-ico">{next === 'light' ? Icons.sun : next === 'dark' ? Icons.moon : '◐'}</span>
      {variant === 'full' && <span className="tt-label">{nextLabel}</span>}
    </button>
  );
}
