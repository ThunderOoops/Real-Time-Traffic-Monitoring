let saved; try { saved = localStorage.getItem('theme'); } catch {}
document.documentElement.dataset.theme = saved || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
function switchTheme() {
  const d = document.documentElement; d.dataset.theme = d.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('theme', d.dataset.theme); } catch {}
}
