import { type Response } from 'express';
import { execute, query, queryOne } from '../db.ts';
import { type AuthRequest, requireAuth, requirePermission, writeAuditLog } from '../auth.ts';
import { createAsyncRouter, getClinicToday } from './shared.ts';

const router = createAsyncRouter();

router.get('/catalog/services', requireAuth, async (_req, res) => {
  const services = await query('SELECT * FROM services WHERE active = 1 ORDER BY category, name');
  res.json({ services });
});

router.get('/catalog/lab-tests', requireAuth, async (_req, res) => {
  const labTests = await query('SELECT * FROM lab_tests ORDER BY name');
  res.json({ labTests });
});

router.get('/catalog/imaging', requireAuth, async (_req, res) => {
  const imagingCatalog = await query('SELECT * FROM imaging_catalog ORDER BY modality, name');
  res.json({ imagingCatalog });
});

router.get('/catalog/medicines', requireAuth, async (req: AuthRequest, res: Response) => {
  const qRaw = req.query.q ? String(req.query.q).trim() : '';
  const activeOnly = req.query.active_only === '1' || req.query.active_only === 'true';
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (activeOnly) {
    clauses.push("(m.active = 1 AND COALESCE(m.status, 'active') = 'active')");
  }
  if (qRaw) {
    const like = `%${qRaw}%`;
    clauses.push('(m.generic_name LIKE ? OR m.medicine_name LIKE ? OR m.brand_name LIKE ? OR m.code LIKE ? OR m.strength LIKE ? OR m.form LIKE ? OR m.barcode LIKE ?)');
    params.push(like, like, like, like, like, like, like);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const today = await getClinicToday();
  const medicines = await query<Record<string, unknown>>(
    `SELECT m.*,
            ib.id AS brand_sku_id,
            ib.master_id,
            COALESCE(
              (SELECT SUM(sb.qty_on_hand)
               FROM store_items si
               INNER JOIN stock_batches sb ON sb.item_id = si.id
               WHERE si.medicine_id = m.id AND sb.location = 'dispensary' AND sb.status = 'active' AND sb.qty_on_hand > 0
                 AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)),
              m.stock_qty
            ) AS dispensary_stock_qty,
            COALESCE(
              (SELECT SUM(sb.qty_on_hand)
               FROM store_items si
               INNER JOIN stock_batches sb ON sb.item_id = si.id
               WHERE si.medicine_id = m.id AND sb.location = 'main_store' AND sb.status = 'active' AND sb.qty_on_hand > 0
                 AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)),
              0
            ) AS main_store_stock_qty
     FROM medicines m
     LEFT JOIN inventory_brand_skus ib ON ib.medicine_id = m.id
     ${whereSql}
     ORDER BY m.generic_name ASC, m.strength ASC`,
    [today, today, ...params]
  );
  res.json({ medicines });
});

router.get('/medicines/search', requireAuth, async (req: AuthRequest, res: Response) => {
  const qRaw = req.query.q ? String(req.query.q).trim() : '';
  const today = await getClinicToday();
  const like = `%${qRaw}%`;
  const medicines = await query<Record<string, unknown>>(
    `SELECT m.*,
            ib.id AS brand_sku_id,
            ib.master_id,
            COALESCE(
              (SELECT SUM(sb.qty_on_hand)
               FROM store_items si
               INNER JOIN stock_batches sb ON sb.item_id = si.id
               WHERE si.medicine_id = m.id AND sb.location = 'dispensary' AND sb.status = 'active' AND sb.qty_on_hand > 0
                 AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)),
              m.stock_qty
            ) AS dispensary_stock_qty,
            COALESCE(
              (SELECT SUM(sb.qty_on_hand)
               FROM store_items si
               INNER JOIN stock_batches sb ON sb.item_id = si.id
               WHERE si.medicine_id = m.id AND sb.location = 'main_store' AND sb.status = 'active' AND sb.qty_on_hand > 0
                 AND (sb.expiry_date IS NULL OR sb.expiry_date >= ?)),
              0
            ) AS main_store_stock_qty
     FROM medicines m
     LEFT JOIN inventory_brand_skus ib ON ib.medicine_id = m.id
     WHERE m.active = 1 AND COALESCE(m.status, 'active') = 'active'
       ${qRaw ? 'AND (m.generic_name LIKE ? OR m.medicine_name LIKE ? OR m.brand_name LIKE ? OR m.code LIKE ? OR m.strength LIKE ? OR m.form LIKE ?)' : ''}
     ORDER BY m.generic_name ASC, m.strength ASC
     LIMIT 60`,
    qRaw ? [today, today, like, like, like, like, like, like] : [today, today]
  );
  res.json({ medicines });
});

router.get('/doctors', requireAuth, async (_req, res) => {
  const doctors = await query(
    `SELECT u.id, u.full_name, u.email, u.specialty
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id
     INNER JOIN roles r ON r.id = ur.role_id
     WHERE r.code = 'DOC' AND u.active = 1
     ORDER BY u.full_name`
  );
  res.json({ doctors });
});

router.get('/doctors/activity', requireAuth, requirePermission('audit.read', 'finance.report.view', 'admin.user.manage'), async (_req, res) => {
  const today = await getClinicToday();
  const doctors = await query(
    `SELECT u.id, u.full_name, u.email, u.specialty,
            (SELECT COUNT(*) FROM visits v WHERE v.doctor_id = u.id AND v.status != 'closed') AS active_visits,
            (SELECT COUNT(*) FROM visits v WHERE v.doctor_id = u.id AND v.status = 'closed') AS completed_visits,
            (SELECT COUNT(*) FROM queue_tickets q INNER JOIN visits v ON v.id = q.visit_id WHERE v.doctor_id = u.id AND q.status IN ('waiting','called','in_service')) AS queue_count,
            (SELECT COUNT(*) FROM appointments a WHERE a.doctor_id = u.id AND a.appointment_date = ? AND a.status != 'cancelled') AS today_appointments
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id
     INNER JOIN roles r ON r.id = ur.role_id
     WHERE r.code = 'DOC' AND u.active = 1
     ORDER BY active_visits DESC, u.full_name ASC`,
    [today]
  );
  res.json({ doctors });
});

// ---------------------------------------------------------------------------
// MASTER CATALOG MANAGEMENT (ADM / MGR)
// ---------------------------------------------------------------------------
router.get('/catalog/manage/:entity', requireAuth, requirePermission('catalog.manage', 'admin.user.manage'), async (req, res) => {
  const entity = req.params.entity;
  if (entity === 'services') return res.json({ rows: await query('SELECT * FROM services ORDER BY category, code') });
  if (entity === 'lab_tests') return res.json({ rows: await query('SELECT * FROM lab_tests ORDER BY code') });
  if (entity === 'imaging_catalog') return res.json({ rows: await query('SELECT * FROM imaging_catalog ORDER BY code') });
  if (entity === 'medicines') return res.json({ rows: await query('SELECT * FROM medicines ORDER BY generic_name') });
  if (entity === 'wards') return res.json({ rows: await query('SELECT * FROM wards ORDER BY id') });
  return res.status(400).json({ error: 'Invalid catalog entity.' });
});

router.post('/catalog/manage/:entity', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res: Response) => {
  const entity = req.params.entity;
  const b = req.body || {};
  let insertedId = 0;

  if (entity === 'services') {
    if (!b.code?.trim() || !b.name?.trim() || Number(b.unit_price) < 0) return res.status(400).json({ error: 'Code, name, and valid unit_price are required.' });
    const r = await execute('INSERT INTO services (code, name, category, unit_price, active) VALUES (?, ?, ?, ?, 1)', [
      b.code.trim().toUpperCase(), b.name.trim(), b.category || 'consultation', Number(b.unit_price),
    ]);
    insertedId = r.insertId;
  } else if (entity === 'lab_tests') {
    if (!b.code?.trim() || !b.name?.trim() || Number(b.price) < 0) return res.status(400).json({ error: 'Code, name, and valid price are required.' });
    const r = await execute(
      'INSERT INTO lab_tests (code, name, sample_type, unit, reference_range, price, turnaround_mins) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [b.code.trim().toUpperCase(), b.name.trim(), b.sample_type || 'Serum', b.unit || '', b.reference_range || '', Number(b.price), Number(b.turnaround_mins || 60)]
    );
    insertedId = r.insertId;
  } else if (entity === 'imaging_catalog') {
    if (!b.code?.trim() || !b.name?.trim() || Number(b.price) < 0) return res.status(400).json({ error: 'Code, name, and valid price are required.' });
    const r = await execute(
      'INSERT INTO imaging_catalog (code, name, modality, body_region, price) VALUES (?, ?, ?, ?, ?)',
      [b.code.trim().toUpperCase(), b.name.trim(), b.modality || 'X-Ray', b.body_region || 'General', Number(b.price)]
    );
    insertedId = r.insertId;
  } else if (entity === 'medicines') {
    if (!b.code?.trim() || !b.generic_name?.trim() || Number(b.unit_price) < 0) return res.status(400).json({ error: 'Code, generic_name, and valid unit_price are required.' });
    const classification = ['otc', 'prescription_only', 'controlled'].includes(String(b.classification)) ? String(b.classification) : 'prescription_only';
    const rxReq = classification === 'otc' ? 0 : 1;
    const medCode = b.code.trim().toUpperCase();
    const genName = b.generic_name.trim();
    const strengthStr = String(b.strength || '').trim();
    const formStr = String(b.form || 'Tablet').trim();
    const uomStr = String(b.unit_of_measure || formStr).trim();
    const purPrice = Number(b.purchase_price || Number(b.unit_price) * 0.55);
    const sellPrice = Number(b.unit_price);
    const reorderLvl = Number(b.reorder_level || 20);
    const medDisplay = b.medicine_name?.trim() || `${genName} ${strengthStr}`.trim();

    const r = await execute(
      `INSERT INTO medicines (code, medicine_name, generic_name, brand_name, category, strength, form, unit_of_measure, purchase_price, unit_price, stock_qty, reorder_level, classification, prescription_required, active, status, batch_number, expiry_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, 'active', ?, ?)`,
      [
        medCode,
        medDisplay,
        genName,
        b.brand_name?.trim() || null,
        b.category?.trim() || 'General',
        strengthStr,
        formStr,
        uomStr,
        purPrice,
        sellPrice,
        reorderLvl,
        classification,
        rxReq,
        b.batch_number || 'INIT-01',
        b.expiry_date || '2028-12-31',
      ]
    );
    insertedId = r.insertId;

    // Auto-create linked store_items + 3-tier generic master & brand SKU so there are zero orphan medicines
    const siRes = await execute(
      'INSERT INTO store_items (code, name, category, unit, medicine_id, reorder_level, unit_cost, selling_price, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
      [medCode, medDisplay, 'medicine', uomStr, insertedId, reorderLvl, purPrice, sellPrice]
    );
    const masterLabel = `${genName} ${strengthStr}`.trim();
    let masterRow = await queryOne<{ id: number }>(
      "SELECT id FROM inventory_item_masters WHERE LOWER(generic_name) = LOWER(?) AND item_type = 'medicine' AND LOWER(dosage_form_or_spec) = LOWER(?) LIMIT 1",
      [masterLabel, formStr]
    );
    if (!masterRow) {
      const mIns = await execute(
        `INSERT INTO inventory_item_masters (master_code, generic_name, item_type, sub_category, dosage_form_or_spec, strength, base_uom, reorder_level, requires_expiry, active)
         VALUES (?, ?, 'medicine', ?, ?, ?, ?, ?, 1, 1)`,
        [`MST-${medCode}`.slice(0, 32), masterLabel, classification === 'otc' ? 'otc' : classification === 'controlled' ? 'controlled' : 'prescription', formStr, strengthStr || null, uomStr, reorderLvl]
      );
      masterRow = { id: mIns.insertId };
    }
    const brandRes = await execute(
      `INSERT INTO inventory_brand_skus (master_id, sku_code, brand_name, manufacturer, store_item_id, medicine_id, default_unit_cost, default_selling_price, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [masterRow.id, medCode, b.brand_name?.trim() || medDisplay, b.manufacturer || null, siRes.insertId, insertedId, purPrice, sellPrice]
    );
    await execute(
      'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, 1, 0, 1)',
      [brandRes.insertId, uomStr]
    );
  } else if (entity === 'wards') {
    if (!b.code?.trim() || !b.name?.trim() || Number(b.daily_tariff) < 0) return res.status(400).json({ error: 'Code, name, and daily_tariff are required.' });
    const r = await execute('INSERT INTO wards (code, name, department, daily_tariff) VALUES (?, ?, ?, ?)', [
      b.code.trim().toUpperCase(), b.name.trim(), b.department || 'Inpatient', Number(b.daily_tariff),
    ]);
    insertedId = r.insertId;
  } else {
    return res.status(400).json({ error: 'Invalid catalog entity.' });
  }

  await writeAuditLog({
    user: req.user,
    action: `catalog.${entity}.create`,
    entityType: entity,
    entityId: insertedId,
    after: b,
    req,
  });
  res.status(201).json({ id: insertedId });
});

router.put('/catalog/manage/:entity/:id', requireAuth, requirePermission('catalog.manage'), async (req: AuthRequest, res: Response) => {
  const entity = req.params.entity;
  const id = Number(req.params.id);
  const b = req.body || {};

  if (entity === 'services') {
    await execute('UPDATE services SET name = COALESCE(?, name), category = COALESCE(?, category), unit_price = COALESCE(?, unit_price), active = COALESCE(?, active) WHERE id = ?', [
      b.name ?? null, b.category ?? null, b.unit_price !== undefined ? Number(b.unit_price) : null, b.active !== undefined ? (b.active ? 1 : 0) : null, id,
    ]);
  } else if (entity === 'lab_tests') {
    await execute('UPDATE lab_tests SET name = COALESCE(?, name), sample_type = COALESCE(?, sample_type), reference_range = COALESCE(?, reference_range), price = COALESCE(?, price) WHERE id = ?', [
      b.name ?? null, b.sample_type ?? null, b.reference_range ?? null, b.price !== undefined ? Number(b.price) : null, id,
    ]);
  } else if (entity === 'imaging_catalog') {
    await execute('UPDATE imaging_catalog SET name = COALESCE(?, name), modality = COALESCE(?, modality), body_region = COALESCE(?, body_region), price = COALESCE(?, price) WHERE id = ?', [
      b.name ?? null, b.modality ?? null, b.body_region ?? null, b.price !== undefined ? Number(b.price) : null, id,
    ]);
  } else if (entity === 'medicines') {
    await execute(
      `UPDATE medicines SET medicine_name = COALESCE(?, medicine_name), generic_name = COALESCE(?, generic_name), strength = COALESCE(?, strength),
       unit_price = COALESCE(?, unit_price), purchase_price = COALESCE(?, purchase_price), reorder_level = COALESCE(?, reorder_level),
       classification = COALESCE(?, classification), prescription_required = COALESCE(?, prescription_required) WHERE id = ?`,
      [
        b.medicine_name ?? null,
        b.generic_name ?? null,
        b.strength ?? null,
        b.unit_price !== undefined ? Number(b.unit_price) : null,
        b.purchase_price !== undefined ? Number(b.purchase_price) : null,
        b.reorder_level !== undefined ? Number(b.reorder_level) : null,
        b.classification ?? null,
        b.prescription_required !== undefined ? (b.prescription_required ? 1 : 0) : null,
        id,
      ]
    );
    await execute(
      'UPDATE store_items SET unit_cost = COALESCE(?, unit_cost), selling_price = COALESCE(?, selling_price), reorder_level = COALESCE(?, reorder_level) WHERE medicine_id = ?',
      [
        b.purchase_price !== undefined ? Number(b.purchase_price) : null,
        b.unit_price !== undefined ? Number(b.unit_price) : null,
        b.reorder_level !== undefined ? Number(b.reorder_level) : null,
        id,
      ]
    );
    await execute(
      'UPDATE inventory_brand_skus SET default_unit_cost = COALESCE(?, default_unit_cost), default_selling_price = COALESCE(?, default_selling_price) WHERE medicine_id = ?',
      [
        b.purchase_price !== undefined ? Number(b.purchase_price) : null,
        b.unit_price !== undefined ? Number(b.unit_price) : null,
        id,
      ]
    );
  } else if (entity === 'wards') {
    await execute('UPDATE wards SET name = COALESCE(?, name), department = COALESCE(?, department), daily_tariff = COALESCE(?, daily_tariff) WHERE id = ?', [
      b.name ?? null, b.department ?? null, b.daily_tariff !== undefined ? Number(b.daily_tariff) : null, id,
    ]);
  } else {
    return res.status(400).json({ error: 'Invalid catalog entity.' });
  }

  await writeAuditLog({
    user: req.user,
    action: `catalog.${entity}.update`,
    entityType: entity,
    entityId: id,
    after: b,
    req,
  });
  res.json({ ok: true });
});

export default router;
