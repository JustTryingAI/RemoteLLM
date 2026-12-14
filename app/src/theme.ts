// Тема: светлая (по умолчанию — как на выбранном дизайне), тёмная или как в системе.
export type ThemeChoice = 'light' | 'dark' | 'system';

const KEY = 'remotellm.theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');

export function themeChoice(): ThemeChoice {
  const v = localStorage.getItem(KEY);
  return v === 'dark' || v === 'system' ? v : 'light';
}

export function applyTheme(): void {
  const choice = themeChoice();
  const theme = choice === 'system' ? (media.matches ? 'dark' : 'light') : choice;
  document.documentElement.dataset.theme = theme;
  document
    .querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')
    .forEach((m) => (m.content = theme === 'light' ? '#5b7fa6' : '#22364d'));
}

export function setTheme(choice: ThemeChoice): void {
  if (choice === 'light') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, choice);
  applyTheme();
}

media.addEventListener('change', applyTheme);
applyTheme();
