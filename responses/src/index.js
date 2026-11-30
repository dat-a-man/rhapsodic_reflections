/**
 * Hearts and comments for Rhapsodic Reflections.
 *
 * The site itself is fixed pages on GitHub Pages; this small Cloudflare
 * Worker is the part that listens. It keeps, in a Cloudflare D1 database:
 *   - one heart per reader per essay (a reader is a random id kept in their browser)
 *   - comments: a name and some words, shown under the essay straight away
 *
 *   GET  /responses?page=/reflections/yes/&visitor=…   hearts, comments, and whether this reader has hearted
 *   POST /heart     { page, visitor, on }                add or take back a heart
 *   POST /comments  { page, name, body, website }        add a comment ("website" is a trap for bots)
 *   GET  /admin?key=…                                    private page listing comments, with Delete buttons
 */

const LIMITS = {
  name: 60,
  body: 4000,
  links: 2,
  // [how many, within how many seconds] from one connection
  comments: [[4, 10 * 60], [20, 24 * 60 * 60]],
  hearts: [[60, 60 * 60]],
};

const PAGE = /^\/[a-z0-9][a-z0-9\/._-]{0,199}$/;
const VISITOR = /^[A-Za-z0-9-]{8,64}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const fromSite = allowed.includes(origin);
    const cors = fromSite ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : { Vary: "Origin" };

    try {
      if (url.pathname === "/admin" && request.method === "GET") return await adminPage(env, url);
      if (url.pathname === "/admin/delete" && request.method === "POST") return await adminDelete(env, request);

      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            ...cors,
            "Access-Control-Allow-Methods": "GET, POST",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "86400",
          },
        });
      }

      if (url.pathname === "/responses" && request.method === "GET") {
        return await read(env, url, cors);
      }

      if (request.method === "POST" && (url.pathname === "/heart" || url.pathname === "/comments")) {
        if (!fromSite) return json({ error: "Comments can only be left on the site itself." }, 403, cors);
        const input = await readJson(request);
        if (!input) return json({ error: "That didn't come through properly. Please try again." }, 400, cors);
        const who = await connectionId(env, request);
        return url.pathname === "/heart"
          ? await heart(env, input, who, cors)
          : await comment(env, input, who, cors);
      }

      return json({ error: "Not found." }, 404, cors);
    } catch (error) {
      console.error(error);
      return json({ error: "Something went wrong on our side. Please try again in a moment." }, 500, cors);
    }
  },

  async scheduled(event, env) {
    await tidy(env);
  },
};

/* ── Reading ─────────────────────────────────────────────────────────── */

async function read(env, url, cors) {
  const page = url.searchParams.get("page") || "";
  const visitor = url.searchParams.get("visitor") || "";
  if (!validPage(page)) return json({ error: "Unknown page." }, 400, cors);

  const [hearts, mine, comments] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) AS n FROM hearts WHERE page = ?").bind(page),
    env.DB.prepare("SELECT 1 AS yes FROM hearts WHERE page = ? AND visitor = ?").bind(page, VISITOR.test(visitor) ? visitor : ""),
    env.DB.prepare("SELECT id, name, body, created_at AS at FROM comments WHERE page = ? ORDER BY id LIMIT 500").bind(page),
  ]);

  return json(
    {
      hearts: hearts.results[0].n,
      hearted: mine.results.length > 0,
      comments: comments.results,
    },
    200,
    { ...cors, "Cache-Control": "no-store" },
  );
}

/* ── Hearts ──────────────────────────────────────────────────────────── */

async function heart(env, input, who, cors) {
  const page = String(input.page || "");
  const visitor = String(input.visitor || "");
  if (!validPage(page) || !VISITOR.test(visitor)) return json({ error: "Unknown page." }, 400, cors);
  if (await tooMany(env, who, "heart", LIMITS.hearts)) {
    return json({ error: "That's a lot of hearts. Please try again a little later." }, 429, cors);
  }

  const on = input.on !== false;
  const change = on
    ? env.DB.prepare("INSERT OR IGNORE INTO hearts (page, visitor, created_at) VALUES (?, ?, ?)").bind(page, visitor, now())
    : env.DB.prepare("DELETE FROM hearts WHERE page = ? AND visitor = ?").bind(page, visitor);

  const [, , count] = await env.DB.batch([
    change,
    note(env, who, "heart"),
    env.DB.prepare("SELECT count(*) AS n FROM hearts WHERE page = ?").bind(page),
  ]);
  return json({ hearts: count.results[0].n, hearted: on }, 200, cors);
}

/* ── Comments ────────────────────────────────────────────────────────── */

async function comment(env, input, who, cors) {
  const page = String(input.page || "");
  if (!validPage(page)) return json({ error: "Unknown page." }, 400, cors);

  // A hidden field people never see. Bots fill in every box they find; pretend it worked.
  if (String(input.website || "").trim()) {
    return json({ comment: { id: 0, name: cleanName(input.name), body: cleanBody(input.body), at: now() } }, 201, cors);
  }

  const name = cleanName(input.name);
  const body = cleanBody(input.body);
  if (!name) return json({ error: "Please write your name first." }, 400, cors);
  if (name.length > LIMITS.name) return json({ error: `Please keep your name under ${LIMITS.name} letters.` }, 400, cors);
  if (!body) return json({ error: "Please write a comment first." }, 400, cors);
  if (body.length > LIMITS.body) return json({ error: "That comment is very long. Please shorten it a little." }, 400, cors);
  if ((body.match(/https?:\/\/|www\./gi) || []).length > LIMITS.links) {
    return json({ error: `Please include no more than ${LIMITS.links} links.` }, 400, cors);
  }

  // Pressed "Post" twice? Hand back the comment that's already there.
  const twin = await env.DB.prepare(
    "SELECT id, name, body, created_at AS at FROM comments WHERE page = ? AND who = ? AND body = ? AND created_at > ? LIMIT 1",
  ).bind(page, who, body, new Date(Date.now() - 10 * 60 * 1000).toISOString()).first();
  if (twin) return json({ comment: twin }, 200, cors);

  if (await tooMany(env, who, "comment", LIMITS.comments)) {
    return json({ error: "Thank you for all your comments! Please wait a little before posting another." }, 429, cors);
  }

  const at = now();
  const [saved] = await env.DB.batch([
    env.DB.prepare("INSERT INTO comments (page, name, body, created_at, who) VALUES (?, ?, ?, ?, ?) RETURNING id").bind(page, name, body, at, who),
    note(env, who, "comment"),
  ]);
  return json({ comment: { id: saved.results[0].id, name, body, at } }, 201, cors);
}

