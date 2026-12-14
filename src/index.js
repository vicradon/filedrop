// Drop: a tiny cl1p-style file/text dropper on Cloudflare Workers + R2.
// Visit /<name>. Empty? Upload a file or paste text. Taken? View / download it.

// "once" = deleted after the first download (files) or view (text); 7-day fallback if never opened.
const TTLS = { "1h": 3600, "1d": 86400, "7d": 604800, once: 604800 };
const MAX_BYTES = 95 * 1024 * 1024; // Workers Free/Pro request body cap is 100 MB
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_TOTAL = 500 * 1024 * 1024; // whole bucket cap: 500 MB
const SITE = "https://drop.osinachi.me"; // public URL, used for og:image / og:url
const DESC = "Drop a file or some text at any name, open the same name on another device. No accounts, auto-expiring.";
// Link-preview bots: they get meta tags only, so they never burn a one-time drop.
const BOT_RE = /bot|crawler|spider|facebookexternalhit|whatsapp|slack|telegram|discord|linkedin|skype|embedly|preview|vkshare|pinterest/i;
const MAX_FILES = 50; // files per multi-file drop
const PREVIEW_MAX = 200 * 1024; // code files up to this size get an inline highlighted preview
// Extension (or bare name like "dockerfile") -> highlight.js language. "" = auto-detect.
const LANGS = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
  py: "python", ipynb: "json", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", php: "php", pl: "perl", lua: "lua", r: "r",
  m: "matlab", dart: "dart", scala: "scala", sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell",
  sql: "sql", json: "json", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", env: "ini", xml: "xml",
  html: "xml", htm: "xml", vue: "xml", css: "css", scss: "scss", less: "less", md: "markdown", tex: "latex",
  diff: "diff", patch: "diff", graphql: "graphql", dockerfile: "dockerfile", makefile: "makefile",
  txt: "", log: "", csv: "", tsv: "",
};
const HLJS = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0";
const CLIENT_ZIP = "https://cdn.jsdelivr.net/npm/client-zip@2.5.0/index.js";
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2f6fed"/><path d="M32 14c-7 10-14 18-14 26a14 14 0 0 0 28 0c0-8-7-16-14-26z" fill="#fff"/></svg>`;

import OG_PNG from "./og.png";

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    let name;
    try {
      name = decodeURIComponent(url.pathname.slice(1)).replace(/\/+$/, "");
    } catch {
      return text("Bad name\n", 400);
    }
    if (name === "og.png")
      return new Response(OG_PNG, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
    if (name === "favicon.svg" || name === "favicon.ico")
      return new Response(FAVICON, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
    if (BOT_RE.test(req.headers.get("user-agent") || "") && req.method === "GET")
      return page(name || "Drop", "");
    if (!name) return page("Drop", homeBody());
    if (!NAME_RE.test(name)) return text("Names: letters, digits, . _ - (max 64)\n", 400);

    switch (req.method) {
      case "GET":
      case "HEAD":
        return handleGet(req, env, ctx, url, name);
      case "POST":
        return handleForm(req, env, name);
      case "PUT":
        return handlePut(req, env, url, name);
      default:
        return text("Method not allowed\n", 405);
    }
  },

  // Hourly cleanup of expired drops (see crons in wrangler.toml).
  async scheduled(_event, env) {
    let cursor;
    do {
      const list = await env.DROPS.list({ cursor, include: ["customMetadata"] });
      const dead = list.objects.filter(isExpired).map((o) => o.key);
      if (dead.length) await env.DROPS.delete(dead);
      cursor = list.truncated ? list.cursor : undefined;
    } while (cursor);
  },
};

// ---------- handlers ----------

async function handleGet(req, env, ctx, url, name) {
  const raw = url.searchParams.has("dl") || isCli(req);
  const head = await env.DROPS.head(name);

  if (!head || isExpired(head)) {
    if (head) await deleteDrop(env, name);
    return raw || url.searchParams.has("f") ? text("empty\n", 404) : page(name, uploadBody(name));
  }

  const m = head.customMetadata;
  const once = m.once === "1";

  if (m.kind === "multi") return handleMulti(req, env, ctx, url, name, head, raw);

  // Uploader's confirmation page: never shows (or burns) the content.
  if (url.searchParams.has("sent") && !raw) return page(name, sentBody(name, head));

  if (url.searchParams.has("img") && (head.httpMetadata?.contentType || "").startsWith("image/")) {
    const obj = await env.DROPS.get(name);
    if (!obj) return text("empty\n", 404);
    const h = fileHeaders(head.httpMetadata.contentType);
    h.set("Content-Disposition", "inline");
    return new Response(obj.body, { headers: h });
  }

  if (raw) {
    const obj = await env.DROPS.get(name);
    if (!obj) return text("empty\n", 404);
    const h = fileHeaders("application/octet-stream");
    obj.writeHttpMetadata(h);
    h.set("Content-Length", String(obj.size));
    h.set(
      "Content-Disposition",
      m.kind === "text" ? "inline" : `attachment; filename*=UTF-8''${encodeURIComponent(m.filename)}`
    );
    h.set("Cache-Control", "no-store");
    if (req.method === "HEAD") return new Response(null, { headers: h });
    if (!once) return new Response(obj.body, { headers: h });
    // One-time: stream it out, then delete once the transfer finishes.
    const { readable, writable } = new TransformStream();
    ctx.waitUntil(obj.body.pipeTo(writable).then(() => env.DROPS.delete(name)));
    return new Response(readable, { headers: h });
  }

  let preview = "", code = null;
  if (m.kind === "text") {
    preview = await (await env.DROPS.get(name)).text();
    if (once) await env.DROPS.delete(name); // viewing a one-time text burns it
  } else if (codeLang(m.filename, head.httpMetadata?.contentType) !== null && head.size <= PREVIEW_MAX) {
    code = await (await env.DROPS.get(name)).text(); // preview only; never burns a one-time file
  }
  return page(name, viewBody(name, head, preview, code));
}

