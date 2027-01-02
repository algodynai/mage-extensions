import { platformName, type BrandingConfig } from "./branding.js";

/*
 * The return page design of Mage (providers-page mockup, view "Return pages"), as a self-contained copy:
 * the extension also runs on gateways that do not have the shared renderer.
 */

const MARK = `<svg viewBox="205 205 613 613" aria-hidden="true"><mask id="m" maskUnits="userSpaceOnUse" x="205" y="205" width="613" height="613"><path fill="#fff" d="M205 205h613v613H205z"/><circle fill="#000" cx="511.5" cy="646.5" r="135"/><path fill="#000" d="M437 646.5h149V763a55 55 0 0 0 55 55H382a55 55 0 0 0 55-55z"/></mask><path mask="url(#m)" d="M205 260A55 55 0 0 1 260 205L353.8 205A48 48 0 0 1 394.9 228.3L482.7 374.6A33.5 33.5 0 0 0 540.2 374.6L628.0 228.3A48 48 0 0 1 669.1 205L763 205A55 55 0 0 1 818 260L818 763A55 55 0 0 1 763 818L260 818A55 55 0 0 1 205 763Z"/><rect x="439" y="603.5" width="44" height="81" rx="22"/><rect x="540" y="603.5" width="44" height="81" rx="22"/></svg>`;

const ICONS = {
  ok: '<svg class="ok" viewBox="0 0 24 24" role="img" aria-label="Success"><path d="M20 6 9 17l-5-5"/></svg>',
  bad: '<svg class="bad" viewBox="0 0 24 24" role="img" aria-label="Error"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>',
};

const DARK = "--canvas:#0b0b0b; --raised:#1a1a1a; --ink:#f5f5f3; --ink-muted:#a8a8a3; --line-control:rgba(255,255,255,.14); --mark:#f2681c; --ok:#7fcf9f; --bad:#f47c7c; --focus:#f2681c; color-scheme:dark;";

const STYLE = `
:root { --canvas:#f7f7f5; --raised:#fff; --ink:#0b0b0b; --ink-muted:#5c5c58; --line-control:rgba(11,11,11,.14); --mark:#e85f14; --ok:#1f6b45; --bad:#b42318; --focus:#b8470a; color-scheme:light;
  --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif; }
@media (prefers-color-scheme:dark) { :root { ${DARK} } }
* { box-sizing:border-box; margin:0; }
body { background:var(--canvas); color:var(--ink); font:400 15px/23px var(--font); -webkit-font-smoothing:antialiased; }
main { max-width:428px; margin:0 auto; padding:min(16vh,140px) 24px 48px; overflow-wrap:anywhere; }
.brand { display:flex; align-items:center; gap:10px; margin-bottom:28px; font-weight:600; font-size:16px; line-height:22px; }
.brand svg { flex:none; width:28px; height:28px; fill:var(--mark); }
.brand img { flex:none; width:36px; height:36px; border-radius:9px; object-fit:contain; }
h1 { margin-bottom:12px; font-weight:600; font-size:24px; line-height:30px; letter-spacing:-.01em; }
.msg { display:flex; gap:8px; text-wrap:pretty; }
.msg svg { flex:none; width:17px; height:17px; margin-top:3px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }
.ok { color:var(--ok); } .bad { color:var(--bad); }
.note { margin-top:16px; font-size:14px; line-height:21px; color:var(--ink-muted); }
.choices { display:grid; gap:8px; margin-top:24px; }
.choices a { display:flex; align-items:center; justify-content:center; height:44px; border-radius:7px; background:var(--raised); box-shadow:inset 0 0 0 1px var(--line-control); color:var(--ink); font-weight:500; text-decoration:none; }
.choices a:hover { box-shadow:inset 0 0 0 1px var(--ink-muted); }
.choices a:active { background:var(--canvas); }
.choices a:focus-visible { outline:2px solid var(--focus); outline-offset:2px; }
@media (max-width:760px) { main { padding:56px 20px 32px; } }
`;

export interface ReturnPage {
  branding: BrandingConfig | undefined;
  icon?: keyof typeof ICONS;
  heading: string;
  message: string;
  note?: string;
  choices?: { label: string; href: string }[];
  /** Inline script source. It is written as is, so escape any value in it before. */
  script?: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** The full HTML of a return page. All text is escaped here. */
export function returnPage({ branding, icon, heading, message, note, choices, script }: ReturnPage): string {
  const name = escapeHtml(platformName(branding));
  const image = branding?.branding?.logo ? "/api/branding/logo" : branding?.branding?.icon ? "/api/branding/icon" : undefined;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(heading)} · ${name}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<div class="brand">${image ? `<img src="${image}" alt="">` : MARK}<span>${name}</span></div>
<h1>${escapeHtml(heading)}</h1>
<p class="msg" role="status">${icon ? ICONS[icon] : ""}<span>${escapeHtml(message)}</span></p>${note ? `\n<p class="note">${escapeHtml(note)}</p>` : ""}${choices?.length ? `\n<div class="choices">${choices.map(({ label, href }) => `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`).join("")}</div>` : ""}
</main>${script ? `\n<script>${script}</script>` : ""}
</body>
</html>`;
}
