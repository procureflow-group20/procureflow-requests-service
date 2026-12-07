// Purchase Request Service — owner: Youssef Ghazy (236220)
// Employees create purchase requests with 1-3 vendor quotes, upload quote files, follow their
// requests, answer questions, resubmit, edit or cancel while the request is still open.

const {
  express, createApp, ah, db, validate, validateId, pageParams, verifyJwt, requireRole, publish, logger,
  AppError, notFound, forbidden, conflict, camel, camelAll, workflow,
} = require('procureflow-lib');
const { rateToEgp, toEgp, CURRENCIES } = require('./fx');
const files = require('./files');

const { STATUS, PRIORITIES, addHistory, addMessage, timeline } = workflow;
const MAX_EGP = 10000000;

const QUOTE_ITEM = {
  id: { type: 'uuid' },
  vendorId: { type: 'uuid', required: true },
  quoteNumber: { type: 'string', required: true, max: 60 },
  amount: { type: 'number', required: true, gt: 0, max: MAX_EGP, decimals: 2 },
  currency: { type: 'enum', required: true, values: CURRENCIES },
  validUntil: { type: 'date', required: true },
  selected: { type: 'bool', required: true },
};
const REQUEST_SCHEMA = {
  title: { type: 'string', required: true, min: 3, max: 120 },
  description: { type: 'string', required: true, max: 2000 },
  quantity: { type: 'int', required: true, min: 1, max: 10000 },
  suggestedPriority: { type: 'enum', required: true, values: PRIORITIES },
  quotes: { type: 'array', required: true, min: 1, max: 3, items: QUOTE_ITEM },
};

const todayCairo = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());

// Business rules for quotes + conversion of every quote to EGP. The selected quote sets the total.
async function prepareQuotes(quotes) {
  const selected = quotes.filter((q) => q.selected);
  if (selected.length !== 1) throw new AppError(400, 'VALIDATION_ERROR', 'Exactly one quote must be selected');
  const expired = quotes.filter((q) => q.validUntil < todayCairo());
  if (expired.length) throw new AppError(422, 'QUOTE_EXPIRED', `Quote ${expired[0].quoteNumber} has already expired`);
  const vendorIds = [...new Set(quotes.map((q) => q.vendorId))];
  const active = await db.query("SELECT id FROM vendors WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE'", [vendorIds]);
  if (active.rowCount !== vendorIds.length) throw new AppError(422, 'VENDOR_INACTIVE', 'Every quote must use an active vendor from the vendor list');
  const rates = {};
  for (const c of [...new Set(quotes.map((q) => q.currency))]) rates[c] = await rateToEgp(c);
  const prepared = quotes.map((q) => {
    const amountEgp = toEgp(q.amount, rates[q.currency].rate);
    if (amountEgp > MAX_EGP) throw new AppError(400, 'VALIDATION_ERROR', `Quote ${q.quoteNumber} is above the ${MAX_EGP} EGP limit`);
    return { ...q, fxRate: rates[q.currency].rate, fxDate: rates[q.currency].date, amountEgp };
  });
  return { prepared, total: prepared.find((q) => q.selected).amountEgp };
}

async function insertQuote(client, requestId, q) {
  const r = await client.query(
    `INSERT INTO request_quotes (request_id, vendor_id, quote_number, amount, currency, fx_rate, fx_date, amount_egp, valid_until, is_selected)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, quote_number, is_selected`,
    [requestId, q.vendorId, q.quoteNumber, q.amount, q.currency, q.fxRate, q.fxDate, q.amountEgp, q.validUntil, q.selected],
  );
  return r.rows[0];
}

