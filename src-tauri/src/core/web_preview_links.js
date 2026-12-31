// Every page in the browser pane starts with this (`web_preview.rs`).
//
// The opener plugin listens for clicks in every webview of the app and takes a
// link for a new tab to the system browser. A page in the pane may not ask for
// that, so such a click went nowhere. Kept from the plugin, the browser opens
// the link itself, and it becomes a tab of the pane (`on_new_window`).
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0) return;
  const link = e.composedPath().find((n) => n instanceof Element && n.localName === 'a' && n.href);
  if (link && (link.target === '_blank' || e.ctrlKey || e.shiftKey)) e.stopPropagation();
});
