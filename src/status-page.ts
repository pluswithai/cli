/**
 * A small page that says how something ended in the browser (logged in,
 * connected, a link that no longer works), with the look of the app's
 * sign-in card. It is one self-contained HTML string: no request to any
 * server, light or dark as the system says.
 */
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const MARK = `<svg class="mark" viewBox="51 51 410 410" role="img" aria-label="Pluswithai"><defs>\
<linearGradient id="ring" gradientUnits="userSpaceOnUse" x1="461" y1="51" x2="51" y2="461"><stop offset="0" stop-color="#14e690"/><stop offset=".5" stop-color="#0ab37f"/><stop offset="1" stop-color="#018a76"/></linearGradient>\
<linearGradient id="p" gradientUnits="userSpaceOnUse" x1="200" y1="133" x2="300" y2="387"><stop offset="0" stop-color="#2cd68d"/><stop offset=".5" stop-color="#14f0d0"/><stop offset="1" stop-color="#0aacab"/></linearGradient></defs>\
<rect x="51" y="51" width="410" height="410" rx="72" fill="url(#ring)"/><rect x="75" y="75" width="362" height="362" rx="48" fill="#1d1d27"/>\
<path d="M162.5 376.5 V283 L196 262.5 H271 A41.25 41.25 0 0 0 271 180 H205 V376.5 Z" fill="none" stroke="url(#p)" stroke-width="21"/>\
<path d="M162.5 240 V142.5 H268 A79 79 0 0 1 268 300.5 H205" fill="none" stroke="url(#p)" stroke-width="21"/>\
<path d="M152 238 H173 V240 L152 259 Z" fill="url(#p)"/></svg>`;

const STYLE = `:root{color-scheme:light dark;--bg:#fcfcfc;--card:#fff;--line:#e5e5e5;--text:#0a0a0a;--soft:#6b6b6b}
@media (prefers-color-scheme:dark){:root{--bg:#0f0f0f;--card:#171717;--line:#2e2e2e;--text:#fafafa;--soft:#a1a1a1}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:40px 16px;background:var(--bg);color:var(--text);font:400 14px/1.55 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:384px;padding:28px;border:1px solid var(--line);border-radius:14px;background:var(--card);box-shadow:0 1px 3px rgba(0,0,0,.08)}
.mark{display:block;width:24px;height:24px}
h1{margin:24px 0 0;font-size:18px;line-height:1.5;font-weight:600;letter-spacing:-.025em}
p{margin:4px 0 0;color:var(--soft);overflow-wrap:anywhere}`;

/** `title` and `message` are plain text: they are escaped here. `script`, ours only, runs once the page is up. */
export function statusPage(page: { title: string; message: string; lang?: "en" | "es"; script?: string }): string {
  return `<!doctype html>
<html lang="${page.lang ?? "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(page.title)} · Pluswithai</title>
<style>${STYLE}</style></head>
<body><main>${MARK}<h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.message)}</p></main>${page.script ? `<script>${page.script}</script>` : ""}</body></html>`;
}
