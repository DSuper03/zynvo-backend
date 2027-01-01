/**
 * Minimal in-memory stand-in for the Prisma client, covering the query shapes
 * used by the core-team, auth and participant-CSV routes. `select`/`include`
 * are ignored (full rows are returned); relations are not resolved.
 */
import { randomUUID } from 'node:crypto';

type Row = Record<string, any>;

const OPERATORS = ['equals', 'contains', 'in', 'gt', 'gte', 'lt', 'lte', 'not', 'mode'];

const isOperatorObject = (v: any) =>
  v && typeof v === 'object' && !(v instanceof Date) && Object.keys(v).some((k) => OPERATORS.includes(k));

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === 'OR') { if (!(cond as Row[]).some((w) => matches(row, w))) return false; continue; }
    if (key === 'AND') { if (!(cond as Row[]).every((w) => matches(row, w))) return false; continue; }
    const value = row[key];
    if (cond === null) { if (value != null) return false; continue; }
    if (cond instanceof Date) { if (!(value instanceof Date) || value.getTime() !== cond.getTime()) return false; continue; }
    if (typeof cond === 'object' && !Array.isArray(cond)) {
      // relation list filters, e.g. { heads: { some: { userId } } }
      if (Array.isArray(value) && ('some' in cond || 'none' in cond)) {
        if ('some' in cond && !value.some((r: Row) => matches(r, cond.some))) return false;
        if ('none' in cond && value.some((r: Row) => matches(r, cond.none))) return false;
        continue;
      }
      if (key === 'event' && value) {
        if (!matches(value, cond)) return false;
        continue;
      }
      if (!isOperatorObject(cond)) {
        // compound unique key, e.g. { userId_clubId: { userId, clubId } }
        if (!matches(row, cond)) return false;
        continue;
      }
      const ci = cond.mode === 'insensitive';
      const norm = (x: any) => (ci && typeof x === 'string' ? x.toLowerCase() : x);
      if ('equals' in cond && norm(value) !== norm(cond.equals)) return false;
      if ('contains' in cond && !(typeof value === 'string' && norm(value).includes(norm(cond.contains)))) return false;
      if ('in' in cond && !cond.in.map(norm).includes(norm(value))) return false;
      if ('gt' in cond && !(value > cond.gt)) return false;
      if ('gte' in cond && !(value >= cond.gte)) return false;
      if ('lt' in cond && !(value < cond.lt)) return false;
      if ('lte' in cond && !(value <= cond.lte)) return false;
      if ('not' in cond && value === cond.not) return false;
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
}

type UniqueCheck = (rows: Row[], candidate: Row) => boolean;

class Model {
  rows: Row[] = [];
  constructor(private defaults: () => Row = () => ({}), private conflicts: UniqueCheck[] = []) {}

  private conflict(candidate: Row, self?: Row) {
    const others = this.rows.filter((r) => r !== self);
    if (this.conflicts.some((check) => check(others, candidate))) {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    }
  }

  async findUnique({ where }: Row) { return this.rows.find((r) => matches(r, where)) ?? null; }
  async findFirst({ where }: Row = {}) { return this.rows.find((r) => matches(r, where)) ?? null; }
  async findMany({ where }: Row = {}) { return this.rows.filter((r) => matches(r, where)); }
  async count({ where }: Row = {}) { return this.rows.filter((r) => matches(r, where)).length; }

  async groupBy({ by, where, take }: Row) {
    const field = by[0];
    const counts = new Map<any, number>();
    for (const r of this.rows.filter((r) => matches(r, where))) counts.set(r[field], (counts.get(r[field]) ?? 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, take ?? Infinity)
      .map(([value, n]) => ({ [field]: value, _count: { [field]: n } }));
  }

  async create({ data }: Row) {
    const row = { id: randomUUID(), ...this.defaults(), ...data };
    this.conflict(row);
    this.rows.push(row);
    return row;
  }

  async createMany({ data }: Row) {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) await this.create({ data: item });
    return { count: items.length };
  }

  async update({ where, data }: Row) {
    const row = this.rows.find((r) => matches(r, where));
    if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
    this.conflict({ ...row, ...data }, row);
    Object.assign(row, data);
    return row;
  }

  async updateMany({ where, data }: Row) {
    const hits = this.rows.filter((r) => matches(r, where));
    for (const row of hits) {
      this.conflict({ ...row, ...data }, row);
      for (const [key, value] of Object.entries(data)) {
        row[key] = typeof value?.increment === 'number' ? row[key] + value.increment : value;
      }
    }
    return { count: hits.length };
  }

  async upsert({ where, create, update }: Row) {
    const row = this.rows.find((r) => matches(r, where));
    if (row) { Object.assign(row, update); return row; }
    return this.create({ data: create });
  }

