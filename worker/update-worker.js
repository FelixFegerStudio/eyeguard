// Deploy with: wrangler deploy
// Serves the latest version info so the app can check for updates.
// Point it at your GitHub Releases API, or hardcode/update via KV.

export default {
  async fetch(request, env) {
    // Option A: hardcode (simplest, update manually per release)
    const latest = {
      version: "0.1.0",
      url: "https://github.com/YOUR_USERNAME/eyeguard/releases/latest"
    };

    // Option B (better): read from Workers KV so you can push updates
    // without redeploying the Worker. Uncomment if you bind a KV namespace
    // named LATEST in wrangler.toml.
    //
    // const kvVersion = await env.LATEST.get("version");
    // const kvUrl = await env.LATEST.get("url");
    // if (kvVersion) { latest.version = kvVersion; latest.url = kvUrl; }

    return new Response(JSON.stringify(latest), {
      headers: { "content-type": "application/json" }
    });
  }
};
