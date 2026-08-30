/**
 * registry — delete images from the cluster's Docker registry (Distribution
 * v2) so removing a build/app reclaims registry space instead of leaking
 * every image ever built.
 *
 * Deleting a manifest frees it immediately; the underlying blobs are
 * reclaimed by the registry's garbage collector on its next run. If the
 * registry was started without `REGISTRY_STORAGE_DELETE_ENABLED=true`, the
 * DELETE returns 405 and we report it as a soft failure (nothing else
 * breaks — the image simply lingers until GC is enabled).
 */

const axios = require('axios');

const MANIFEST_ACCEPT = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.index.v1+json',
].join(', ');

// imageRef: "<host:port>/<name...>:<tag>" e.g.
// "192.168.88.171:5000/apps/cust/pipeline:b_01ABC"
function parseRef(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  const lastColon = ref.lastIndexOf(':');
  const lastSlash = ref.lastIndexOf('/');
  // A tag exists only if the last ':' comes after the last '/'
  if (lastColon <= lastSlash) return null;
  const tag = ref.slice(lastColon + 1);
  const rest = ref.slice(0, lastColon);       // <host>/<name>
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  return { host: rest.slice(0, slash), name: rest.slice(slash + 1), tag };
}

async function deleteImage(imageRef, { logger } = {}) {
  const log = logger || console;
  const p = parseRef(imageRef);
  if (!p) return { ok: false, reason: 'unparseable', ref: imageRef };

  const base = `http://${p.host}`;
  const http = axios.create({ timeout: 15_000, validateStatus: (s) => s < 500 });
  try {
    // Resolve the tag to its content digest — DELETE only works by digest.
    const man = await http.get(`${base}/v2/${p.name}/manifests/${encodeURIComponent(p.tag)}`, {
      headers: { Accept: MANIFEST_ACCEPT },
    });
    if (man.status === 404) return { ok: true, reason: 'already_gone', ref: imageRef };
    if (man.status >= 400) return { ok: false, reason: `manifest_status_${man.status}`, ref: imageRef };
    const digest = man.headers['docker-content-digest'];
    if (!digest) return { ok: false, reason: 'no_digest_header', ref: imageRef };

    const del = await http.delete(`${base}/v2/${p.name}/manifests/${digest}`);
    if (del.status === 405) return { ok: false, reason: 'delete_disabled', ref: imageRef };
    if (del.status === 404) return { ok: true, reason: 'already_gone', ref: imageRef };
    if (del.status >= 400) return { ok: false, reason: `delete_status_${del.status}`, ref: imageRef };
    return { ok: true, digest, ref: imageRef };
  } catch (err) {
    log.warn?.(`[registry] delete ${imageRef} failed: ${err.message}`);
    return { ok: false, reason: err.message, ref: imageRef };
  }
}

module.exports = { deleteImage, parseRef };
