// Clicking the toolbar icon toggles the spinner panel on the active Meet tab.
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id) return;
  chrome.tabs.sendMessage(tab.id, { type: "mss-toggle" }).catch(() => {
    // Not a Meet tab, or the tab was opened before the extension was installed (reload it).
  });
});