// Loads a request and enforces ownership: an employee can only touch his/her own requests.
async function loadOwned(clientOrDb, id, user, lock = false) {
  const r = await clientOrDb.query(`SELECT * FROM purchase_requests WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!r.rowCount) throw notFound('Request');
  const row = r.rows[0];
  if (row.requester_id !== user.id) {
    logger.warn('OWNERSHIP_DENIED', { userId: user.id, requestId: id });
    throw forbidden('This request belongs to another employee');
  }
  return row;
}

const isEditable = (r) => r.status === STATUS.PENDING_MANAGER || (r.status === STATUS.NEEDS_INFO && r.info_pending_employee);

const router = express.Router();
router.use(verifyJwt());

// Live rate for the form preview.
router.get('/fx-rate', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const { currency } = validate({ currency: { type: 'enum', required: true, values: CURRENCIES } }, req.query);
  const r = await rateToEgp(currency);
  res.json({ currency, rateToEgp: r.rate, rateDate: r.date, cached: r.cached });
}));

// F1: submit a purchase request.
router.post('/', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const body = validate(REQUEST_SCHEMA, req.body);
  const { prepared, total } = await prepareQuotes(body.quotes);
  const result = await db.tx(async (c) => {
    const r = await c.query(
      `INSERT INTO purchase_requests (requester_id, department_id, title, description, quantity, suggested_priority, total_amount_egp)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, status, total_amount_egp, created_at`,
      // requester and department come from the verified token, never from the body
      [req.user.id, req.user.departmentId, body.title, body.description, body.quantity, body.suggestedPriority, total],
    );
    const request = r.rows[0];
    const quotes = [];
    for (const q of prepared) quotes.push(await insertQuote(c, request.id, q));
    await addHistory(c, { requestId: request.id, from: null, to: STATUS.PENDING_MANAGER, actor: req.user, note: 'Submitted' });
    return { request, quotes };
  });
  await publish('RequestSubmitted', {
    requestId: result.request.id, departmentId: req.user.departmentId, amountEgp: total, suggestedPriority: body.suggestedPriority,
  });
  logger.info('REQUEST_SUBMITTED', { requestId: result.request.id, userId: req.user.id, amountEgp: total });
  res.status(201).json({ request: camel(result.request), quotes: camelAll(result.quotes) });
}));

// F2: list / search own requests.
router.get('/', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const q = validate({
    status: { type: 'enum', values: Object.values(STATUS) },
    q: { type: 'string', max: 60 },
  }, req.query);
  const { limit, offset, page, size } = pageParams(req.query);
  const params = [req.user.id];
  let where = 'p.requester_id = $1';
  if (q.status) { params.push(q.status); where += ` AND p.status = $${params.length}`; }
  if (q.q) { params.push(`%${q.q.replace(/[%_\\]/g, '\\$&')}%`); where += ` AND p.title ILIKE $${params.length}`; }
  const [rows, count] = await Promise.all([
    db.query(
      `SELECT p.id, p.title, p.status, p.suggested_priority, p.final_priority, p.total_amount_egp, p.approved_amount_egp,
              p.info_pending_employee, p.created_at, p.updated_at, v.name AS vendor_name
         FROM purchase_requests p
         LEFT JOIN request_quotes q ON q.request_id = p.id AND q.is_selected
         LEFT JOIN vendors v ON v.id = q.vendor_id
        WHERE ${where} ORDER BY p.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params),
    db.query(`SELECT count(*)::int AS count FROM purchase_requests p WHERE ${where}`, params),
  ]);
  res.json({ items: camelAll(rows.rows), page, size, total: count.rows[0].count });
}));

// F2: detail with quotes, messages, status history and the finance decision.
router.get('/:id', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const id = validateId(req.params.id);
  const row = await loadOwned(db, id, req.user);
  const [quotes, tl, decision] = await Promise.all([
    db.query(
      `SELECT q.id, q.vendor_id, v.name AS vendor_name, q.quote_number, q.amount, q.currency, q.fx_rate, q.fx_date,
              q.amount_egp, q.valid_until, q.is_selected, q.file_type, (q.file_key IS NOT NULL) AS has_file
         FROM request_quotes q JOIN vendors v ON v.id = q.vendor_id WHERE q.request_id = $1 ORDER BY q.created_at`, [id]),
    timeline(db.query, id),
    db.query('SELECT decision, amount_egp, reason, decided_at FROM decisions WHERE request_id = $1', [id]),
  ]);
  res.json({
    request: { ...camel(row), editable: isEditable(row) },
    quotes: camelAll(quotes.rows),
    messages: camelAll(tl.messages),
    history: camelAll(tl.history),
    decision: camel(decision.rows[0]) || null,
  });
}));