  async delete({ where }: Row) {
    const i = this.rows.findIndex((r) => matches(r, where));
    if (i < 0) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
    return this.rows.splice(i, 1)[0];
  }

  async deleteMany({ where }: Row = {}) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !matches(r, where));
    return { count: before - this.rows.length };
  }
}

// Clubs expose heads (with user), parentClub and subClubs as resolved relations.
class ClubsModel extends Model {
  constructor(defaults: () => Row, private decorate: (row: Row) => Row) { super(defaults); }
  private view() { return this.rows.map((r) => this.decorate(r)); }
  // Top-level `select` is applied (nested selects are not), so responses carry
  // only the fields the real query would return.
  private pick(row: Row | undefined, select?: Row) {
    if (!row) return null;
    if (!select) return row;
    return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
  }
  async findUnique({ where, select }: Row) { return this.pick(this.view().find((r) => matches(r, where)), select); }
  async findFirst({ where, select }: Row = {}) { return this.pick(this.view().find((r) => matches(r, where)), select); }
  async findMany({ where, select }: Row = {}) { return this.view().filter((r) => matches(r, where)).map((r) => this.pick(r, select)); }
  async count({ where }: Row = {}) { return this.view().filter((r) => matches(r, where)).length; }
}

// event.club is a required relation: resolve it when a query selects it, like Prisma does.
class EventModel extends Model {
  constructor(private clubs: () => Model) {
    super(() => ({ attendees: [] }));
  }

  async findUnique(args: Row) {
    const row = await super.findUnique(args);
    if (row && args.select?.club) return { ...row, club: await this.clubs().findUnique({ where: { id: row.clubId } }) };
    return row;
  }
}

export function createFakePrisma() {
  const db = {
    user: new Model(
      () => ({ createdAt: new Date(), sessionVersion: 0, isVerified: false, clubId: null, profileAvatar: null, name: null, clerkId: null }),
      [(rows, c) => rows.some((r) => r.email === c.email)],
    ),
    clubs: new ClubsModel(() => ({
      coremember1: 'none', coremember2: 'none', coremember3: 'none', createdAt: new Date(), parentClubId: null,
    }), (row) => ({
      ...row,
      heads: db.clubHead.rows.filter((h) => h.clubId === row.id)
        .map((h) => ({ ...h, user: db.user.rows.find((u) => u.id === h.userId) ?? null })),
      parentClub: row.parentClubId ? db.clubs.rows.find((c) => c.id === row.parentClubId) ?? null : null,
      subClubs: db.clubs.rows.filter((c) => c.parentClubId === row.id),
      members: db.user.rows.filter((u) => u.clubId === row.id),
      memberships: db.userClubMembership.rows.filter((m) => m.clubId === row.id)
        .map((m) => ({ user: db.user.rows.find((u) => u.id === m.userId) ?? null })),
    })),
    clubHead: new Model(
      () => ({ title: 'Club Head', createdAt: new Date(), addedById: null }),
      [(rows, c) => rows.some((r) => r.clubId === c.clubId && r.userId === c.userId)],
    ),
    clubLinkRequest: new Model(
      () => ({ status: 'PENDING', createdAt: new Date(), decidedAt: null, decidedById: null }),
      // partial unique index: one PENDING request per child club
      [(rows, c) => c.status === 'PENDING' && rows.some((r) => r.status === 'PENDING' && r.childClubId === c.childClubId)],
    ),
    clubCoreInvite: new Model(
      () => ({ status: 'PENDING', createdAt: new Date() }),
      // partial unique index: (clubId, email) WHERE status = 'PENDING'
      [(rows, c) => c.status === 'PENDING' &&
        rows.some((r) => r.status === 'PENDING' && r.clubId === c.clubId && r.email === c.email)],
    ),
    clubHeadInvite: new Model(
      () => ({ status: 'PENDING', createdAt: new Date(), title: 'Club Head', makeFounder: false, replacesUserId: null }),
      [(rows, c) => c.status === 'PENDING' &&
        rows.some((r) => r.status === 'PENDING' && r.clubId === c.clubId && r.email === c.email)],
    ),
    userClubMembership: new Model(() => ({ joinedAt: new Date() })),
    collegeIdCheck: new Model(() => ({ createdAt: new Date() })),
    notification: new Model(() => ({ read: false, createdAt: new Date() })),
    deviceToken: new Model(),
    // `attendees` is a relation the fake does not resolve; default it to none.
    event: new EventModel(() => db.clubs),
    eventCustomQuestion: new Model(),
    userEvents: new Model(() => ({ joinedAt: new Date() })),
    registrationAnswer: new Model(),
    speakers: new Model(),
    createPost: new Model(),
    async $transaction(arg: any) {
      if (Array.isArray(arg)) return Promise.all(arg);
      return arg(db);
    },
  };
  return db;
}

export type FakePrisma = ReturnType<typeof createFakePrisma>;
