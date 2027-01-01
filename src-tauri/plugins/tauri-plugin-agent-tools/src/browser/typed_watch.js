// Remembers which fields somebody typed into and when, never what. It runs at
// the start of every document and in every frame of it, so nothing is missed.
//
// Who typed is for the host to know: it says when the user had control
// (`hands`: [[from, to], ...] in ms since 1970, `to` null while it lasts), and
// what they typed then is kept from the agent (`typed.rs`). Used by both
// browsers: this crate's own and the pane of the desktop app.
((key) => {
  if (window[key]) return window[key].listen();
  const now = Date.now.bind(Date); // a page may put in a clock of its own
  const began = now();
  const spells = new Map(); // element -> [[first, last], ...]
  const putBack = new Set();
  const replaced = new Map(); // element -> what was in it, and what the agent wrote

  const onInput = (e) => {
    const el = e.isTrusted && e.composedPath()[0];
    if (!el || el.nodeType !== 1) return;
    const at = now();
    const own = spells.get(el) || [];
    const last = own[own.length - 1];
    if (last && at - last[1] < 1000) last[1] = at;
    else own.push([at, at]);
    spells.set(el, own);
  };
  // `document.open()` takes every listener away (some editors write their frame
  // that way), and a frame can go on in the same window with its next document.
  const listen = () => {
    addEventListener('input', onInput, true);
    // All there is to see of an editor that does the writing itself.
    addEventListener('beforeinput', onInput, true);
    rewritten.observe(document, { childList: true });
    return watch;
  };
  const rewritten = new MutationObserver(listen);
  // Going back to a page fills in its fields as they were, and no event says so.
  // The browser does that when the document was read, and before it is shown.
  const came = performance.getEntriesByType('navigation')[0];
  let shown = !came || came.type === 'navigate';
  const fieldsIn = (root) =>
    [...root.querySelectorAll('*')].flatMap((el) => (el.shadowRoot ? fieldsIn(el.shadowRoot) : 'defaultValue' in el ? [el] : []));
  let looked = false; // once for all that is asked in one go
  const lookForOld = () => {
    if (shown || looked) return;
    looked = true;
    queueMicrotask(() => (looked = false));
    for (const el of fieldsIn(document)) {
      if (el.value !== el.defaultValue && !spells.has(el)) putBack.add(el);
    }
  };
  if (!shown) {
    addEventListener('pageshow', () => {
      looked = false;
      lookForOld();
      shown = true;
    }, { capture: true, once: true });
  }

  const isField = (el) => /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
  const read = (el) => (isField(el) ? el.value : el.innerText || el.textContent || '');
  const typedThen = (own, hands) =>
    (own || []).some(([a, b]) => hands.some(([from, to]) => b >= from && (to === null || a <= to)));

  /** Whether something in `el` was typed while the user had control. */
  const theirs = (el, hands) => {
    lookForOld();
    if (typedThen(spells.get(el), hands) || (putBack.has(el) && hands.some(([from]) => from <= began))) return true;
    // The agent wrote over it, and the page can have put the old text back.
    const was = replaced.get(el);
    const now = was && read(el);
    return !!was && now !== was.by && now.includes(was.old);
  };
  /** All such fields. */
  const all = (hands) => {
    lookForOld();
    return [...new Set([...spells.keys(), ...putBack, ...replaced.keys()])].filter((el) => theirs(el, hands));
  };
  /** What the user typed into `el`, for `wroteOver`, which nobody else is told. */
  const before = (el, hands) => (theirs(el, hands) ? read(el) : '');
  /** The agent wrote `by` over all that was in `el`; `old` is from `before`. */
  const wroteOver = (el, old, by) => {
    spells.delete(el);
    putBack.delete(el);
    if (old.trim()) replaced.set(el, { old, by });
  };
  /** Dots over those fields for the time of a picture, then as before. */
  const DOTS = '-webkit-text-security';
  const dotted = [];
  const dots = (on, hands) => {
    for (const [el, value, priority] of dotted.splice(0)) {
      if (value) el.style.setProperty(DOTS, value, priority);
      else el.style.removeProperty(DOTS);
    }
    for (const el of on ? all(hands) : []) {
      if (!el.isConnected || !el.style) continue;
      dotted.push([el, el.style.getPropertyValue(DOTS), el.style.getPropertyPriority(DOTS)]);
      el.style.setProperty(DOTS, 'disc', 'important');
    }
    return dotted.length;
  };
  /**
   * `text`, the text of `el`, with `instead` for what the user wrote in it. That
   * is in an editor, which can be plain text again by now.
   */
  const textOf = (el, hands, instead, text = el.innerText || el.textContent || '') => {
    let whole = false;
    for (const own of all(hands)) {
      if (isField(own)) continue;
      if (own.contains(el)) return instead;
      if (!el.contains(own)) continue;
      const wrote = read(own).trim();
      if (!wrote) continue;
      // Taken from the same reading of it, or it would not be found.
      if (!whole) text = read(el);
      whole = true;
      // An editor stands on lines of its own. Where it does not, its text is
      // taken out wherever it is: better too much than something typed.
      const alone = new RegExp('(^|\\n)[^\\S\\n]*' + wrote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^\\S\\n]*(?=\\n|$)', 'g');
      text = alone.test(text) ? text.replace(alone, '$1' + instead) : text.split(wrote).join(instead);
    }
    return text;
  };

  const watch = { theirs, all, before, wroteOver, dots, textOf, isField, listen };
  Object.defineProperty(window, key, { value: watch, enumerable: false, configurable: false, writable: false });
  return listen();
})