// Edit while PENDING_MANAGER, or while NEEDS_INFO and the question is for the employee.
router.put('/:id', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const id = validateId(req.params.id);
  const body = validate(REQUEST_SCHEMA, req.body);
  const { prepared, total } = await prepareQuotes(body.quotes);
  await db.tx(async (c) => {
    const row = await loadOwned(c, id, req.user, true);
    if (!isEditable(row)) throw conflict('NOT_EDITABLE', `A request in status ${row.status} cannot be edited`);
    const existing = (await c.query('SELECT id FROM request_quotes WHERE request_id = $1', [id])).rows.map((r) => r.id);
    const keep = prepared.filter((q) => q.id && existing.includes(q.id)).map((q) => q.id);
    await c.query('DELETE FROM request_quotes WHERE request_id = $1 AND NOT (id = ANY($2::uuid[]))', [id, keep]);
    await c.query('UPDATE request_quotes SET is_selected = false WHERE request_id = $1', [id]);
    for (const q of prepared) {
      if (q.id && keep.includes(q.id)) {
        await c.query(
          `UPDATE request_quotes SET vendor_id=$2, quote_number=$3, amount=$4, currency=$5, fx_rate=$6, fx_date=$7,
                  amount_egp=$8, valid_until=$9, is_selected=$10 WHERE id=$1`,
          [q.id, q.vendorId, q.quoteNumber, q.amount, q.currency, q.fxRate, q.fxDate, q.amountEgp, q.validUntil, q.selected],
        );
      } else {
        await insertQuote(c, id, q);
      }
    }
    await c.query(
      `UPDATE purchase_requests SET title=$2, description=$3, quantity=$4, suggested_priority=$5, total_amount_egp=$6, updated_at=now()
        WHERE id=$1`,
      [id, body.title, body.description, body.quantity, body.suggestedPriority, total],
    );
  });
  logger.info('REQUEST_EDITED', { requestId: id, userId: req.user.id });
  res.json({ id, totalAmountEgp: total });
}));

// Cancel (kept for history, never hard-deleted).
router.delete('/:id', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const id = validateId(req.params.id);
  await db.tx(async (c) => {
    const row = await loadOwned(c, id, req.user, true);
    if (![STATUS.PENDING_MANAGER, STATUS.NEEDS_INFO].includes(row.status)) {
      throw conflict('NOT_CANCELLABLE', `A request in status ${row.status} cannot be cancelled`);
    }
    await c.query("UPDATE purchase_requests SET status = 'CANCELLED', updated_at = now() WHERE id = $1", [id]);
    await addHistory(c, { requestId: id, from: row.status, to: STATUS.CANCELLED, actor: req.user, note: 'Cancelled by employee' });
  });
  await publish('RequestCancelled', { requestId: id, departmentId: req.user.departmentId });
  res.status(204).end();
}));

// Presigned upload form for one quote file.
router.post('/:id/quotes/:quoteId/upload', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const id = validateId(req.params.id);
  const quoteId = validateId(req.params.quoteId, 'quote id');
  const { contentType } = validate({ contentType: { type: 'enum', required: true, values: Object.keys(files.TYPES) } }, req.body);
  const row = await loadOwned(db, id, req.user);
  if (!isEditable(row)) throw conflict('NOT_EDITABLE', 'Quote files can only change while the request is editable');
  const q = await db.query('SELECT id FROM request_quotes WHERE id = $1 AND request_id = $2', [quoteId, id]);
  if (!q.rowCount) throw notFound('Quote');
  const form = await files.uploadForm(id, contentType);
  await db.query('UPDATE request_quotes SET file_key = $2, file_type = $3 WHERE id = $1', [quoteId, form.key, contentType]);
  res.json({ url: form.url, fields: form.fields, maxBytes: form.maxBytes, expiresIn: form.expiresIn });
}));