// Multi-file drop: `name` holds a JSON manifest, files live at `name/0`, `name/1`, ...
// One-time: each completed download leaves a marker at `name/d<i>`; when every file
// has one (which "Download all" does, file by file), the whole drop is deleted.
async function handleMulti(req, env, ctx, url, name, head, raw) {
  const m = head.customMetadata, once = m.once === "1";
  const files = JSON.parse(await (await env.DROPS.get(name)).text()).files;
  const fi = url.searchParams.get("f");

  if (fi !== null) {
    const i = Number(fi), f = files[i];
    if (!Number.isInteger(i) || !f) return text("No such file\n", 404);
    const obj = await env.DROPS.get(`${name}/${i}`);
    if (!obj) return text("empty\n", 404);
    const h = fileHeaders(f.t);
    h.set("Content-Length", String(obj.size));
    if (url.searchParams.has("img") && f.t.startsWith("image/")) {
      h.set("Content-Disposition", "inline");
      return new Response(obj.body, { headers: h });
    }
    h.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(f.n)}`);
    if (req.method === "HEAD") return new Response(null, { headers: h });
    if (!once) return new Response(obj.body, { headers: h });
    const { readable, writable } = new TransformStream();
    ctx.waitUntil(obj.body.pipeTo(writable).then(() => markDownloaded(env, name, i, files.length, m.expires)));
    return new Response(readable, { headers: h });
  }

  // curl / ?dl: list the per-file links (the zip is built in the browser).
  if (raw) return text(files.map((f, i) => `${url.origin}/${name}?f=${i}\t${f.n}`).join("\n") + "\n");
  if (url.searchParams.has("sent")) return page(name, sentBody(name, head));

  const previews = [];
  let budget = 3 * PREVIEW_MAX;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (codeLang(f.n, f.t) === null || f.s > PREVIEW_MAX || f.s > budget) continue;
    const obj = await env.DROPS.get(`${name}/${i}`);
    if (obj) (previews[i] = await obj.text()), (budget -= f.s);
  }
  const got = new Set();
  if (once) {
    const l = await env.DROPS.list({ prefix: `${name}/d` });
    for (const o of l.objects) got.add(Number(o.key.slice(name.length + 2)));
  }
  return page(name, multiBody(name, head, files, previews, got));
}

async function markDownloaded(env, name, i, count, expires) {
  await env.DROPS.put(`${name}/d${i}`, "", { customMetadata: { expires } });
  const l = await env.DROPS.list({ prefix: `${name}/d` });
  if (l.objects.length >= count) await deleteDrop(env, name);
}

// Deletes a drop and anything stored under `name/` (files and markers of a multi-file drop).
// Names can't contain "/", so that prefix only ever belongs to this drop.
async function deleteDrop(env, name) {
  const keys = [name];
  let cursor;
  do {
    const l = await env.DROPS.list({ prefix: `${name}/`, cursor });
    keys.push(...l.objects.map((o) => o.key));
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  await env.DROPS.delete(keys);
}

async function handleForm(req, env, name) {
  const form = await req.formData();

  const existing = await env.DROPS.head(name);
  if (existing && !isExpired(existing)) return taken();

  const key = form.get("ttl");
  const ttl = TTLS[key] ?? TTLS["1d"];
  const expires = String(Date.now() + ttl * 1000);
  const once = key === "once" ? "1" : "";
  const files = form.getAll("file").filter((f) => f && typeof f !== "string" && f.size > 0);
  const file = files[0];

  if (files.length > 1) {
    if (files.length > MAX_FILES) return text(`Too many files (max ${MAX_FILES})\n`, 413);
    const total = files.reduce((a, f) => a + f.size, 0);
    if (total > MAX_BYTES) return text("Files too large (max ~95 MB together)\n", 413);
    if (await isFull(env, total)) return full();
    const seen = new Set();
    const list = files.map((f, i) => ({ n: uniqueName(f.name || `file-${i + 1}`, seen), s: f.size, t: f.type || "application/octet-stream" }));
    await Promise.all(
      files.map((f, i) =>
        env.DROPS.put(`${name}/${i}`, f, {
          httpMetadata: { contentType: list[i].t },
          customMetadata: { kind: "part", expires, once },
        })
      )
    );
    await env.DROPS.put(name, JSON.stringify({ files: list }), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { kind: "multi", expires, once, count: String(list.length) },
    });
  } else if (file) {
    if (file.size > MAX_BYTES) return text("File too large (max ~95 MB)\n", 413);
    if (await isFull(env, file.size)) return full();
    await env.DROPS.put(name, file, {
      httpMetadata: { contentType: file.type || "application/octet-stream" },
      customMetadata: { kind: "file", filename: file.name || name, expires, once },
    });
  } else {
    const t = String(form.get("text") || "");
    if (!t.trim()) return text("Nothing to drop\n", 400);
    if (await isFull(env, new TextEncoder().encode(t).byteLength)) return full();
    await env.DROPS.put(name, t, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
      customMetadata: { kind: "text", filename: `${name}.txt`, expires, once },
    });
  }
  return new Response(null, { status: 303, headers: { Location: `/${name}?sent` } });
}

// curl -T file.pdf https://<worker>/<name>?ttl=1h
async function handlePut(req, env, url, name) {
  const existing = await env.DROPS.head(name);
  if (existing && !isExpired(existing)) return taken();

  const body = await req.arrayBuffer();
  if (!body.byteLength) return text("Empty body\n", 400);
  if (body.byteLength > MAX_BYTES) return text("File too large (max ~95 MB)\n", 413);
  if (await isFull(env, body.byteLength)) return full();

  const key = url.searchParams.get("ttl");
  const ttl = TTLS[key] ?? TTLS["1d"];
  await env.DROPS.put(name, body, {
    httpMetadata: { contentType: req.headers.get("content-type") || "application/octet-stream" },
    customMetadata: {
      kind: "file",
      filename: url.searchParams.get("filename") || name,
      expires: String(Date.now() + ttl * 1000),
      once: key === "once" ? "1" : "",
    },
  });
  return text(`${url.origin}/${name}\n`, 201);
}

// ---------- helpers ----------

// Sums live drops (deleting expired ones on the way) and checks the cap.
async function isFull(env, incoming) {
  let total = 0, cursor;
  const dead = [];
  do {
    const list = await env.DROPS.list({ cursor, include: ["customMetadata"] });
    for (const o of list.objects) isExpired(o) ? dead.push(o.key) : (total += o.size);
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  if (dead.length) await env.DROPS.delete(dead);
  return total + incoming > MAX_TOTAL;
}
const full = () => text("Storage full (500 MB cap). Try again once some drops expire.\n", 507);
const taken = () => text("That name is taken. Pick another one.\n", 409);

// Served files never run as pages on this origin (an uploaded .svg or .html can't script anything).
const fileHeaders = (type) =>
  new Headers({
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
  });

// "a.txt", "a.txt" -> "a.txt", "a (2).txt"
function uniqueName(n, seen) {
  n = String(n).replace(/[\/\\]/g, "_");
  const dot = n.lastIndexOf(".");
  let out = n, k = 2;
  while (seen.has(out.toLowerCase())) out = dot > 0 ? `${n.slice(0, dot)} (${k++})${n.slice(dot)}` : `${n} (${k++})`;
  seen.add(out.toLowerCase());
  return out;
}

// highlight.js language for a file ("" = auto-detect), or null if it isn't code/text.
function codeLang(name, type = "") {
  const base = String(name || "").toLowerCase(), dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : base;
  if (Object.prototype.hasOwnProperty.call(LANGS, ext)) return LANGS[ext];
  if (/^text\//.test(type) || /json|javascript|x-sh|yaml|toml|x-python/.test(type)) return "";
  return null;
}

const isExpired = (o) => Number(o.customMetadata?.expires || 0) < Date.now();
const isCli = (req) => /curl|wget|httpie/i.test(req.headers.get("user-agent") || "");
const text = (s, status = 200) =>
  new Response(s, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function fmtSize(n) {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (+n.toFixed(i ? 1 : 0) >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

// File-type icon: a page outline with a colored extension badge. Self-contained on purpose:
// the browser gets this function's source via toString() (see UPLOAD_JS), so no outer references.
function fileIcon(name, type) {
  var n = String(name || ""), t = String(type || "");
  var dot = n.lastIndexOf("."), raw = dot > 0 ? n.slice(dot + 1).toLowerCase() : "", ext = "";
  for (var i = 0; i < raw.length && ext.length < 4; i++) {
    var c = raw.charAt(i);
    if ((c >= "a" && c <= "z") || (c >= "0" && c <= "9")) ext += c; // keep only safe chars
  }
  var groups = [
    ["#e5484d", " pdf "],
    ["#2f6fed", " doc docx odt rtf pages "],
    ["#2e9d5b", " xls xlsx csv tsv ods numbers "],
    ["#e8833a", " ppt pptx odp key "],
    ["#8e5cf0", " zip rar 7z tar gz tgz bz2 xz "],
    ["#d6409f", " mp3 wav flac aac ogg m4a opus mp4 mov mkv avi webm m4v "],
    ["#0e9aa7", " js mjs cjs ts jsx tsx json html htm css scss less py ipyn rb go rs java kt swif c cc cpp hpp h cs php pl lua r m dart scal sh bash zsh ps1 yml yaml toml ini xml sql md tex vue diff "],
  ];
  var color = "";
  for (var g = 0; g < groups.length; g++) {
    if (ext && groups[g][1].indexOf(" " + ext + " ") >= 0) { color = groups[g][0]; break; }
  }
  if (!color) color = t.indexOf("audio/") === 0 || t.indexOf("video/") === 0 ? "#d6409f" : "#6b7280";
  var label = (ext || "file").toUpperCase();
  return '<svg viewBox="0 0 40 48" width="40" height="48" aria-hidden="true">' +
    '<path d="M8 2h18l10 10v30a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4zM26 2v10h10" fill="none" stroke="' + color + '" stroke-width="2" stroke-linejoin="round"/>' +
    '<rect x="1" y="25" width="38" height="15" rx="3" fill="' + color + '"/>' +
    '<text x="20" y="35.7" text-anchor="middle" font-size="9.5" font-weight="700" fill="#fff" font-family="system-ui,sans-serif">' + label + '</text></svg>';
}

function fmtLeft(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

// ---------- HTML ----------

function page(title, body) {
  const path = title === "Drop" ? "" : title;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(path ? `/${path}` : "Drop")}${path ? " · Drop" : ""}</title>
<meta name="description" content="${DESC}">
<meta name="theme-color" content="#2f6fed">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Drop">
<meta property="og:title" content="${esc(path ? `/${path} · Drop` : "Drop · quick file & text sharing")}">
<meta property="og:description" content="${DESC}">
<meta property="og:url" content="${SITE}/${esc(path)}">
<meta property="og:image" content="${SITE}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${SITE}/og.png">
<style>
:root{--bg:#f6f5f2;--card:#fff;--fg:#1d1d1b;--mute:#6b6a66;--line:#e2e0da;--acc:#2f6fed;--accfg:#fff;--danger:#c23b2a}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--card:#1c1c1c;--fg:#ecebe8;--mute:#9a9893;--line:#2e2e2c;--acc:#6d9bff;--accfg:#0d0d0d;--danger:#ff7a68}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px}
h1{font-size:22px;margin:0 0 4px}
.mute{color:var(--mute);font-size:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin-top:20px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
input[type=text],textarea,select{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
input[type=text]{flex:1;min-width:0}
textarea{width:100%;min-height:140px;resize:vertical;font-family:ui-monospace,Menlo,monospace;font-size:14px}
button,.btn{font:inherit;font-weight:600;border:0;border-radius:8px;padding:10px 16px;background:var(--acc);color:var(--accfg);cursor:pointer;text-decoration:none;display:inline-block}
.ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}
.danger{background:transparent;color:var(--danger);border:1px solid var(--line)}
.zone{position:relative;display:block;border:2px dashed var(--line);border-radius:12px;padding:28px 16px;text-align:center;cursor:pointer;color:var(--mute)}
.zone.over{border-color:var(--acc);color:var(--fg)}
.zone input{display:none}
.clear{position:absolute;top:8px;right:8px;width:28px;height:28px;padding:0;border-radius:50%;display:flex;align-items:center;justify-content:center;background:var(--card);color:var(--mute);border:1px solid var(--line)}
.clear:hover{color:var(--danger)}
.clear[hidden]{display:none}
#ic{display:block;line-height:0;margin-bottom:10px}
#ic:empty{display:none}
.fold{display:grid;grid-template-rows:1fr;transition:grid-template-rows .25s ease,opacity .2s ease}
.fold>div{min-height:0;overflow:hidden;padding:3px;margin:-3px}
.fold.shut{grid-template-rows:0fr;opacity:0}
.fold.shut>div{visibility:hidden;transition:visibility 0s .25s}
@media (prefers-reduced-motion:reduce){.fold{transition:none}}
.or{text-align:center;color:var(--mute);font-size:13px;margin:14px 0}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:12px;font-size:14px;max-height:60vh;overflow:auto}
pre.code{white-space:pre;word-break:normal}
pre code.hljs{background:transparent;padding:0}
pre a{color:var(--acc);text-decoration:underline;text-underline-offset:2px;word-break:break-all}
.lang{font-size:12px;color:var(--mute);margin:0 0 6px;text-transform:lowercase}
#zl{display:block}
.zlist{list-style:none;margin:10px auto 0;padding:0;max-width:440px;text-align:left;font-size:14px}
.zlist li{display:flex;gap:12px;padding:2px 0;color:var(--fg)}
.zlist li span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.zlist li span+span{color:var(--mute);flex:none}
.zlist{max-height:240px;overflow-y:auto}
.zlist li{align-items:center}
.zlist .rm{flex:none;width:22px;height:22px;padding:0;border-radius:50%;display:flex;align-items:center;justify-content:center;background:transparent;color:var(--mute);border:1px solid transparent}
.zlist .rm:hover,.zlist .rm:focus-visible{color:var(--danger);border-color:var(--line)}
.fl{list-style:none;margin:0;padding:0}
.fl>li{padding:12px 0;border-top:1px solid var(--line)}
.fl>li:first-child{border-top:0;padding-top:0}
.fl .r{display:flex;align-items:center;gap:14px}
.fl .r>svg,.fl .th{flex:none}
.fl .th{width:40px;height:48px;object-fit:cover;border-radius:6px;background:var(--bg)}
.fl .nm{flex:1;min-width:0}
.fl .nm b{display:block;font-weight:600;word-break:break-all}
.fl .dl{flex:none;padding:8px 12px;font-size:14px}
.fl details{margin-top:8px}
.fl summary{cursor:pointer;color:var(--acc);font-size:14px;margin-bottom:8px}
progress{width:100%;height:8px;margin-top:12px}
a{color:var(--acc)}
.prefix{color:var(--mute);font-family:ui-monospace,Menlo,monospace;font-size:14px}
</style></head><body><main>${body}</main></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );
}

function homeBody() {
  return `<h1>Drop</h1>
<p class="mute">Pick a name, drop a file or some text there, open the same name on another device.</p>
<div class="card">
<form class="row" onsubmit="event.preventDefault();var v=this.n.value.trim();if(v)location='/'+encodeURIComponent(v)">
<span class="prefix">${"/"}</span><input type="text" name="n" placeholder="any-name" autofocus autocapitalize="off" autocomplete="off" pattern="[A-Za-z0-9._\\-]{1,64}">
<button>Go</button>
</form>
<p class="mute" style="margin:12px 0 0">or <a href="#" onclick="location='/'+Math.random().toString(36).slice(2,8);return false">use a random name</a></p>
</div>`;
}

// Client script for the upload page. String.raw keeps backslashes (e.g. the /^image\//
// regex) intact; in a plain template literal "\/" silently becomes "/" and breaks the script.
const UPLOAD_JS = String.raw`
${fmtSize}
${fileIcon}
var z = document.getElementById('z'), fi = document.getElementById('file'),
    zl = document.getElementById('zl'), pv = document.getElementById('pv'),
    f = document.getElementById('f'), xb = document.getElementById('x'),
    ic = document.getElementById('ic'), zw = document.getElementById('zw'), dv = document.getElementById('dv'), tx = document.getElementById('tx'),
    ta = document.querySelector('textarea[name=text]');
var LABEL = 'Tap to choose, drag, or paste files';
var MAX_BYTES = 95 * 1024 * 1024, MAX_FILES = 50;
var isImg = function (t) { return /^image\//.test(t); };
var picked = []; // the selection; mirrored into the <input> so FormData sends every file

function totalSize() { var t = 0; picked.forEach(function (x) { t += x.size; }); return t; }
function el(tag, text) { var e = document.createElement(tag); if (text != null) e.textContent = text; return e; }

function addFiles(list) {
  Array.prototype.forEach.call(list, function (x) {
    var dup = picked.some(function (p) { return p.name === x.name && p.size === x.size && p.lastModified === x.lastModified; });
    if (!dup) picked.push(x);
  });
  setPicked(picked);
}
function setPicked(list) {
  picked = list;
  var dt = new DataTransfer();
  picked.forEach(function (x) { dt.items.add(x); });
  fi.files = dt.files;
  show();
}

function show() {
  var n = picked.length, file = picked[0];
  xb.hidden = !n;
  sync();
  if (pv.src) URL.revokeObjectURL(pv.src);
  pv.removeAttribute('src');
  pv.style.display = 'none';
  ic.innerHTML = '';
  zl.textContent = '';
  if (!n) { zl.textContent = LABEL; return; }
  if (n === 1) {
    zl.textContent = file.name + ' (' + fmtSize(file.size) + ')';
    if (isImg(file.type)) { pv.src = URL.createObjectURL(file); pv.style.display = 'block'; }
    else ic.innerHTML = fileIcon(file.name, file.type);
    return;
  }
  var ul = el('ul'); ul.className = 'zlist';
  picked.forEach(function (x, i) {
    var li = el('li'), rm = el('button');
    li.appendChild(el('span', x.name)); li.appendChild(el('span', fmtSize(x.size)));
    rm.type = 'button'; rm.className = 'rm'; rm.title = 'Remove'; rm.setAttribute('aria-label', 'Remove ' + x.name);
    rm.innerHTML = '<svg viewBox="0 0 14 14" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8"/></svg>';
    rm.onclick = function (ev) { // inside the <label>: don't open the file picker
      ev.preventDefault(); ev.stopPropagation();
      setPicked(picked.filter(function (_, k) { return k !== i; }));
    };
    li.appendChild(rm); ul.appendChild(li);
  });
  var t = el('b', n + ' files · ' + fmtSize(totalSize()));
  t.style.color = totalSize() > MAX_BYTES || n > MAX_FILES ? 'var(--danger)' : 'var(--fg)';
  zl.appendChild(t);
  zl.appendChild(ul);
  zl.appendChild(el('div', 'Drag, paste or tap to add more'));
}
fi.onchange = function () { addFiles(Array.prototype.slice.call(fi.files)); };
xb.onclick = function (ev) { ev.preventDefault(); ev.stopPropagation(); setPicked([]); };

// Files win over text. Files chosen: fold away the text box. Typing: fold away the picker.
function sync() {
  var has = picked.length > 0, typing = !has && ta.value.trim() !== '';
  zw.classList.toggle('shut', typing);
  tx.classList.toggle('shut', has);
  dv.classList.toggle('shut', typing || has);
}
ta.addEventListener('input', sync);

document.addEventListener('paste', function (ev) {
  var items = Array.prototype.slice.call((ev.clipboardData || {}).items || []);
  var got = [], d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
  items.forEach(function (it, k) {
    if (it.kind !== 'file') return;
    var b = it.getAsFile();
    if (!b) return;
    // Files copied in a file manager keep their real name; screenshots arrive as a generic
    // "image.png" (or nameless), so give those a timestamped name instead.
    if (b.name && !/^image\.\w+$/i.test(b.name)) return got.push(b);
    var ext = (b.type.split('/')[1] || 'bin').split('+')[0].replace('jpeg', 'jpg');
    var nm = 'pasted-' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
             '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + (k ? '-' + k : '') + '.' + ext;
    got.push(new File([b], nm, { type: b.type || 'application/octet-stream' }));
  });
  if (!got.length) return; // plain text paste goes to the textarea as usual
  ev.preventDefault();
  addFiles(got);
});

['dragenter', 'dragover'].forEach(function (e) {
  z.addEventListener(e, function (ev) { ev.preventDefault(); z.classList.add('over'); });
});
['dragleave', 'drop'].forEach(function (e) {
  z.addEventListener(e, function (ev) { ev.preventDefault(); z.classList.remove('over'); });
});
z.addEventListener('drop', function (ev) {
  if (ev.dataTransfer.files.length) addFiles(ev.dataTransfer.files);
});

f.onsubmit = function (ev) {
  ev.preventDefault();
  if (picked.length > MAX_FILES) return alert('Too many files (max ' + MAX_FILES + ').');
  if (totalSize() > MAX_BYTES) return alert('Too large: max ~95 MB per drop.');
  var p = document.getElementById('p'), b = document.getElementById('go');
  var reset = function () { b.disabled = false; b.textContent = 'Drop it'; p.hidden = true; };
  var x = new XMLHttpRequest();
  x.open('POST', location.pathname);
  p.hidden = false; b.disabled = true; b.textContent = 'Uploading\u2026';
  x.upload.onprogress = function (e) { if (e.lengthComputable) p.value = e.loaded / e.total; };
  x.onload = function () {
    if (x.status < 400) location.href = location.pathname + '?sent';
    else { alert(x.responseText); reset(); }
  };
  x.onerror = function () { alert('Upload failed'); reset(); };
  x.send(new FormData(f));
};
`;

function uploadBody(name) {
  return `<h1>/${esc(name)}</h1>
<p class="mute">Empty. Drop something here.</p>
<form class="card" id="f" method="post" enctype="multipart/form-data">
<div class="fold" id="zw"><div><label class="zone" id="z"><input type="file" name="file" id="file" multiple><img id="pv" alt="" style="display:none;max-width:100%;max-height:200px;margin:0 auto 10px;border-radius:8px"><span id="ic"></span><span id="zl">Tap to choose, drag, or paste files</span><button type="button" class="clear" id="x" aria-label="Remove files" title="Remove" hidden><svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8"/></svg></button></label></div></div>
<div class="fold" id="dv"><div><div class="or">or paste text</div></div></div>
<div class="fold" id="tx"><div><textarea name="text" placeholder="Text, a link, whatever"></textarea></div></div>
<div class="row" style="margin-top:14px;justify-content:space-between">
<label class="mute">Expires in <select name="ttl"><option value="1h">1 hour</option><option value="1d" selected>1 day</option><option value="7d">7 days</option><option value="once">After it\u2019s downloaded / viewed</option></select></label>
<button id="go">Drop it</button>
</div>
<progress id="p" max="1" value="0" hidden></progress>
</form>
<script>${UPLOAD_JS}</script>`;
}

function viewBody(name, head, preview, code = null) {
  const m = head.customMetadata;
  const once = m.once === "1";
  const status = once
    ? m.kind === "text"
      ? "One-time text: it has now been deleted, so copy it before leaving this page."
      : "One-time file: it gets deleted after the first download."
    : `Expires in ${fmtLeft(Number(m.expires) - Date.now())}`;
  const ct = head.httpMetadata?.contentType || "", isImg = ct.startsWith("image/");
  const content =
    m.kind === "text"
      ? `<p class="lang" hidden></p><pre id="t"><code data-hl="">${esc(preview)}</code></pre>
<div class="row"><button onclick="navigator.clipboard.writeText(document.getElementById('t').textContent).then(()=>this.textContent='Copied')">Copy text</button>
${once ? "" : '<a class="btn ghost" href="?dl">Raw</a>'}</div>`
      : `<div class="row" style="flex-wrap:nowrap;gap:14px;margin:0 0 16px">${isImg ? "" : `<span style="line-height:0;flex:none">${fileIcon(m.filename, ct)}</span>`}
<div style="min-width:0"><p style="margin:0 0 4px;font-weight:600;word-break:break-all">${esc(m.filename)}</p>
<p class="mute" style="margin:0">${fmtSize(head.size)}</p></div></div>
${isImg ? `<img src="?img" alt="" style="max-width:100%;border-radius:8px;margin:0 0 16px;display:block">` : ""}
${code !== null ? codeBlock(code, codeLang(m.filename, ct)) : ""}
<div class="row"><a class="btn" href="?dl">Download</a></div>`;
  return `<h1>/${esc(name)}</h1>
<p class="mute">${status}</p>
<div class="card">${content}</div>
${once && m.kind === "text" ? "" : copyLink()}
${m.kind === "text" || code !== null ? HL_ASSETS : ""}`;
}

function multiBody(name, head, files, previews, got) {
  const m = head.customMetadata, once = m.once === "1";
  const total = files.reduce((a, f) => a + f.s, 0);
  const status = once
    ? "One-time drop: deleted after \u201cDownload all\u201d, or once every file has been downloaded."
    : `Expires in ${fmtLeft(Number(m.expires) - Date.now())}`;
  const rows = files
    .map((f, i) => {
      const thumb = f.t.startsWith("image/") ? `<img class="th" src="?f=${i}&amp;img" alt="" loading="lazy">` : fileIcon(f.n, f.t);
      const pv = previews[i] !== undefined ? `<details><summary>Preview</summary>${codeBlock(previews[i], codeLang(f.n, f.t))}</details>` : "";
      return `<li><div class="r">${thumb}<div class="nm"><b>${esc(f.n)}</b><span class="mute">${fmtSize(f.s)}${got.has(i) ? " \u00b7 downloaded" : ""}</span></div><a class="btn ghost dl" href="?f=${i}" aria-label="Download ${esc(f.n)}">Download</a></div>${pv}</li>`;
    })
    .join("");
  // JSON for the zip script; "<" escaped so a filename can't close the <script> tag.
  const mf = JSON.stringify({ name, once, files: files.map((f) => ({ n: f.n })) }).replace(/</g, "\\u003c");
  return `<h1>/${esc(name)}</h1>
<p class="mute">${files.length} files \u00b7 ${status}</p>
<div class="card"><ul class="fl">${rows}</ul>
<div class="row" style="margin-top:16px"><button id="all">Download all (.zip) \u00b7 ${fmtSize(total)}</button></div></div>
${copyLink()}
<script type="application/json" id="mf">${mf}</script>
<script type="module">${ZIP_JS}</script>
${previews.some((x) => x !== undefined) ? HL_ASSETS : ""}`;
}

// Escaped source in a <code>; HL_ASSETS highlights it in the browser. lang "" = auto-detect.
const codeBlock = (code, lang) =>
  `<p class="lang" hidden></p><pre><code data-hl="${esc(lang || "")}">${esc(code)}</code></pre>`;

// highlight.js from cdnjs. Files with a known extension use that language. Pasted text (and
// .txt etc.) goes through detect(): plain prose stays plain; code gets cheap high-confidence
// hints first, then highlight.js auto-detect limited to common languages. String.raw keeps
// the regex backslashes intact.
const HL_ASSETS = String.raw`<link rel="stylesheet" href="${HLJS}/styles/github.min.css" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="${HLJS}/styles/github-dark.min.css" media="(prefers-color-scheme: dark)">
<script>
// Turns http(s):// and www. links in a preview into clickable links. Works on text nodes, so it
// runs the same on plain text and on highlighted code, and never touches the copied text.
var URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'\x60]+/gi;
function linkify(root) {
  var walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), nodes = [], n;
  while ((n = walk.nextNode())) if (!(n.parentNode.closest && n.parentNode.closest('a'))) nodes.push(n);
  nodes.forEach(function (node) {
    var text = node.nodeValue, m, last = 0, frag = null;
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(text))) {
      var url = m[0];
      // Trailing punctuation belongs to the sentence ("see https://a.com."), unless it closes a ( in the URL.
      while (/[.,;:!?'")\]]$/.test(url)) {
        var c = url.slice(-1);
        if (c === ')' && (url.match(/\(/g) || []).length >= (url.match(/\)/g) || []).length) break;
        url = url.slice(0, -1);
      }
      if (!/[\w/]/.test(url.slice(-1)) || url.length < 5) continue;
      frag = frag || document.createDocumentFragment();
      frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      var a = document.createElement('a');
      a.href = /^www\./i.test(url) ? 'https://' + url : url;
      a.textContent = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer nofollow';
      frag.appendChild(a);
      last = m.index + url.length;
      URL_RE.lastIndex = last;
    }
    if (!frag) return;
    frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode.replaceChild(frag, node);
  });
}
document.querySelectorAll('code[data-hl]').forEach(linkify);
var SUBSET = ['python','javascript','typescript','java','c','cpp','csharp','go','rust','kotlin','swift','php','ruby','sql','bash','json','yaml','xml','css','scss','markdown','diff'];
// Cheap, high-confidence hints first; highlight.js auto-detect (over SUBSET) for the rest.
var HINTS = [
  ['json', function (s) { if (!/^\s*[\[{]/.test(s)) return false; try { JSON.parse(s); return true; } catch (e) { return false; } }],
  ['php', /<\?php/],
  ['python', /^\s*(def \w+\(.*\)\s*(->.*)?:|class \w+(\(.*\))?:|from [\w.]+ import |import \w+(\s+as \w+)?\s*$|if __name__ ==)/m],
  ['matlab', /\b(disp|fprintf|linspace|zeros|ones|meshgrid|subplot|xlabel|ylabel|imshow|imread|numel|fftshift)\s*\(.*\)\s*;|^\s*function\s+(\[[^\]]*\]|\w+)\s*=\s*\w+\s*\(|^\s*%[^\n]*\n[\s\S]*\bend\s*$|\.\^/m],
  ['typescript', /^\s*(interface \w+|type \w+\s*=)|:\s*(string|number|boolean|any|void)\b[^:]*[;,)=]/m],
  ['java', /\b(public|private|protected)\s+(static\s+)?(final\s+)?(class|void|int|String|boolean)\b|System\.out\./],
  ['go', /^\s*package \w+\s*$[\s\S]*\bfunc\b|^\s*func (\(\w+ \*?\w+\) )?\w+\(/m],
  ['rust', /^\s*(fn \w+|let mut |impl |use \w+::)|println!\(/m],
  ['cpp', /^\s*#include\s*[<"]|std::/m],
  ['javascript', /^\s*(import .+ from |export (default|const|function|class) |const \w+ = require\()|console\.log\(|\bdocument\.\w+|=>\s*[{(]?/m],
  ['bash', /^#!.*\b(ba|z)?sh\b|^\s*(sudo|apt(-get)?|brew|npm|npx|pip3?|curl|wget|git|chmod|mkdir|docker) \S/m],
  ['sql', /^\s*(SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE TABLE|ALTER TABLE)\b/im],
  ['yaml', function (s) { return (s.match(/^\s*[\w.-]+:(\s|$)/gm) || []).length >= 2 && /^\s+[\w.-]+:/m.test(s) && !/[{};]/.test(s); }],
  ['css', /^[^{}\n]*[.#]?[\w-]+[^{}\n]*\{\s*[\w-]+\s*:[^}]*\}?/m],
  ['xml', /^\s*<(!DOCTYPE|html|\?xml|svg|div|[a-z]+[\s>])/i],
];
function detect(s) {
  var lines = s.split('\n').filter(function (l) { return l.trim(); });
  if (!lines.length || s.length > 500000) return null;
  for (var i = 0; i < HINTS.length; i++) {
    var h = HINTS[i][1];
    if (typeof h === 'function' ? h(s) : h.test(s)) return HINTS[i][0];
  }
  var strong = /^\s*(def|class|import|from|return|const|let|var|function|fn|func|package|public|private|static|using|namespace|for|while|if|elif|else|try|catch|struct|impl|interface|async|await)\b|[;{}]\s*$|^\s*[})\]]|=>|==|!=|:=|->|\+=/;
  var weak = /[(){}\[\];=<>]|:\s*$|^\s{2,}\S|^\t/;
  var s1 = 0, s2 = 0;
  lines.forEach(function (l) { var w = weak.test(l); if (w && strong.test(l)) s1++; if (w) s2++; });
  return s1 >= 1 && (s1 + s2) / (2 * lines.length) >= 0.4 ? '' : null; // '' = code, language unknown
}
function hl() {
  document.querySelectorAll('code[data-hl]').forEach(function (el) {
    var src = el.textContent, want = el.getAttribute('data-hl'), known = !!(want && hljs.getLanguage(want)), lang = want, r;
    if (!known) {
      lang = detect(src);
      if (lang === null) return; // prose: leave it plain
    }
    try { r = lang && hljs.getLanguage(lang) ? hljs.highlight(src, { language: lang, ignoreIllegals: true }) : hljs.highlightAuto(src, SUBSET); }
    catch (e) { return; }
    el.innerHTML = r.value;
    el.classList.add('hljs');
    el.parentNode.classList.add('code');
    linkify(el);
    var tag = el.parentNode.previousElementSibling, def = hljs.getLanguage(r.language || lang);
    if (tag && tag.classList.contains('lang') && def) {
      tag.textContent = def.name + (known ? '' : ' · detected');
      tag.hidden = false;
    }
  });
}
</script>
<script src="${HLJS}/highlight.min.js"></script>
${["matlab", "latex", "dart", "powershell", "dockerfile", "scala"].map((l) => `<script src="${HLJS}/languages/${l}.min.js"></script>`).join("\n")}
<script>hl()</script>`;

// "Download all": fetch each file and zip it in the browser with client-zip, so the Worker
// only streams (no CPU-heavy zipping). Each fetch counts as a download for one-time drops.
const ZIP_JS = `
import { downloadZip } from "${CLIENT_ZIP}";
var mf = JSON.parse(document.getElementById("mf").textContent), all = document.getElementById("all"), label = all.textContent;
all.onclick = async function () {
  all.disabled = true;
  try {
    var gen = async function* () {
      for (var i = 0; i < mf.files.length; i++) {
        all.textContent = "Zipping " + (i + 1) + "/" + mf.files.length + "\\u2026";
        var r = await fetch("?f=" + i);
        if (!r.ok) throw new Error(mf.files[i].n + ": " + (await r.text()).trim());
        yield { name: mf.files[i].n, input: r };
      }
    };
    var blob = await downloadZip(gen()).blob();
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = mf.name + ".zip";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    all.textContent = mf.once ? "Downloaded. This drop is now deleted." : label;
    all.disabled = mf.once;
  } catch (e) {
    alert("Download failed: " + e.message);
    all.textContent = label;
    all.disabled = false;
  }
};`;

// Shown to the uploader right after dropping; never reveals or burns the content.
function sentBody(name, head) {
  const m = head.customMetadata;
  const what = m.kind === "text" ? "Text" : m.kind === "multi" ? `${m.count} files` : esc(m.filename);
  const first = m.kind === "text" ? "first view" : m.kind === "multi" ? "\u201cDownload all\u201d, or once every file is downloaded" : "first download";
  const note =
    m.once === "1"
      ? `It will be deleted after the ${first} (or in 7 days if nobody opens it).`
      : `Expires in ${fmtLeft(Number(m.expires) - Date.now())}.`;
  return `<h1>/${esc(name)}</h1>
<div class="card"><p style="margin:0 0 4px;font-weight:600;word-break:break-all">${what} dropped</p>
<p class="mute" style="margin:0">${note}</p></div>
${copyLink()}`;
}

const copyLink = () => `<div class="row" style="margin-top:16px">
<button class="ghost" onclick="navigator.clipboard.writeText(location.origin+location.pathname).then(()=>this.textContent='Link copied')">Copy link</button>
</div>`;
