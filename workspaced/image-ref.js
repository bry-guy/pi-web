// Workers are compared with the image they were created from, so a moving tag has to be turned into
// the digest it points to: then a new build of the tag makes idle workers outdated and they upgrade.

const ACCEPT = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"].join(", ");

/** The digest reference a public registry tag points to now. References that already name a digest are returned as is. */
export async function resolveImage(ref, { fetch = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  if (ref.includes("@sha256:")) return ref;
  const [, registry, repository, tag = "latest"] = /^([^/]+\.[^/]+)\/([^:@]+)(?::([\w][\w.-]*))?$/.exec(ref) || [];
  if (!registry) throw new Error(`cannot resolve image ${ref}: expected <registry>/<repository>[:tag]`);
  const get = async (url, init = {}) => {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`cannot resolve image ${ref}: ${registry} answered ${res.status}`);
    return res;
  };
  const { token } = await (await get(`https://${registry}/token?scope=repository:${repository}:pull`)).json();
  const res = await get(`https://${registry}/v2/${repository}/manifests/${tag}`, { method: "HEAD", headers: { accept: ACCEPT, authorization: `Bearer ${token}` } });
  const digest = res.headers.get("docker-content-digest");
  if (!/^sha256:[0-9a-f]{64}$/.test(digest || "")) throw new Error(`cannot resolve image ${ref}: no digest from ${registry}`);
  return `${registry}/${repository}@${digest}`;
}

/**
 * A copy of env whose WORKSPACE_IMAGE follows the tag's digest. A failed check keeps the last digest.
 * With none yet it throws: starting on the bare tag would recreate every idle worker.
 */
export async function followWorkspaceImage(env, { resolve = resolveImage, everyMs = 10 * 60_000, attempts = 5, retryMs = 5_000, log = console.log } = {}) {
  const ref = env.WORKSPACE_IMAGE;
  if (!ref || ref.includes("@sha256:")) return env;
  const followed = { ...env };
  for (let left = attempts; ; left--) {
    try { followed.WORKSPACE_IMAGE = await resolve(ref); break; } catch (error) {
      if (left <= 1) throw error;
      await new Promise(done => setTimeout(done, retryMs));
    }
  }
  log(`workspaced: ${ref} is ${followed.WORKSPACE_IMAGE}`);
  const check = async () => {
    try {
      const now = await resolve(ref);
      if (now !== followed.WORKSPACE_IMAGE) log(`workspaced: ${ref} moved to ${now}; idle workers upgrade to it`);
      followed.WORKSPACE_IMAGE = now;
    } catch (error) { log(`workspaced: ${error.message}; staying on ${followed.WORKSPACE_IMAGE}`); }
  };
  setInterval(check, everyMs).unref();
  return followed;
}