// Download link: the owner, the manager of the same department, or finance.
router.get('/:id/quotes/:quoteId/file', requireRole('EMPLOYEE', 'MANAGER', 'FINANCE'), ah(async (req, res) => {
  const id = validateId(req.params.id);
  const quoteId = validateId(req.params.quoteId, 'quote id');
  const r = await db.query(
    `SELECT p.requester_id, p.department_id, q.file_key, q.file_type, q.quote_number
       FROM request_quotes q JOIN purchase_requests p ON p.id = q.request_id WHERE q.id = $1 AND q.request_id = $2`,
    [quoteId, id],
  );
  if (!r.rowCount) throw notFound('Quote');
  const row = r.rows[0];
  const u = req.user;
  const allowed = (u.role === 'EMPLOYEE' && row.requester_id === u.id)
    || (u.role === 'MANAGER' && row.department_id === u.departmentId)
    || u.role === 'FINANCE';
  if (!allowed) {
    logger.warn('OWNERSHIP_DENIED', { userId: u.id, requestId: id, what: 'quote-file' });
    throw forbidden('You cannot open this quote');
  }
  if (!row.file_key) throw new AppError(404, 'FILE_NOT_UPLOADED', 'No file was uploaded for this quote');
  const safeName = `quote-${row.quote_number.replace(/[^A-Za-z0-9_-]/g, '_')}.${files.TYPES[row.file_type]}`;
  res.json(await files.downloadLink(row.file_key, row.file_type, safeName));
}));

// F3: answer a question from the manager or finance.
router.post('/:id/messages', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const id = validateId(req.params.id);
  const { body } = validate({ body: { type: 'string', required: true, max: 1000 } }, req.body);
  const msg = await db.tx(async (c) => {
    const row = await loadOwned(c, id, req.user, true);
    if (!(row.status === STATUS.NEEDS_INFO && row.info_pending_employee)) throw conflict('NO_OPEN_QUESTION', 'There is no open question for you on this request');
    return addMessage(c, { requestId: id, author: req.user, recipientRole: row.info_asked_by, body });
  });
  res.status(201).json({ message: camel(msg) });
}));

// F3: resubmit — the request goes back to whoever asked (or waits for the manager when finance asked BOTH).
router.post('/:id/resubmit', requireRole('EMPLOYEE'), ah(async (req, res) => {
  const id = validateId(req.params.id);
  const out = await db.tx(async (c) => {
    const row = await loadOwned(c, id, req.user, true);
    if (!(row.status === STATUS.NEEDS_INFO && row.info_pending_employee)) throw conflict('NOT_WAITING_FOR_YOU', 'This request is not waiting for your answer');
    const answered = await c.query(
      `SELECT 1 FROM request_messages WHERE request_id = $1 AND author_id = $2
          AND created_at > (SELECT max(created_at) FROM request_messages WHERE request_id = $1 AND author_role <> 'EMPLOYEE')`,
      [id, req.user.id],
    );
    if (!answered.rowCount) throw new AppError(400, 'ANSWER_REQUIRED', 'Answer the question before resubmitting');
    const u = await c.query(
      `UPDATE purchase_requests
          SET info_pending_employee = false,
              status = CASE WHEN info_pending_manager THEN 'NEEDS_INFO' ELSE 'PENDING_' || info_asked_by END,
              updated_at = now()
        WHERE id = $1 RETURNING status`,
      [id],
    );
    const newStatus = u.rows[0].status;
    await addHistory(c, { requestId: id, from: row.status, to: newStatus, actor: req.user, note: 'Employee answered and resubmitted' });
    return { newStatus, askedBy: row.info_asked_by };
  });
  await publish('InfoAnswered', { requestId: id, by: 'EMPLOYEE', newStatus: out.newStatus });
  res.json({ id, status: out.newStatus });
}));

module.exports = createApp('requests-service', [['/api/requests', router]]);
