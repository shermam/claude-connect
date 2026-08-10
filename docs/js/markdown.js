// Markdown rendering for assistant messages: marked (GFM) + DOMPurify.
// Session text is untrusted relative to this page — localStorage holds the
// device keys — so every rendered fragment is sanitized and links are forced
// inert (new tab, no opener, no referrer). Falls back to plain text if the
// vendored libraries failed to load.

const HAS_LIBS = typeof window.marked !== "undefined" && typeof window.DOMPurify !== "undefined";

if (HAS_LIBS) {
  window.marked.setOptions({ gfm: true, breaks: true });
  window.DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer nofollow");
    }
  });
}

// Render markdown into a sanitized DocumentFragment. Never throws.
export function mdToFragment(text) {
  if (HAS_LIBS) {
    try {
      const html = window.marked.parse(text ?? "");
      return window.DOMPurify.sanitize(html, {
        RETURN_DOM_FRAGMENT: true,
        FORBID_TAGS: ["style", "form", "input", "button"],
        FORBID_ATTR: ["style"],
      });
    } catch {
      /* fall through to plain text */
    }
  }
  const frag = document.createDocumentFragment();
  const pre = document.createElement("div");
  pre.className = "md-plain";
  pre.textContent = text ?? "";
  frag.appendChild(pre);
  return frag;
}
