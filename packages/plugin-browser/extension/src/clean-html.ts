// Cleaning HTML before it is pasted into a page's rich-text editor.
//
// This runs in the extension's offscreen document, not in the page: a page
// that enforces Trusted Types refuses DOMParser on plain strings, in isolated
// worlds too, and its own scripts have no say here.

export interface CleanHtml {
  safe: string;
  plain: string;
}

const DROP = [
  "script,style,iframe,frame,object,embed,link,meta,base,form,input,button,textarea,select,option,video,audio,source",
  "template,noscript,noembed,noframes,xmp,plaintext",
  "animate,animateMotion,animateTransform,set",
].join(",");
const URL_ATTRIBUTES = new Set(["href", "src", "action", "cite", "poster", "background", "xlink:href"]);
const UNSAFE_SCHEMES = new Set(["javascript:", "vbscript:", "data:"]);
const MAX_PASSES = 8;

/** Judged by the URL parser, which drops the control characters and line breaks that hide a scheme from a string comparison. */
function unsafeUrl(value: string, baseUrl: string): boolean {
  try {
    return UNSAFE_SCHEMES.has(new URL(value, baseUrl).protocol);
  } catch {
    return false;
  }
}

function cleanOnce(html: string, baseUrl: string): HTMLElement {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.querySelectorAll(DROP).forEach((node) => node.remove());
  const comments: Node[] = [];
  const walker = parsed.createTreeWalker(parsed.body, NodeFilter.SHOW_COMMENT);
  while (walker.nextNode()) comments.push(walker.currentNode);
  for (const comment of comments) comment.parentNode?.removeChild(comment);
  for (const node of parsed.body.querySelectorAll("*")) {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase();
      if (
        name.startsWith("on") ||
        name === "srcdoc" ||
        name === "formaction" ||
        (URL_ATTRIBUTES.has(name) && unsafeUrl(attribute.value, baseUrl)) ||
        (name === "style" && /expression\s*\(|javascript:/i.test(attribute.value))
      ) {
        node.removeAttribute(attribute.name);
      }
    }
  }
  return parsed.body;
}

/**
 * Serializing and parsing again can build nodes the first parse did not have,
 * so clean until the result no longer changes.
 */
export function cleanHtml(html: string, baseUrl: string): CleanHtml {
  let safe = cleanOnce(html, baseUrl).innerHTML;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const body = cleanOnce(safe, baseUrl);
    if (body.innerHTML === safe) return { safe, plain: (body.textContent ?? "").replace(/\s+/g, " ").trim() };
    safe = body.innerHTML;
  }
  throw new Error("the HTML could not be cleaned safely; simplify its markup");
}