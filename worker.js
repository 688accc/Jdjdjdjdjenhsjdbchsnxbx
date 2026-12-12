export default {
  async fetch(req, env) {
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
      "access-control-allow-headers": "x-key,content-type",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    let res;
    try { res = await this.handle(req, env); }
    catch (e) { res = new Response("Server error: " + (e && e.message || e), { status: 500 }); }
    res = new Response(res.body, res);
    for (const k in cors) res.headers.set(k, cors[k]);
    return res;
  },
  async handle(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === "/api/ping") return Response.json({ ok: true, bucket: !!env.BUCKET, key: !!env.UPLOAD_KEY });

    // Chunked upload (each request stays under Cloudflare's 100 MB limit)
    if (p.startsWith("/api/mp/")) {
      if (!env.BUCKET) return new Response("R2 bucket not connected. Run: npx wrangler r2 bucket create ipa-signer, then npx wrangler deploy", { status: 500 });
      if (env.UPLOAD_KEY && req.headers.get("x-key") !== env.UPLOAD_KEY)
        return new Response("unauthorized", { status: 401 });
      const sp = url.searchParams;
      if (p === "/api/mp/start" && req.method === "POST") {
        const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
        const up = await env.BUCKET.createMultipartUpload(`${id}/app.ipa`, {
          httpMetadata: { contentType: "application/octet-stream" },
        });
        return Response.json({ id, uploadId: up.uploadId });
      }
      const id = sp.get("id") || "";
      const uploadId = sp.get("uploadId") || "";
      if (!/^[a-f0-9]{16}$/.test(id) || !uploadId) return new Response("bad request", { status: 400 });
      const up = env.BUCKET.resumeMultipartUpload(`${id}/app.ipa`, uploadId);
      if (p === "/api/mp/part" && req.method === "PUT") {
        const part = await up.uploadPart(parseInt(sp.get("n"), 10), req.body);
        return Response.json({ partNumber: part.partNumber, etag: part.etag });
      }
      if (p === "/api/mp/finish" && req.method === "POST") {
        const parts = await req.json();
        await up.complete(parts);
        const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        const title = sp.get("title") || "App";
        const bid = sp.get("bid") || "com.example.app";
        const ver = sp.get("ver") || "1.0";
        const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array><dict><key>kind</key><string>software-package</string><key>url</key><string>${esc(url.origin)}/f/${id}/app.ipa</string></dict></array>
<key>metadata</key><dict><key>bundle-identifier</key><string>${esc(bid)}</string><key>bundle-version</key><string>${esc(ver)}</string><key>kind</key><string>software</string><key>title</key><string>${esc(title)}</string></dict>
</dict></array></dict></plist>`;
        await env.BUCKET.put(`${id}/manifest.plist`, manifest, { httpMetadata: { contentType: "text/xml" } });
        await env.BUCKET.put(`${id}/title.txt`, title);
        return Response.json({ id });
      }
      return new Response("not found", { status: 404 });
    }

    // Serve the manifest and the IPA
    const f = p.match(/^\/f\/([a-f0-9]{16})\/(app\.ipa|manifest\.plist)$/);
    if (f) {
      const obj = await env.BUCKET.get(`${f[1]}/${f[2]}`);
      if (!obj) return new Response("not found", { status: 404 });
      return new Response(obj.body, {
        headers: {
          "content-type": f[2] === "app.ipa" ? "application/octet-stream" : "text/xml",
          "content-length": obj.size,
          "cache-control": "no-store",
        },
      });
    }

    // Shareable install page: /i/<id>
    const i = p.match(/^\/i\/([a-f0-9]{16})$/);
    if (i) {
      const t = await env.BUCKET.get(`${i[1]}/title.txt`);
      if (!t) return new Response("not found", { status: 404 });
      const title = (await t.text()).replace(/[<>&"]/g, "");
      const link = `itms-services://?action=download-manifest&url=${encodeURIComponent(url.origin + "/f/" + i[1] + "/manifest.plist")}`;
      return new Response(
        `<!doctype html><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1"><title>Install ${title}</title>
<body style="font:18px -apple-system,sans-serif;text-align:center;padding:12vh 20px"><h2>${title}</h2>
<p><a href="${link}" style="display:inline-block;background:#0a62e0;color:#fff;padding:14px 32px;border-radius:30px;text-decoration:none;font-weight:600">Install</a></p>
<p style="font-size:14px;color:#666">Open in Safari on your iPhone, then trust the profile in Settings &gt; General &gt; VPN &amp; Device Management.</p></body>`,
        { headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }

    return new Response("IPA Signer upload server is running. Open your signer page and tap Upload.", { status: 200 });
  },
};
