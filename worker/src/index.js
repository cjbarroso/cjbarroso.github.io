// Relay de solo lectura de los posts de Substack de cjbarroso.
// Un cron los baja y los guarda en KV; GET / devuelve la lista. La URL esta fija: no es un proxy abierto.
const ARCHIVE = "https://cjbarroso.substack.com/api/v1/archive?sort=new";
const PAGE = 12;
const UA = "cjbarroso.com writing updater (Cloudflare Worker)";
// Si Substack deja la conexion colgada, sin limite el runtime corta el Worker antes de que se guarde el error.
const TIMEOUT_MS = 10000;

async function refresh(env) {
  const posts = [];
  // Substack devolvia una lista paginada con offset; ahora devuelve { posts, nextCursor }. Se aceptan los dos.
  let offset = 0;
  let cursor = null;
  for (;;) {
    // El formato nuevo rechaza offset (400): la primera pagina va sin paginacion y despues con cursor.
    const q = cursor ? `&cursor=${encodeURIComponent(cursor)}` : offset ? `&offset=${offset}` : "";
    const res = await fetch(`${ARCHIVE}&limit=${PAGE}${q}`, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      // El detalle distingue un bloqueo de Cloudflare (cf-mitigated: challenge) de un error de la API.
      const mitigated = res.headers.get("cf-mitigated");
      const text = (await res.text()).slice(0, 200).replace(/\s+/g, " ");
      throw new Error(`Substack respondio ${res.status}${mitigated ? ` (cf-mitigated: ${mitigated})` : ""}: ${text}`);
    }
    const data = await res.json();
    const page = Array.isArray(data) ? data : data && Array.isArray(data.posts) ? data.posts : null;
    if (!page) throw new Error("respuesta inesperada de la API de Substack");
    for (const p of page) {
      posts.push({
        title: p.title,
        canonical_url: p.canonical_url,
        post_date: p.post_date,
        subtitle: p.subtitle,
        description: p.description,
      });
    }
    if (Array.isArray(data)) {
      if (page.length < PAGE) break;
      offset += PAGE;
    } else {
      cursor = data.nextCursor;
      if (!cursor || !page.length) break;
    }
  }
  if (!posts.length) throw new Error("Substack no devolvio posts");
  // Si falla algo antes de este punto, KV conserva la ultima copia buena.
  await env.SUBSTACK.put("posts", JSON.stringify({ updated: new Date().toISOString(), posts }));
  await env.SUBSTACK.delete("last_error");
}

// El cron corre sin nadie mirando: el error se loguea y se guarda en KV para que GET / lo muestre.
async function refreshLogged(env) {
  // Marca cada intento: si last_attempt avanza pero no hay posts ni error, el Worker se corta a mitad de camino;
  // si no avanza, el cron no se esta disparando.
  await env.SUBSTACK.put("last_attempt", new Date().toISOString());
  try {
    await refresh(env);
  } catch (err) {
    const error = String((err && err.message) || err);
    console.error(`refresh fallo: ${error}`);
    await env.SUBSTACK.put("last_error", JSON.stringify({ at: new Date().toISOString(), error }));
    throw err; // la ejecucion del cron queda marcada como fallida en el dashboard
  }
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refreshLogged(env));
  },

  async fetch(request, env) {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    let body = await env.SUBSTACK.get("posts");
    if (!body) {
      try {
        await refreshLogged(env);
        body = await env.SUBSTACK.get("posts");
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err.message || err) }), {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      }
    }
    const [lastError, lastAttempt] = await Promise.all([env.SUBSTACK.get("last_error"), env.SUBSTACK.get("last_attempt")]);
    if (lastError || lastAttempt) {
      body = JSON.stringify({
        ...JSON.parse(body),
        ...(lastAttempt && { last_attempt: lastAttempt }),
        ...(lastError && { last_error: JSON.parse(lastError) }),
      });
    }
    return new Response(body, { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } });
  },
};
