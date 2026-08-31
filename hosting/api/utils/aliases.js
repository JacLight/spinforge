/**
 * Alias uniqueness — single source of truth.
 *
 * An alias hostname belongs to EXACTLY ONE site. Every path that assigns
 * aliases (site create/update, customer update, rename, partner upsert) must
 * go through `reconcileAliases` so uniqueness is actually enforced — not
 * checked defensively somewhere downstream. Because this guarantees a
 * hostname can only ever point at one site, deletion can drop a site's
 * aliases unconditionally (`releaseAliases`) with no ownership check.
 *
 * `alias:<hostname>` -> `<primary-domain>` is the routing pointer the router
 * reads; keeping it globally unique is what makes the router deterministic.
 */

const norm = (list) =>
  [...new Set((list || []).map((a) => String(a || '').trim()).filter(Boolean))];

/**
 * Validate + apply a site's full desired alias set, enforcing global
 * uniqueness. Throws before mutating anything if any alias is taken:
 *   err.code === 'ALIAS_CONFLICT'  → alias already belongs to another site
 *   err.code === 'ALIAS_IS_PRIMARY'→ alias is another site's primary domain
 * (err carries `.alias` and, for conflicts, `.ownedBy`.)
 *
 * @param {object}   redis
 * @param {object}   opts
 * @param {string}   opts.domain        owning primary domain
 * @param {string[]} opts.newAliases    full desired alias set
 * @param {string[]} [opts.oldAliases]  previous set (dropped ones are released)
 * @param {string[]} [opts.ownedBy]     domains whose existing ownership counts
 *                                       as "ours" (e.g. the OLD domain during a
 *                                       rename, so we can re-point our own aliases)
 * @param {function} [opts.onClaim]     async (alias) => called after (re)claim
 * @param {function} [opts.onRelease]   async (alias) => called after release
 * @returns {Promise<string[]>} the applied alias set
 */
async function reconcileAliases(redis, { domain, newAliases = [], oldAliases = [], ownedBy = [], onClaim, onRelease } = {}) {
  const mine = new Set([domain, ...ownedBy]);
  const want = norm(newAliases);
  const wantSet = new Set(want);

  // 1. Validate the whole set up front — all-or-nothing, no partial writes.
  for (const a of want) {
    if (a === domain) continue;
    const owner = await redis.get(`alias:${a}`);
    if (owner && !mine.has(owner)) {
      const e = new Error(`Alias "${a}" is already in use by another site`);
      e.code = 'ALIAS_CONFLICT'; e.alias = a; e.ownedBy = owner;
      throw e;
    }
    if (await redis.exists(`site:${a}`)) {
      const e = new Error(`"${a}" is already a site's primary domain`);
      e.code = 'ALIAS_IS_PRIMARY'; e.alias = a;
      throw e;
    }
  }

  // 2. Release aliases dropped from the set (uniqueness guarantees ours).
  for (const a of norm(oldAliases)) {
    if (!wantSet.has(a)) {
      await redis.del(`alias:${a}`);
      if (onRelease) await onRelease(a);
    }
  }

  // 3. Claim / re-point.
  for (const a of want) {
    const prev = await redis.get(`alias:${a}`);
    await redis.set(`alias:${a}`, domain);
    if (prev !== domain && onClaim) await onClaim(a);
  }
  return want;
}

/**
 * Release every alias a site owns (on delete). Uniqueness is enforced on all
 * write paths, so these pointers are guaranteed to belong to `domain` — drop
 * them directly.
 */
async function releaseAliases(redis, { domain, aliases = [], onRelease } = {}) {
  for (const a of norm(aliases)) {
    await redis.del(`alias:${a}`);
    if (onRelease) await onRelease(a);
  }
}

module.exports = { reconcileAliases, releaseAliases, norm };
