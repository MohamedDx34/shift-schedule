'use strict';
const express = require('express');
const { E } = require('../errors');
const V = require('../validate');
const { requireAuth } = require('../middleware');
const { audit } = require('../audit');
const { nowISO, newOrderId, isManager, isAdmin } = require('../util');
const { loadSourceRecord } = require('./sources');
const Q = require('../query');

/*
 * Who sees what (same rule as the screens):
 *   Agent   -> their own orders
 *   Manager -> orders of their team (people without a team form a group of their own), plus their own
 *   Admin   -> everything
 * Order numbers are unique across ALL employees, whichever team they are on.
 */
module.exports = function ordersRoutes({ db, cfg }) {
  const r = express.Router();
  r.use(requireAuth);

  const orderById = (id) => Q.get(db, 'SELECT * FROM orders WHERE id = ?', id);
  const orderByNumber = (number, id) => Q.get(db, 'SELECT * FROM orders WHERE lower(number) = lower(?) AND id <> ?', number, id);
  const userById = (id) => Q.get(db, 'SELECT id, name, role, team_id, active FROM users WHERE id = ?', id);
  const isDone = (status) => V.COMPLETED_STATUSES.includes(status);

  const canSee = (user, o) =>
    isAdmin(user) || o.agent_id === user.id || (user.role === 'Manager' && (o.team_id ?? null) === (user.team_id ?? null));

  function shape(o, comments = []) {
    const out = {
      id: o.id, number: o.number, amount: o.amount_cents / 100, customerPhone: o.customer_phone,
      payment: o.payment, source: o.source, status: o.status,
      createdAt: o.created_at, completedAt: o.completed_at || null,
      agentId: o.agent_id, agentName: o.agent_name,
      comments: comments.map(shapeComment),
    };
    if (o.updated_at) out.updatedAt = o.updated_at;
    return out;
  }
  const shapeComment = (c) => ({ id: String(c.id), authorId: c.author_id, authorName: c.author_name, text: c.text, createdAt: c.created_at });
  const commentsOf = (id) => Q.all(db, 'SELECT * FROM order_comments WHERE order_id = ? ORDER BY id', id);

  // An order I may not see does not exist as far as I can tell.
  async function loadVisible(req) {
    const o = await orderById(V.str(req.params.id));
    if (!o || !canSee(req.user, o)) throw E.notFound('That order no longer exists.');
    return o;
  }

  function parseAmount(v) {
    let n;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string') {
      const s = v.replace(/[,\s]/g, '');
      if (!s) return { error: 'Enter the order amount.' };
      if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: 'Enter a valid amount.' };
      n = parseFloat(s);
    } else return { error: 'Enter the order amount.' };
    if (!Number.isFinite(n)) return { error: 'Enter a valid amount.' };
    const cents = Math.round(n * 100);
    if (Math.abs(n * 100 - cents) > 1e-6) return { error: 'Enter a valid amount.' };
    if (cents <= 0 || cents > cfg.maxOrderAmount * 100) return { error: `Amount must be more than 0 and at most ${cfg.maxOrderAmount.toLocaleString('en-US')}.` };
    return { cents };
  }

  /**
   * Reads and checks the order fields of a request. Creating needs them all; editing only checks what was sent.
   * Returns the columns that really change (`out`) and the per-field messages (`fields`).
   */
  async function readFields(body, existing) {
    const fields = {}, out = {};
    const creating = !existing;
    const has = (k) => V.hasOwn(body, k);

    if (creating || has('number')) {
      const number = V.clean(body.number);
      if (!number) fields.number = 'Enter the order number.';
      else if (number.length > 40) fields.number = 'Keep the order number to 40 characters or fewer.';
      else if (creating || number !== existing.number) out.number = number;
    }
    if (creating || has('amount')) {
      const a = parseAmount(body.amount);
      if (a.error) fields.amount = a.error;
      else if (creating || a.cents !== existing.amount_cents) out.amount_cents = a.cents;
    }
    if (creating || has('customerPhone')) {
      const raw = V.str(body.customerPhone).trim();
      const phone = raw.replace(/[\s\-().]/g, '');
      if (!raw) { if (creating || existing.customer_phone) fields.customerPhone = "Enter the customer's phone number."; }   // an old order without a phone may stay that way
      else if (!V.RE_ORDER_PHONE.test(phone)) fields.customerPhone = 'Enter a valid phone number (8 to 15 digits).';
      else if (creating || phone !== existing.customer_phone) out.customer_phone = phone;
    }
    if (creating || has('payment')) {
      if (!V.PAYMENTS.includes(body.payment)) fields.payment = 'Choose a payment type.';
      else if (creating || body.payment !== existing.payment) out.payment = body.payment;
    }
    if (creating || has('status')) {
      if (!V.STATUSES.includes(body.status)) fields.status = 'Choose the order status.';
      else if (creating || body.status !== existing.status) out.status = body.status;
    }
    // The source must be one the order form offers for this order's payment type (a source removed later
    // stays on old orders; it is only checked when the source or the payment type is being set).
    const payment = out.payment || (existing && existing.payment);
    const sourceSent = has('source');
    if (payment && (creating || (sourceSent && body.source !== existing.source) || out.payment !== undefined)) {
      const source = sourceSent ? V.str(body.source) : existing.source;
      const lists = V.effectiveSources(await loadSourceRecord(db));
      if (!source || !lists[payment].includes(source)) fields.source = 'Choose the order source.';
      else if (creating || source !== existing.source) out.source = source;
    }
    return { out, fields };
  }

  function dupMessage(viewer, number, other, ownerId) {
    if (other.agent_id === ownerId) return `Order ${number} already exists.`;
    if (canSee(viewer, other)) return `Order ${number} is already registered by ${other.agent_name}.`;
    return `Order ${number} is already registered by another employee.`;
  }

  /* ---------- list ---------- */
  r.get('/', async (req, res) => {
    const q = req.query;
    const clamp = (v, lo, hi, d) => { const n = parseInt(V.str(v), 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
    const limit = clamp(q.limit, 1, 500, 50), offset = clamp(q.offset, 0, 1e9, 0);

    const where = [], params = [];
    if (!isAdmin(req.user)) {
      if (req.user.role === 'Manager') { where.push('(o.team_id IS ? OR o.agent_id = ?)'); params.push(req.user.team_id ?? null, req.user.id); }
      else { where.push('o.agent_id = ?'); params.push(req.user.id); }
    }
    const statuses = V.str(q.status).split(',').filter((s) => V.STATUSES.includes(s));
    if (statuses.length) { where.push(`o.status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
    if (V.PAYMENTS.includes(V.str(q.payment))) { where.push('o.payment = ?'); params.push(q.payment); }
    if (V.str(q.source)) { where.push('o.source = ?'); params.push(V.str(q.source)); }
    if (V.str(q.agentId)) { where.push('o.agent_id = ?'); params.push(V.upper(q.agentId)); }
    if (q.completed === 'true' || q.completed === 'false') {
      const ph = V.COMPLETED_STATUSES.map(() => '?').join(',');
      where.push(`o.status ${q.completed === 'true' ? 'IN' : 'NOT IN'} (${ph})`); params.push(...V.COMPLETED_STATUSES);
    }
    const from = V.str(q.from), to = V.str(q.to);
    if (from) { where.push('o.created_at >= ?'); params.push(from); }
    if (to) { where.push('o.created_at <= ?'); params.push(/^\d{4}-\d{2}-\d{2}$/.test(to) ? `${to}T23:59:59.999Z` : to); }
    const search = V.clean(q.q);
    if (search) { where.push("(o.number LIKE ? ESCAPE '\\' OR o.customer_phone LIKE ? ESCAPE '\\')"); params.push(`%${V.likeEscape(search)}%`, `%${V.likeEscape(search)}%`); }

    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await Q.get(db, `SELECT COUNT(*) AS c FROM orders o ${clause}`, ...params)).c;
    const rows = await Q.all(db, `SELECT o.* FROM orders o ${clause} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`, ...params, limit, offset);

    const byOrder = new Map();
    if (q.withComments === '1' && rows.length) {
      const cs = await Q.all(db, `SELECT * FROM order_comments WHERE order_id IN (${rows.map(() => '?').join(',')}) ORDER BY id`, ...rows.map((o) => o.id));
      for (const c of cs) { if (!byOrder.has(c.order_id)) byOrder.set(c.order_id, []); byOrder.get(c.order_id).push(c); }
    }
    res.json({ items: rows.map((o) => shape(o, byOrder.get(o.id) || [])), total, limit, offset });
  });

  r.get('/:id', async (req, res) => {
    const o = await loadVisible(req);
    res.json({ order: shape(o, await commentsOf(o.id)) });
  });

  /* ---------- create ---------- */
  r.post('/', async (req, res) => {
    const b = req.body ?? {};
    const viewer = req.user;

    // A Manager can enter an order for someone on their team (the Admin for anyone); an Agent only for themselves.
    let owner = viewer;
    const asId = V.upper(b.agentId);
    if (asId && asId !== viewer.id) {
      if (!isManager(viewer)) throw E.forbidden('You can only create orders for yourself.');
      const target = await userById(asId);
      if (!target || !target.active) throw E.validation({ agentId: 'That employee no longer exists.' });
      if (!isAdmin(viewer) && (target.team_id ?? null) !== (viewer.team_id ?? null)) throw E.forbidden("That employee isn't on your team.");
      owner = target;
    }

    let id = newOrderId();
    if (V.hasOwn(b, 'id')) {
      id = V.str(b.id);
      if (!V.RE_ORDER_ID.test(id)) throw E.validation({ id: 'That order id is not valid.' });
    }
    const { out, fields } = await readFields(b, null);
    if (Object.keys(fields).length) throw E.validation(fields);
    if (await orderById(id)) throw E.conflict('duplicate_id', 'An order with that id already exists.');
    const dup = await orderByNumber(out.number, id);
    if (dup) throw E.validation({ number: dupMessage(viewer, out.number, dup, owner.id) });

    const now = nowISO();
    try {
      await Q.run(db, `INSERT INTO orders (id, number, amount_cents, customer_phone, payment, source, status, agent_id, agent_name, team_id, created_at, completed_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, out.number, out.amount_cents, out.customer_phone, out.payment, out.source, out.status,
        owner.id, owner.name, owner.team_id ?? null, now, isDone(out.status) ? now : null);
    } catch (e) {
      if (Q.isConstraintError(e)) throw E.validation({ number: `Order ${out.number} already exists.` });
      throw e;
    }
    await audit(db, req, owner.id === viewer.id ? 'Order created' : 'Order created (manager)', `order ${out.number}`);
    res.status(201).json({ order: shape(await orderById(id)) });
  });

  /* ---------- edit ---------- */
  r.patch('/:id', async (req, res) => {
    const existing = await loadVisible(req);
    const { out, fields } = await readFields(req.body ?? {}, existing);
    if (Object.keys(fields).length) throw E.validation(fields);
    if (out.number !== undefined) {
      const dup = await orderByNumber(out.number, existing.id);
      if (dup) throw E.validation({ number: dupMessage(req.user, out.number, dup, existing.agent_id) });
    }
    if (!Object.keys(out).length) return res.json({ order: shape(existing, await commentsOf(existing.id)) });

    const now = nowISO();
    const set = { ...out, updated_at: now };
    const wasDone = isDone(existing.status), nowDone = isDone(out.status ?? existing.status);
    if (nowDone && !wasDone) set.completed_at = now;       // finished: moves to Completed orders
    else if (!nowDone && wasDone) set.completed_at = null; // reopened: back to Active orders

    try {
      await Q.run(db, `UPDATE orders SET ${Object.keys(set).map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`, { ...set, id: existing.id });
    } catch (e) {
      if (Q.isConstraintError(e)) throw E.validation({ number: `Order ${out.number} already exists.` });
      throw e;
    }
    const after = await orderById(existing.id);
    await audit(db, req, existing.agent_id === req.user.id ? 'Order edited' : 'Order edited (manager)', `order ${after.number}`);
    res.json({ order: shape(after, await commentsOf(after.id)) });
  });

  r.delete('/:id', async (req, res) => {
    const o = await loadVisible(req);
    await Q.run(db, 'DELETE FROM orders WHERE id = ?', o.id);
    await audit(db, req, 'Order deleted', `order ${o.number}`);
    res.json({ ok: true });
  });

  /* ---------- comments ---------- */
  r.post('/:id/comments', async (req, res) => {
    const o = await loadVisible(req);
    const text = V.str((req.body ?? {}).text).trim();
    if (!text) throw E.validation({ text: 'Write a comment first.' });
    if (text.length > 500) throw E.validation({ text: 'Keep the comment to 500 characters or fewer.' });
    const now = nowISO();
    const info = await Q.run(db, 'INSERT INTO order_comments (order_id, author_id, author_name, text, created_at) VALUES (?,?,?,?,?)',
      o.id, req.user.id, req.user.name, text, now);
    res.status(201).json({ comment: { id: String(info.lastInsertRowid), authorId: req.user.id, authorName: req.user.name, text, createdAt: now } });
  });

  return r;
};
