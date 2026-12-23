/* global document, localStorage */
// Runs before the first paint, so a remembered theme never flashes the other one.
try {
  const saved = localStorage.getItem('theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
} catch {
  // Storage can be refused; the system's setting then decides.
}
