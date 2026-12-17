// Theme before first paint (same keys as the old site).
(() => {
  const pick = (k) => { try { return localStorage.getItem(`dailydigest-${k}`) || ""; } catch (_) { return ""; } };
  const theme = pick("theme");
  document.documentElement.dataset.theme = theme === "dark" || theme === "light" ? theme
    : (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.display = pick("display") === "compact" ? "compact" : "comfortable";
})();
