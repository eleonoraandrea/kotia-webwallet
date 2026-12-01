(() => {
  try {
    const saved = localStorage.getItem('kotia-theme');
    const theme = saved === 'light' || saved === 'dark'
      ? saved
      : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = theme;
    document.getElementById('theme-color-meta')?.setAttribute('content', theme === 'dark' ? '#151a14' : '#f5f4f0');
  } catch {
    /* Theme preference is optional. */
  }
})();
