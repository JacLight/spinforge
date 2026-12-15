/**
 * Source-of-truth registry for AI employees, in KeyDB.
 *
 *   employee:<customerId>:<employeeId>     JSON record
 *   customer:<customerId>:employees        SET of employeeIds
 *
 * The record never stores the employee's raw AppMint password — only a
 * reference to where the runtime reads it (a Vault path or an env the job
 * carries). Credentials flow to the agent job at deploy time, not the API.
 */
const crypto = require('crypto');

class EmployeeRegistry {
  constructor(redis, { logger } = {}) {
    this.redis = redis;
    this.logger = logger || console;
  }

  _key(cid, id) { return `employee:${cid}:${id}`; }
  _setKey(cid) { return `customer:${cid}:employees`; }

  async create(customerId, input) {
    const id = input.employeeId || `emp_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const record = {
      employeeId: id,
      customerId,
      orgId: input.orgId,
      email: input.email,                 // the AppMint staff user's email
      name: input.name || input.email,
      appmintUrl: input.appmintUrl || 'https://appengine.appmint.io',
      profile: {
        persona: input.profile?.persona || '',
        tools: input.profile?.tools || [],
        model: input.profile?.model || '',
      },
      status: 'provisioning',
      createdAt: now,
      updatedAt: now,
    };
    await this.redis.set(this._key(customerId, id), JSON.stringify(record));
    await this.redis.sAdd(this._setKey(customerId), id);
    await this.redis.sAdd('employees:all', `${customerId}|${id}`); // admin cross-customer view
    return record;
  }

  // Every employee across all customers — for the admin console.
  async listAll() {
    const refs = await this.redis.sMembers('employees:all');
    const out = [];
    for (const ref of refs) {
      const [cid, id] = ref.split('|');
      const rec = await this.get(cid, id);
      if (rec) out.push(rec);
    }
    return out;
  }

  async get(customerId, id) {
    const raw = await this.redis.get(this._key(customerId, id));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  async list(customerId) {
    const ids = await this.redis.sMembers(this._setKey(customerId));
    const out = [];
    for (const id of ids) {
      const rec = await this.get(customerId, id);
      if (rec) out.push(rec);
    }
    return out;
  }

  async patch(customerId, id, fields) {
    const rec = await this.get(customerId, id);
    if (!rec) return null;
    const next = { ...rec, ...fields, updatedAt: new Date().toISOString() };
    await this.redis.set(this._key(customerId, id), JSON.stringify(next));
    return next;
  }

  async remove(customerId, id) {
    await this.redis.del(this._key(customerId, id));
    await this.redis.sRem(this._setKey(customerId), id);
    await this.redis.sRem('employees:all', `${customerId}|${id}`);
  }
}

module.exports = EmployeeRegistry;
