// Minimal static server (zero dependencies) for local preview.
const ROOT = import.meta.dir;
const PORT = Number(process.env.PORT) || 5173;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url);
    let path = decodeURIComponent(url.pathname);
    if (path.endsWith("/")) path += "index.html";
    if (path.includes("..")) return new Response("Forbidden", { status: 403 });

    const file = Bun.file(ROOT + path);
    const type = MIME[path.slice(path.lastIndexOf("."))] ?? "application/octet-stream";

    return file.exists().then((ok) => {
      if (!ok) return new Response(`Not found: ${path}`, { status: 404 });
      return new Response(file, {
        headers: { "content-type": type, "cache-control": "no-store" },
      });
    });
  },
});

console.log(`Map Generator running at http://127.0.0.1:${PORT}`);