function cleanName(value) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanBody(value) {
  return String(value || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ── Keeping things fair ─────────────────────────────────────────────── */

// A stand-in for the reader's internet address: scrambled with the secret key,
// so the address itself is never stored.
async function connectionId(env, request) {
  const address = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ADMIN_KEY || "unset"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(address));
  return [...new Uint8Array(mac)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function tooMany(env, who, kind, windows) {
  const nowMs = Date.now();
  for (const [count, seconds] of windows) {
    const row = await env.DB.prepare("SELECT count(*) AS n FROM events WHERE who = ? AND kind = ? AND at > ?")
      .bind(who, kind, nowMs - seconds * 1000)
      .first();
    if (row.n >= count) return true;
  }
  return false;
}

function note(env, who, kind) {
  return env.DB.prepare("INSERT INTO events (who, kind, at) VALUES (?, ?, ?)").bind(who, kind, Date.now());
}

// Once a day: forget the record of who posted when, after two days.
async function tidy(env) {
  await env.DB.prepare("DELETE FROM events WHERE at < ?").bind(Date.now() - 2 * 24 * 60 * 60 * 1000).run();
}

/* ── The private page ────────────────────────────────────────────────── */

async function adminPage(env, url) {
  const key = url.searchParams.get("key") || "";
  if (!(await isAdmin(env, key))) return new Response("Not found.", { status: 404 });

  const { results } = await env.DB.prepare(
    "SELECT id, page, name, body, created_at AS at FROM comments ORDER BY id DESC LIMIT 500",
  ).all();
  const site = String(env.SITE_URL || "").replace(/\/+$/, "");
  const deleted = url.searchParams.get("deleted");

  const rows = results.map((c) => `
    <li>
      <p class="meta"><strong>${esc(c.name)}</strong> on <a href="${esc(site + c.page)}">${esc(c.page)}</a> · ${esc(readable(c.at))}</p>
      <p class="body">${esc(c.body)}</p>
      <form method="post" action="/admin/delete" onsubmit="return confirm('Delete this comment by ${esc(jsString(c.name))}?')">
        <input type="hidden" name="key" value="${esc(key)}">
        <input type="hidden" name="id" value="${c.id}">
        <button type="submit">Delete</button>
      </form>
    </li>`).join("");

  const html = `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>Comments · Rhapsodic Reflections</title>
<style>
  body { margin: 0; padding: 1.5rem 1rem 3rem; background: #fbf6ec; color: #2b1f18; font: 1.1rem/1.5 Georgia, serif; }
  main { max-width: 40rem; margin: 0 auto; }
  h1 { color: #5a1424; font-weight: normal; }
  ol { list-style: none; padding: 0; }
  li { padding: 1rem 0; border-top: 1px solid #dccdb1; }
  .meta { margin: 0; color: #5c4b3f; font-size: 0.95rem; }
  .body { margin: 0.4rem 0 0.6rem; white-space: pre-line; }
  a { color: #7a1d31; }
  button { font: inherit; font-size: 0.95rem; padding: 0.3rem 0.9rem; border: 1px solid #7a1d31; border-radius: 2px; background: #fff; color: #7a1d31; cursor: pointer; }
  button:hover { background: #5a1424; color: #fbf6ec; }
  .done { padding: 0.6rem 1rem; background: #f3ebda; }
</style>
</head>
<body>
<main>
  <h1>Comments</h1>
  ${deleted ? `<p class="done">The comment was deleted.</p>` : ""}
  <p>${results.length ? `${results.length} comment${results.length === 1 ? "" : "s"}, newest first.` : "No comments yet."} Keep the address of this page private: anyone who has it can delete comments.</p>
  <ol>${rows}</ol>
</main>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" },
  });
}

async function adminDelete(env, request) {
  const form = await request.formData().catch(() => null);
  const key = String(form?.get("key") || "");
  if (!(await isAdmin(env, key))) return new Response("Not found.", { status: 404 });
  const id = Number(form.get("id"));
  if (Number.isInteger(id) && id > 0) await env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
  return Response.redirect(`${new URL(request.url).origin}/admin?key=${encodeURIComponent(key)}&deleted=1`, 303);
}

async function isAdmin(env, key) {
  const secret = String(env.ADMIN_KEY || "");
  if (secret.length < 16 || !key) return false;
  const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(key), digest(secret)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/* ── Small helpers ───────────────────────────────────────────────────── */

function validPage(page) {
  return PAGE.test(page) && !page.includes("..");
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 20000) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function json(value, status, headers) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

function now() {
  return new Date().toISOString();
}

function readable(iso) {
  try {
    return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
  } catch {
    return iso;
  }
}

function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function jsString(text) {
  return String(text).replace(/[\\'"\n\r<>&]/g, " ");
}
