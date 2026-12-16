// Runs before the first paint, so a page set to Paper does not open dark and then change.
// A file rather than a line in index.html because the content policy allows no inline
// script. Reads what lib/appearance.tsx saves, which takes over once the app has loaded.
try {
  var saved = JSON.parse(localStorage.getItem("podarium.appearance") || "null");
  if (saved && saved.theme === "paper") document.documentElement.dataset.theme = "paper";
} catch (error) {
  // No storage, or nothing sensible in it: the stylesheet's default stands.
}
