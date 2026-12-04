import { type Response } from 'express';
import { execute, nextSequence, nowSql, query, queryOne, withTransaction } from '../db.ts';
import { type AuthRequest, hasPermission, requireAuth, requirePermission, writeAuditLog } from '../auth.ts';
import { broadcastClinicEvent } from '../realtime.ts';
import {
  createAsyncRouter,
  getClinicToday,
  postJournalEntry,
  syncMedicineFromBatches,
  createNotification,
} from './shared.ts';

const router = createAsyncRouter();

type AdjustmentDecisionResult =
  | { ok: true; status: 'approved' | 'rejected'; delta?: number; value?: number }
  | { ok: false; error: string; httpStatus: number };

// Runs inside the caller's transaction. Applies or rejects one pending stock count adjustment.
async function decideStockAdjustment(
  id: number,
  decision: 'approved' | 'rejected',
  decisionNote: string | null,
  user: NonNullable<AuthRequest['user']>,
  req: AuthRequest
): Promise<AdjustmentDecisionResult> {
  const adj = await queryOne<{ id: number; batch_id: number; item_id: number; location: string; system_qty: number; counted_qty: number; unit_cost: number; status: string; requested_by: number; reason: string }>(
    'SELECT * FROM stock_adjustments WHERE id = ?',
    [id]
  );
  if (!adj) return { ok: false as const, error: 'Adjustment not found.', httpStatus: 404 };
  if (adj.status !== 'pending') return { ok: false as const, error: `Adjustment is already ${adj.status}.`, httpStatus: 409 };
  if (Number(adj.requested_by) === user.id) {
    return { ok: false as const, error: 'Segregation of duties: you cannot approve your own stock count.', httpStatus: 403 };
  }
  if (decision === 'rejected') {
    await execute("UPDATE stock_adjustments SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?", [user.id, nowSql(), decisionNote || null, id]);
    return { ok: true as const, status: 'rejected' };
  }
  const batch = await queryOne<{ id: number; qty_on_hand: number }>('SELECT id, qty_on_hand FROM stock_batches WHERE id = ?', [adj.batch_id]);
  if (!batch) return { ok: false as const, error: 'Stock batch no longer exists.', httpStatus: 404 };
  if (Number(batch.qty_on_hand) !== Number(adj.system_qty)) {
    return { ok: false as const, error: 'Stock moved since the count was taken. Reject this adjustment and count again.', httpStatus: 409 };
  }
  const delta = Number(adj.counted_qty) - Number(adj.system_qty);
  const value = Number((Math.abs(delta) * Number(adj.unit_cost || 0)).toFixed(2));
  let jeId: number | null = null;
  if (value > 0) {
    const je = await postJournalEntry({
      sourceType: 'stock_adjustment',
      sourceId: id,
      description: `Stock count adjustment #${id} (${delta > 0 ? 'gain' : 'loss'})`,
      postedBy: user.id,
      lines:
        delta < 0
          ? [
              { accountCode: '5020', debit: value, memo: `Count shortage ${Math.abs(delta)} units: ${adj.reason}` },
              { accountCode: '1200', credit: value, memo: `Batch #${adj.batch_id}` },
            ]
          : [
              { accountCode: '1200', debit: value, memo: `Batch #${adj.batch_id}` },
              { accountCode: '5020', credit: value, memo: `Count surplus ${delta} units: ${adj.reason}` },
            ],
    });
    jeId = je.entryId;
  }
  await execute(
    "UPDATE stock_batches SET qty_on_hand = ?, status = CASE WHEN ? <= 0 THEN 'depleted' ELSE 'active' END WHERE id = ?",
    [adj.counted_qty, adj.counted_qty, adj.batch_id]
  );
  await execute(
    `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, journal_entry_id, created_by)
     VALUES (?, ?, ?, 'count_adjustment', ?, ?, ?, 'stock_adjustment', ?, ?, ?)`,
    [adj.item_id, adj.batch_id, adj.location, delta, Number(adj.unit_cost || 0), delta < 0 ? -value : value, id, jeId, user.id]
  );
  await execute("UPDATE stock_adjustments SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ?, journal_entry_id = ? WHERE id = ?", [user.id, nowSql(), decisionNote || null, jeId, id]);
  if (adj.location === 'dispensary') {
    const si = await queryOne<{ medicine_id: number | null }>('SELECT medicine_id FROM store_items WHERE id = ?', [adj.item_id]);
    if (si?.medicine_id) await syncMedicineFromBatches(si.medicine_id);
  }
  await writeAuditLog({
    user,
    action: 'store.adjustment.approve',
    entityType: 'stock_adjustment',
    entityId: id,
    after: { delta, value, journalEntryId: jeId },
    req,
  });
  return { ok: true as const, status: 'approved', delta, value };
}

// ---------------------------------------------------------------------------
// Physical stock counts (ward first). A count is blind: the counter sees batches
// but not system quantities. Each variance becomes a pending stock_adjustment that
// Finance approves (maker-checker), which posts the 5020/1200 journal.
// ---------------------------------------------------------------------------
function canCountLocation(user: NonNullable<AuthRequest['user']>, location: string): boolean {
  if (hasPermission(user, 'store.expiry.manage') || hasPermission(user, 'store.requisition.issue')) return true;
  if (!hasPermission(user, 'store.count.submit')) return false;
  // Department counters may count their own sub-stores, never Main Store or Dispensary.
  return location !== 'main_store' && location !== 'dispensary';
}

// ---------------------------------------------------------------------------
// STORE & 3-TIER FEFO INVENTORY (Masters, Brands, GRN, Transfers, Consumption, Reports)
// ---------------------------------------------------------------------------
router.get('/store/overview', requireAuth, requirePermission('store.item.read'), async (_req, res) => {
  const today = await getClinicToday();
  const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const in60 = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
  const in90 = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);

  const [locations, masters, brands, uoms, items, batches, grns, requisitions, reqItems, consumptions] = await Promise.all([
    query<Record<string, unknown>>('SELECT * FROM inventory_locations WHERE active = 1 ORDER BY id ASC'),
    query<Record<string, unknown>>('SELECT * FROM inventory_item_masters WHERE active = 1 ORDER BY item_type, generic_name'),
    query<Record<string, unknown>>(
      `SELECT ib.*, im.generic_name, im.item_type, im.sub_category, im.dosage_form_or_spec, im.strength, im.base_uom, im.requires_expiry, im.reorder_level
       FROM inventory_brand_skus ib
       INNER JOIN inventory_item_masters im ON im.id = ib.master_id
       WHERE ib.active = 1
       ORDER BY im.generic_name ASC, ib.brand_name ASC`
    ),
    query<Record<string, unknown>>('SELECT * FROM inventory_uom_conversions ORDER BY brand_sku_id ASC, conversion_to_base ASC'),
    query<Record<string, unknown>>(
      `SELECT si.*,
              ib.id AS brand_sku_id, ib.brand_name, ib.manufacturer, ib.barcode, ib.master_id,
              im.master_code, im.generic_name, im.item_type, im.sub_category, im.dosage_form_or_spec,
              im.base_uom, COALESCE(im.requires_expiry, CASE WHEN si.category = 'consumable' THEN 0 ELSE 1 END) AS requires_expiry
       FROM store_items si
       LEFT JOIN inventory_brand_skus ib ON ib.store_item_id = si.id
       LEFT JOIN inventory_item_masters im ON im.id = ib.master_id
       WHERE si.active = 1
       ORDER BY si.category, si.name`
    ),
    query<Record<string, unknown>>(
      `SELECT sb.*, si.code AS item_code, si.name AS item_name, si.unit, si.category,
              ib.brand_name, ib.manufacturer, ib.master_id,
              im.generic_name, im.item_type, COALESCE(im.requires_expiry, 1) AS requires_expiry,
              CASE WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price ELSE COALESCE(ib.default_selling_price, si.selling_price, 0) END AS effective_selling_price
       FROM stock_batches sb
       INNER JOIN store_items si ON si.id = sb.item_id
       LEFT JOIN inventory_brand_skus ib ON ib.id = sb.brand_sku_id
       LEFT JOIN inventory_item_masters im ON im.id = ib.master_id
       WHERE sb.qty_on_hand > 0 OR sb.status = 'blocked_expired'
       ORDER BY CASE WHEN sb.expiry_date IS NULL THEN 1 ELSE 0 END, sb.expiry_date ASC, sb.id ASC`
    ),
    query<Record<string, unknown>>(
      `SELECT gr.*, u.full_name AS received_by_name
       FROM goods_receipts gr
       LEFT JOIN users u ON u.id = gr.received_by
       ORDER BY gr.id DESC LIMIT 40`
    ),
    query<Record<string, unknown>>(
      `SELECT sr.*, u1.full_name AS requested_by_name, u2.full_name AS issued_by_name
       FROM stock_requisitions sr
       LEFT JOIN users u1 ON u1.id = sr.requested_by
       LEFT JOIN users u2 ON u2.id = sr.issued_by
       ORDER BY sr.id DESC LIMIT 50`
    ),
    query<Record<string, unknown>>(
      `SELECT sri.*, si.code AS item_code, si.name AS item_name, si.unit
       FROM stock_requisition_items sri
       INNER JOIN store_items si ON si.id = sri.item_id`
    ),
    query<Record<string, unknown>>(
      `SELECT dc.*, si.code AS item_code, si.name AS item_name, si.unit, si.category,
              sb.batch_number, u.full_name AS consumed_by_name, il.name AS location_name
       FROM department_consumptions dc
       INNER JOIN store_items si ON si.id = dc.item_id
       LEFT JOIN stock_batches sb ON sb.id = dc.batch_id
       LEFT JOIN users u ON u.id = dc.consumed_by
       LEFT JOIN inventory_locations il ON il.code = dc.location_code
       ORDER BY dc.id DESC LIMIT 60`
    ),
  ]);

  const uomByBrand = new Map<number, Record<string, unknown>[]>();
  for (const u of uoms) {
    const bId = Number(u.brand_sku_id);
    if (!uomByBrand.has(bId)) uomByBrand.set(bId, []);
    uomByBrand.get(bId)!.push(u);
  }
  for (const b of brands) {
    b.uoms = uomByBrand.get(Number(b.id)) || [];
  }

  const batchSummaryByItem = new Map<
    number,
    {
      main: number;
      disp: number;
      lab: number;
      ward: number;
      nursing: number;
      dental: number;
      emg: number;
      other: number;
      byLoc: Record<string, number>;
      earliest: string | null;
    }
  >();

  for (const b of batches) {
    if (b.status !== 'active' || Number(b.qty_on_hand) <= 0) continue;
    const itemId = Number(b.item_id);
    if (!batchSummaryByItem.has(itemId)) {
      batchSummaryByItem.set(itemId, {
        main: 0,
        disp: 0,
        lab: 0,
        ward: 0,
        nursing: 0,
        dental: 0,
        emg: 0,
        other: 0,
        byLoc: {},
        earliest: null,
      });
    }
    const entry = batchSummaryByItem.get(itemId)!;
    const loc = String(b.location || 'main_store');
    const q = Number(b.qty_on_hand);
    entry.byLoc[loc] = (entry.byLoc[loc] || 0) + q;
    if (loc === 'main_store') entry.main += q;
    else if (loc === 'dispensary') entry.disp += q;
    else if (loc === 'lab') entry.lab += q;
    else if (loc === 'ward') entry.ward += q;
    else if (loc === 'nursing') entry.nursing += q;
    else if (loc === 'dental') entry.dental += q;
    else if (loc === 'emg') entry.emg += q;
    else entry.other += q;

    if (b.expiry_date) {
      const exp = String(b.expiry_date);
      if (!entry.earliest || exp < entry.earliest) entry.earliest = exp;
    }
  }

  for (const it of items) {
    const s = batchSummaryByItem.get(Number(it.id)) || {
      main: 0,
      disp: 0,
      lab: 0,
      ward: 0,
      nursing: 0,
      dental: 0,
      emg: 0,
      other: 0,
      byLoc: {},
      earliest: null,
    };
    it.main_store_qty = s.main;
    it.dispensary_qty = s.disp;
    it.lab_qty = s.lab;
    it.ward_qty = s.ward;
    it.nursing_qty = s.nursing;
    it.dental_qty = s.dental;
    it.emg_qty = s.emg;
    it.other_dept_qty = s.other;
    it.location_qtys = s.byLoc;
    it.total_qty = s.main + s.disp + s.lab + s.ward + s.nursing + s.dental + s.emg + s.other;
    it.earliest_expiry = s.earliest;
    it.uoms = it.brand_sku_id ? uomByBrand.get(Number(it.brand_sku_id)) || [] : [];
  }

  const reqItemMap = new Map<number, Record<string, unknown>[]>();
  for (const ri of reqItems) {
    const k = Number(ri.requisition_id);
    if (!reqItemMap.has(k)) reqItemMap.set(k, []);
    reqItemMap.get(k)!.push(ri);
  }
  for (const reqRow of requisitions) {
    reqRow.items = reqItemMap.get(Number(reqRow.id)) || [];
  }

  const expiryAlerts = batches
    .filter((b) => b.status === 'active' && Number(b.qty_on_hand) > 0 && b.expiry_date && String(b.expiry_date) <= in90)
    .map((b) => {
      const exp = String(b.expiry_date);
      const alert_band =
        exp < today ? 'expired' : exp <= in30 ? 'critical_30d' : exp <= in60 ? 'warning_60d' : 'watch_90d';
      return {
        ...b,
        alert_band,
      };
    });

  res.json({ locations, masters, brands, items, batches, grns, requisitions, consumptions, expiryAlerts });
});

router.get('/inventory/locations', requireAuth, async (_req, res) => {
  const locations = await query('SELECT * FROM inventory_locations WHERE active = 1 ORDER BY id ASC');
  res.json({ locations });
});

router.get('/inventory/masters', requireAuth, requirePermission('store.item.read', 'pharmacy.prescription.read'), async (_req, res) => {
  const [masters, brands, uoms, stockRows] = await Promise.all([
    query<Record<string, unknown>>('SELECT * FROM inventory_item_masters WHERE active = 1 ORDER BY item_type, generic_name'),
    query<Record<string, unknown>>('SELECT * FROM inventory_brand_skus WHERE active = 1 ORDER BY brand_name ASC'),
    query<Record<string, unknown>>('SELECT * FROM inventory_uom_conversions ORDER BY conversion_to_base ASC'),
    query<{ brand_sku_id: number; location: string; qty: number }>(
      `SELECT brand_sku_id, location, SUM(qty_on_hand) AS qty
       FROM stock_batches
       WHERE status = 'active' AND qty_on_hand > 0 AND brand_sku_id IS NOT NULL
       GROUP BY brand_sku_id, location`
    ),
  ]);

  const uomMap = new Map<number, Record<string, unknown>[]>();
  for (const u of uoms) {
    const k = Number(u.brand_sku_id);
    if (!uomMap.has(k)) uomMap.set(k, []);
    uomMap.get(k)!.push(u);
  }
  const stockMap = new Map<number, Record<string, number>>();
  for (const s of stockRows) {
    const k = Number(s.brand_sku_id);
    if (!stockMap.has(k)) stockMap.set(k, {});
    stockMap.get(k)![s.location] = Number(s.qty || 0);
  }
  const brandsByMaster = new Map<number, Record<string, unknown>[]>();
  for (const b of brands) {
    const bId = Number(b.id);
    b.uoms = uomMap.get(bId) || [];
    b.location_stock = stockMap.get(bId) || {};
    const mId = Number(b.master_id);
    if (!brandsByMaster.has(mId)) brandsByMaster.set(mId, []);
    brandsByMaster.get(mId)!.push(b);
  }
  for (const m of masters) {
    m.brands = brandsByMaster.get(Number(m.id)) || [];
  }
  res.json({ masters });
});

router.post(
  '/inventory/masters',
  requireAuth,
  requirePermission('store.grn.create', 'pharmacy.medicine.manage', 'catalog.manage'),
  async (req: AuthRequest, res: Response) => {
    const b = req.body || {};
    const itemType = b.item_type === 'non_medicine' ? 'non_medicine' : 'medicine';
    const genericName = String(b.generic_name || '').trim();
    const brandName = String(b.brand_name || '').trim();
    const skuCode = String(b.sku_code || '').trim().toUpperCase();
    if (!genericName || !brandName || !skuCode) {
      return res.status(400).json({ error: 'Generic name, brand name, and SKU code are required.' });
    }

    const dosageSpec = String(b.dosage_form_or_spec || b.base_uom || (itemType === 'medicine' ? 'Tablet' : 'Piece')).trim();
    const baseUom = String(b.base_uom || dosageSpec).trim();
    const strength = String(b.strength || '').trim();
    const subCategory = String(
      b.sub_category || (itemType === 'medicine' ? 'prescription' : 'consumable')
    ).trim();
    const reorderLevel = Math.max(0, Math.floor(Number(b.reorder_level ?? 20)));
    const requiresExpiry = b.requires_expiry !== undefined ? (b.requires_expiry ? 1 : 0) : itemType === 'medicine' ? 1 : 0;
    const defaultCost = Math.max(0, Number(b.default_unit_cost || 0));
    const defaultSell = Math.max(0, Number(b.default_selling_price || 0));

    const result = await withTransaction(async () => {
      const dupSku = await queryOne('SELECT id FROM inventory_brand_skus WHERE sku_code = ?', [skuCode]);
      const dupStore = await queryOne('SELECT id FROM store_items WHERE code = ?', [skuCode]);
      if (dupSku || dupStore) {
        return { ok: false as const, error: `SKU / item code '${skuCode}' already exists.`, httpStatus: 409 };
      }

      let masterId = b.existing_master_id ? Number(b.existing_master_id) : 0;
      if (masterId > 0) {
        const existingMaster = await queryOne<{ id: number }>('SELECT id FROM inventory_item_masters WHERE id = ?', [masterId]);
        if (!existingMaster) return { ok: false as const, error: 'Selected generic master not found.', httpStatus: 404 };
      } else {
        const masterCode = String(b.master_code || `MST-${skuCode}`).trim().toUpperCase().slice(0, 32);
        const dupMaster = await queryOne<{ id: number }>('SELECT id FROM inventory_item_masters WHERE master_code = ?', [masterCode]);
        if (dupMaster) {
          masterId = dupMaster.id;
        } else {
          const fullGeneric = strength && !genericName.toLowerCase().includes(strength.toLowerCase())
            ? `${genericName} ${strength}`.trim()
            : genericName;
          const mIns = await execute(
            `INSERT INTO inventory_item_masters (master_code, generic_name, item_type, sub_category, dosage_form_or_spec, strength, base_uom, reorder_level, requires_expiry, notes, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [masterCode, fullGeneric, itemType, subCategory, dosageSpec, strength || null, baseUom, reorderLevel, requiresExpiry, b.notes || null]
          );
          masterId = mIns.insertId;
        }
      }

      let medicineId: number | null = null;
      if (itemType === 'medicine') {
        const dupMed = await queryOne('SELECT id FROM medicines WHERE code = ?', [skuCode]);
        if (dupMed) return { ok: false as const, error: `Medicine code '${skuCode}' already exists.`, httpStatus: 409 };
        const classification = ['otc', 'prescription_only', 'controlled'].includes(subCategory)
          ? subCategory
          : subCategory === 'otc'
            ? 'otc'
            : 'prescription_only';
        const rxReq = classification === 'otc' ? 0 : 1;
        const medDisplay = `${brandName} ${strength}`.trim();
        const catName = b.category_name || 'General';
        const medIns = await execute(
          `INSERT INTO medicines (
            code, medicine_name, generic_name, brand_name, category, strength, form,
            barcode, manufacturer, unit_of_measure, purchase_price, unit_price, stock_qty,
            reorder_level, classification, prescription_required, active, status, batch_number, expiry_date
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, 'active', ?, ?)`,
          [
            skuCode,
            medDisplay,
            genericName,
            brandName,
            catName,
            strength,
            dosageSpec,
            b.barcode || null,
            b.manufacturer || null,
            baseUom,
            defaultCost,
            defaultSell,
            reorderLevel,
            classification,
            rxReq,
            'INIT-01',
            '2028-12-31',
          ]
        );
        medicineId = medIns.insertId;
      }

      const storeCategory = itemType === 'medicine' ? 'medicine' : subCategory === 'reagent' ? 'reagent' : 'consumable';
      const storeDisplayName =
        itemType === 'medicine' ? `${brandName} (${genericName}${strength ? ` ${strength}` : ''})`.trim() : `${genericName} — ${brandName}`.trim();
      const siIns = await execute(
        'INSERT INTO store_items (code, name, category, unit, medicine_id, reorder_level, unit_cost, selling_price, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
        [skuCode, storeDisplayName, storeCategory, baseUom, medicineId, reorderLevel, defaultCost, defaultSell]
      );

      const brandIns = await execute(
        `INSERT INTO inventory_brand_skus (master_id, sku_code, brand_name, manufacturer, barcode, store_item_id, medicine_id, default_unit_cost, default_selling_price, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [masterId, skuCode, brandName, b.manufacturer || null, b.barcode || null, siIns.insertId, medicineId, defaultCost, defaultSell]
      );

      // UoM conversions
      await execute(
        'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, 1, 0, 1)',
        [brandIns.insertId, baseUom]
      );
      if (Array.isArray(b.uoms)) {
        for (const u of b.uoms) {
          const uName = String(u?.uom_name || '').trim();
          const factor = Math.floor(Number(u?.conversion_to_base || 0));
          if (uName && factor > 1) {
            await execute(
              'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, ?, ?, 0)',
              [brandIns.insertId, uName, factor, u.is_purchase_default ? 1 : 0]
            );
          }
        }
      }

      await writeAuditLog({
        user: req.user,
        action: 'inventory.master_brand.create',
        entityType: 'inventory_brand_sku',
        entityId: brandIns.insertId,
        after: { masterId, itemType, genericName, brandName, skuCode, requiresExpiry },
        req,
      });

      return {
        ok: true as const,
        masterId,
        brandSkuId: brandIns.insertId,
        storeItemId: siIns.insertId,
        medicineId,
      };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('store:updated', { action: 'master_created' });
    broadcastClinicEvent('pharmacy:updated', { action: 'master_created' });
    res.status(201).json(result);
  }
);

router.post(
  '/inventory/brands',
  requireAuth,
  requirePermission('store.grn.create', 'pharmacy.medicine.manage', 'catalog.manage'),
  async (req: AuthRequest, res: Response) => {
    const b = req.body || {};
    const masterId = Number(b.master_id || 0);
    const brandName = String(b.brand_name || '').trim();
    const skuCode = String(b.sku_code || '').trim().toUpperCase();
    if (!masterId || !brandName || !skuCode) {
      return res.status(400).json({ error: 'master_id, brand_name, and sku_code are required.' });
    }

    const result = await withTransaction(async () => {
      const master = await queryOne<{
        id: number;
        generic_name: string;
        item_type: string;
        sub_category: string;
        dosage_form_or_spec: string;
        strength: string | null;
        base_uom: string;
        reorder_level: number;
      }>('SELECT * FROM inventory_item_masters WHERE id = ?', [masterId]);
      if (!master) return { ok: false as const, error: 'Generic Item Master not found.', httpStatus: 404 };

      const dupSku = await queryOne('SELECT id FROM inventory_brand_skus WHERE sku_code = ?', [skuCode]);
      const dupStore = await queryOne('SELECT id FROM store_items WHERE code = ?', [skuCode]);
      if (dupSku || dupStore) return { ok: false as const, error: `SKU code '${skuCode}' already exists.`, httpStatus: 409 };

      const defaultCost = Math.max(0, Number(b.default_unit_cost || 0));
      const defaultSell = Math.max(0, Number(b.default_selling_price || 0));

      let medicineId: number | null = null;
      if (master.item_type === 'medicine') {
        const classification = ['otc', 'prescription_only', 'controlled'].includes(master.sub_category)
          ? master.sub_category
          : 'prescription_only';
        const rxReq = classification === 'otc' ? 0 : 1;
        const medIns = await execute(
          `INSERT INTO medicines (
            code, medicine_name, generic_name, brand_name, category, strength, form,
            barcode, manufacturer, unit_of_measure, purchase_price, unit_price, stock_qty,
            reorder_level, classification, prescription_required, active, status, batch_number, expiry_date
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, 'active', 'INIT-01', '2028-12-31')`,
          [
            skuCode,
            `${brandName} ${master.strength || ''}`.trim(),
            master.generic_name.replace(master.strength || '', '').trim() || master.generic_name,
            brandName,
            b.category_name || 'General',
            master.strength || '',
            master.dosage_form_or_spec,
            b.barcode || null,
            b.manufacturer || null,
            master.base_uom,
            defaultCost,
            defaultSell,
            master.reorder_level,
            classification,
            rxReq,
          ]
        );
        medicineId = medIns.insertId;
      }

      const storeCat = master.item_type === 'medicine' ? 'medicine' : master.sub_category === 'reagent' ? 'reagent' : 'consumable';
      const siIns = await execute(
        'INSERT INTO store_items (code, name, category, unit, medicine_id, reorder_level, unit_cost, selling_price, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
        [
          skuCode,
          master.item_type === 'medicine' ? `${brandName} (${master.generic_name})` : `${master.generic_name} — ${brandName}`,
          storeCat,
          master.base_uom,
          medicineId,
          master.reorder_level,
          defaultCost,
          defaultSell,
        ]
      );

      const brandIns = await execute(
        `INSERT INTO inventory_brand_skus (master_id, sku_code, brand_name, manufacturer, barcode, store_item_id, medicine_id, default_unit_cost, default_selling_price, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [masterId, skuCode, brandName, b.manufacturer || null, b.barcode || null, siIns.insertId, medicineId, defaultCost, defaultSell]
      );

      await execute(
        'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, 1, 0, 1)',
        [brandIns.insertId, master.base_uom]
      );
      if (Array.isArray(b.uoms)) {
        for (const u of b.uoms) {
          const uName = String(u?.uom_name || '').trim();
          const factor = Math.floor(Number(u?.conversion_to_base || 0));
          if (uName && factor > 1) {
            await execute(
              'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, ?, ?, 0)',
              [brandIns.insertId, uName, factor, u.is_purchase_default ? 1 : 0]
            );
          }
        }
      }

      await writeAuditLog({
        user: req.user,
        action: 'inventory.brand.create',
        entityType: 'inventory_brand_sku',
        entityId: brandIns.insertId,
        after: { masterId, brandName, skuCode },
        req,
      });

      return { ok: true as const, brandSkuId: brandIns.insertId, storeItemId: siIns.insertId, medicineId };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('store:updated', { action: 'brand_created' });
    broadcastClinicEvent('pharmacy:updated', { action: 'brand_created' });
    res.status(201).json(result);
  }
);

router.post('/store/grn', requireAuth, requirePermission('store.grn.create'), async (req: AuthRequest, res: Response) => {
  const {
    supplier_name,
    invoice_ref,
    notes,
    item_id,
    brand_sku_id,
    batch_number,
    expiry_date,
    quantity,
    uom_qty,
    uom_name,
    unit_cost,
    unit_selling_price,
    destination_location = 'main_store',
  } = req.body || {};

  const todayStr = await getClinicToday();

  const result = await withTransaction(async () => {
    let item: { id: number; code: string; name: string; medicine_id: number | null; category: string } | null = null;
    let brand: { id: number; master_id: number; requires_expiry: number; default_selling_price: number } | null = null;

    if (brand_sku_id) {
      brand = await queryOne<{ id: number; master_id: number; requires_expiry: number; default_selling_price: number; store_item_id: number }>(
        `SELECT ib.id, ib.master_id, ib.default_selling_price, ib.store_item_id, im.requires_expiry
         FROM inventory_brand_skus ib
         INNER JOIN inventory_item_masters im ON im.id = ib.master_id
         WHERE ib.id = ?`,
        [Number(brand_sku_id)]
      );
      if (!brand) return { ok: false as const, error: 'Brand SKU not found', httpStatus: 404 };
      item = await queryOne<{ id: number; code: string; name: string; medicine_id: number | null; category: string }>(
        'SELECT id, code, name, medicine_id, category FROM store_items WHERE id = ?',
        [(brand as unknown as { store_item_id: number }).store_item_id]
      );
    } else if (item_id) {
      item = await queryOne<{ id: number; code: string; name: string; medicine_id: number | null; category: string }>(
        'SELECT id, code, name, medicine_id, category FROM store_items WHERE id = ?',
        [Number(item_id)]
      );
      if (item) {
        brand = await queryOne<{ id: number; master_id: number; requires_expiry: number; default_selling_price: number }>(
          `SELECT ib.id, ib.master_id, ib.default_selling_price, im.requires_expiry
           FROM inventory_brand_skus ib
           INNER JOIN inventory_item_masters im ON im.id = ib.master_id
           WHERE ib.store_item_id = ? LIMIT 1`,
          [item.id]
        );
      }
    }

    if (!item) return { ok: false as const, error: 'Store item / Brand SKU not found', httpStatus: 404 };
    const requiresExp = brand ? Number(brand.requires_expiry) === 1 : item.category !== 'consumable';

    const cleanExp = expiry_date ? String(expiry_date).slice(0, 10) : null;
    if (requiresExp && !cleanExp) {
      return { ok: false as const, error: 'Expiry date is mandatory for medicines and expiry-tracked reagents.', httpStatus: 400 };
    }
    if (cleanExp && cleanExp < todayStr) {
      return { ok: false as const, error: `Cannot receive already-expired stock (${cleanExp}).`, httpStatus: 400 };
    }

    let factor = 1;
    let chosenUomName: string | null = uom_name ? String(uom_name).trim() : null;
    if (brand && chosenUomName) {
      const uomRow = await queryOne<{ conversion_to_base: number }>(
        'SELECT conversion_to_base FROM inventory_uom_conversions WHERE brand_sku_id = ? AND uom_name = ? LIMIT 1',
        [brand.id, chosenUomName]
      );
      if (uomRow && Number(uomRow.conversion_to_base) > 0) {
        factor = Number(uomRow.conversion_to_base);
      }
    }

    const packCount = uom_qty !== undefined && uom_qty !== '' ? Number(uom_qty) : null;
    const baseQty = packCount !== null && packCount > 0 ? Math.floor(packCount * factor) : Math.floor(Number(quantity || 0));
    const cost = Math.max(0, Number(unit_cost || 0));
    const sellPrice =
      unit_selling_price !== undefined && unit_selling_price !== ''
        ? Math.max(0, Number(unit_selling_price))
        : Number(brand?.default_selling_price || 0);

    if (!supplier_name?.trim() || !batch_number?.trim() || baseQty <= 0) {
      return { ok: false as const, error: 'Supplier, batch number, and positive quantity are required.', httpStatus: 400 };
    }

    const destLoc = await queryOne<{ code: string }>('SELECT code FROM inventory_locations WHERE code = ? AND active = 1', [
      String(destination_location || 'main_store'),
    ]);
    const targetLocation = destLoc?.code || 'main_store';

    const grnNumber = await nextSequence('GRN');
    const totalCost = Number((baseQty * cost).toFixed(2));
    // Store receipts are saved as pending GRVs. Stock, the supplier payable and the GL entry
    // are created only when a different Finance/Manager user approves the GRV.
    const grnRes = await execute(
      `INSERT INTO goods_receipts (grn_number, supplier_name, invoice_ref, received_date, department_name, approval_status, total_cost, notes, received_by, destination_location)
       VALUES (?, ?, ?, ?, 'Main Store', 'pending', ?, ?, ?, ?)`,
      [grnNumber, supplier_name.trim(), invoice_ref || null, todayStr, totalCost, notes || null, req.user!.id, targetLocation]
    );
    await execute(
      `INSERT INTO grn_items (grn_id, item_id, brand_sku_id, batch_number, expiry_date, quantity, unit_cost, unit_selling_price, received_uom, uom_qty)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        grnRes.insertId,
        item.id,
        brand?.id ?? null,
        batch_number.trim(),
        cleanExp,
        baseQty,
        cost,
        sellPrice,
        chosenUomName,
        packCount,
      ]
    );
    await createNotification({
      targetRole: 'ACC',
      title: 'GRV Awaiting Approval',
      message: `${grnNumber} from ${supplier_name.trim()} (${item.code} x ${baseQty}, ${totalCost.toFixed(2)}) awaits Finance approval before stock is released.`,
      severity: 'info',
      entityType: 'goods_receipt',
      entityId: grnRes.insertId,
    });

    await writeAuditLog({
      user: req.user,
      action: 'store.grn.create',
      entityType: 'goods_receipt',
      entityId: grnRes.insertId,
      after: { grnNumber, supplier_name, item: item.code, batch_number, expiry_date: cleanExp, qty: baseQty, unitCost: cost, unitSellingPrice: sellPrice, totalCost },
      req,
    });

    return { ok: true as const, id: grnRes.insertId, grnNumber, baseQty, location: targetLocation, approvalStatus: 'pending' };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('store:updated', { grnNumber: result.grnNumber });
  broadcastClinicEvent('pharmacy:updated', { grnNumber: result.grnNumber });
  res.status(201).json(result);
});

router.post('/store/requisitions', requireAuth, requirePermission('store.requisition.create'), async (req: AuthRequest, res: Response) => {
  const { to_location = 'dispensary', item_id, brand_sku_id, requested_qty, notes } = req.body || {};
  const qty = Math.floor(Number(requested_qty || 0));
  if (!to_location || String(to_location) === 'main_store' || (!item_id && !brand_sku_id) || qty <= 0) {
    return res.status(400).json({ error: 'Valid destination location, item/brand, and positive quantity are required.' });
  }

  const result = await withTransaction(async () => {
    const validLoc = await queryOne<{ code: string; name: string }>(
      "SELECT code, name FROM inventory_locations WHERE code = ? AND code != 'main_store' AND active = 1",
      [String(to_location)]
    );
    if (!validLoc) return { ok: false as const, error: `Unknown destination sub-store '${to_location}'.`, httpStatus: 400 };

    let targetItemId = Number(item_id || 0);
    let resolvedBrandId: number | null = brand_sku_id ? Number(brand_sku_id) : null;
    if (resolvedBrandId && !targetItemId) {
      const br = await queryOne<{ store_item_id: number }>('SELECT store_item_id FROM inventory_brand_skus WHERE id = ?', [resolvedBrandId]);
      if (br?.store_item_id) targetItemId = br.store_item_id;
    }

    const item = await queryOne<{ id: number; name: string }>('SELECT id, name FROM store_items WHERE id = ?', [targetItemId]);
    if (!item) return { ok: false as const, error: 'Store item not found', httpStatus: 404 };

    if (!resolvedBrandId) {
      const br = await queryOne<{ id: number }>('SELECT id FROM inventory_brand_skus WHERE store_item_id = ? LIMIT 1', [item.id]);
      resolvedBrandId = br?.id ?? null;
    }

    const reqNumber = await nextSequence('REQ');
    const reqRes = await execute(
      "INSERT INTO stock_requisitions (req_number, from_location, to_location, status, notes, requested_by) VALUES (?, 'main_store', ?, 'pending', ?, ?)",
      [reqNumber, validLoc.code, notes || null, req.user!.id]
    );
    await execute(
      'INSERT INTO stock_requisition_items (requisition_id, item_id, brand_sku_id, requested_qty, issued_qty) VALUES (?, ?, ?, ?, 0)',
      [reqRes.insertId, item.id, resolvedBrandId, qty]
    );

    await createNotification({
      targetRole: 'STO',
      title: 'New Store Requisition',
      message: `${reqNumber}: ${validLoc.name} requested ${qty} × ${item.name}.`,
      severity: 'info',
      entityType: 'stock_requisition',
      entityId: reqRes.insertId,
    });

    await writeAuditLog({
      user: req.user,
      action: 'store.requisition.create',
      entityType: 'stock_requisition',
      entityId: reqRes.insertId,
      after: { reqNumber, to_location: validLoc.code, item: item.name, qty },
      req,
    });

    return { ok: true as const, id: reqRes.insertId, reqNumber };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('store:updated', { reqNumber: result.reqNumber });
  res.status(201).json(result);
});

router.post('/store/requisitions/:id/issue', requireAuth, requirePermission('store.requisition.issue'), async (req: AuthRequest, res: Response) => {
  const reqId = Number(req.params.id);
  const today = await getClinicToday();

  const result = await withTransaction(async () => {
    const reqRow = await queryOne<{ id: number; req_number: string; to_location: string; status: string; requested_by: number | null }>(
      'SELECT * FROM stock_requisitions WHERE id = ?',
      [reqId]
    );
    if (!reqRow) return { ok: false as const, error: 'Requisition not found', httpStatus: 404 };
    if (reqRow.status !== 'pending') return { ok: false as const, error: 'Requisition already processed.', httpStatus: 409 };
    if (reqRow.requested_by != null && Number(reqRow.requested_by) === req.user!.id) {
      return { ok: false as const, error: 'Segregation of duties: a requisition must be issued by someone other than the requester.', httpStatus: 403 };
    }

    const reqItems = await query<{
      id: number;
      item_id: number;
      brand_sku_id: number | null;
      requested_qty: number;
      medicine_id: number | null;
      item_name: string;
    }>(
      `SELECT sri.*, si.medicine_id, si.name AS item_name
       FROM stock_requisition_items sri
       INNER JOIN store_items si ON si.id = sri.item_id
       WHERE sri.requisition_id = ?`,
      [reqId]
    );

    const fefoTransfers: Array<{ item: string; issued: number; batches: string[] }> = [];
    for (const ri of reqItems) {
      const batches = await query<{
        id: number;
        brand_sku_id: number | null;
        batch_number: string;
        expiry_date: string | null;
        qty_on_hand: number;
        unit_cost: number;
        unit_selling_price: number;
      }>(
        `SELECT id, brand_sku_id, batch_number, expiry_date, qty_on_hand, unit_cost, unit_selling_price
         FROM stock_batches
         WHERE item_id = ? AND location = 'main_store' AND status = 'active' AND qty_on_hand > 0
           AND (expiry_date IS NULL OR expiry_date >= ?)
         ORDER BY COALESCE(expiry_date, '9999-12-31') ASC, id ASC`,
        [ri.item_id, today]
      );
      const avail = batches.reduce((s, b) => s + Number(b.qty_on_hand), 0);
      if (avail < ri.requested_qty) {
        return {
          ok: false as const,
          error: `Insufficient non-expired Main Store stock for ${ri.item_name} (available: ${avail}, requested: ${ri.requested_qty}).`,
          httpStatus: 409,
        };
      }

      let need = ri.requested_qty;
      const movedBatches: string[] = [];
      for (const b of batches) {
        if (need <= 0) break;
        const take = Math.min(need, Number(b.qty_on_hand));
        const upd = await execute(
          "UPDATE stock_batches SET qty_on_hand = qty_on_hand - ?, status = CASE WHEN qty_on_hand - ? <= 0 THEN 'depleted' ELSE 'active' END WHERE id = ? AND qty_on_hand >= ?",
          [take, take, b.id, take]
        );
        if (upd.affectedRows === 0) {
          return { ok: false as const, error: `Concurrent update on batch ${b.batch_number}; retry.`, httpStatus: 409 };
        }
        const destBatchRes = await execute(
          `INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
          [
            ri.item_id,
            b.brand_sku_id ?? ri.brand_sku_id ?? null,
            reqRow.to_location,
            b.batch_number,
            b.expiry_date,
            take,
            take,
            b.unit_cost,
            Number(b.unit_selling_price || 0),
          ]
        );
        const moveCost = Number((take * Number(b.unit_cost || 0)).toFixed(2));
        await execute(
          `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by)
           VALUES (?, ?, 'main_store', 'transfer_out', ?, ?, ?, 'stock_requisition', ?, ?)`,
          [ri.item_id, b.id, -take, Number(b.unit_cost || 0), moveCost, reqId, req.user!.id]
        );
        await execute(
          `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by)
           VALUES (?, ?, ?, 'transfer_in', ?, ?, ?, 'stock_requisition', ?, ?)`,
          [ri.item_id, destBatchRes.insertId, reqRow.to_location, take, Number(b.unit_cost || 0), moveCost, reqId, req.user!.id]
        );
        movedBatches.push(`${b.batch_number} (${take})`);
        need -= take;
      }

      await execute('UPDATE stock_requisition_items SET issued_qty = ? WHERE id = ?', [ri.requested_qty, ri.id]);
      if (ri.medicine_id && reqRow.to_location === 'dispensary') {
        await syncMedicineFromBatches(ri.medicine_id);
      }
      fefoTransfers.push({ item: ri.item_name, issued: ri.requested_qty, batches: movedBatches });
    }

    await execute("UPDATE stock_requisitions SET status = 'issued', issued_by = ?, issued_at = ? WHERE id = ?", [
      req.user!.id,
      nowSql(),
      reqId,
    ]);

    const notifRole =
      reqRow.to_location === 'lab'
        ? 'LAB'
        : reqRow.to_location === 'ward'
          ? 'WRD'
          : ['nursing', 'emg'].includes(reqRow.to_location)
            ? 'NUR'
            : 'PHA';
    await createNotification({
      targetRole: notifRole,
      title: 'Stock Issued from Main Store',
      message: `${reqRow.req_number} issued to ${reqRow.to_location} via FEFO.`,
      severity: 'info',
      entityType: 'stock_requisition',
      entityId: reqId,
    });

    await writeAuditLog({
      user: req.user,
      action: 'store.requisition.issue',
      entityType: 'stock_requisition',
      entityId: reqId,
      after: { reqNumber: reqRow.req_number, fefoTransfers },
      req,
    });

    return { ok: true as const, fefoTransfers };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('store:updated', { reqId });
  broadcastClinicEvent('pharmacy:updated', { reqId });
  res.json(result);
});

router.post('/store/batches/:id/block', requireAuth, requirePermission('store.expiry.manage'), async (req: AuthRequest, res: Response) => {
  const batchId = Number(req.params.id);
  const { reason } = req.body || {};
  if (!reason?.trim()) {
    return res.status(400).json({ error: 'Mandatory quarantine/block reason is required.' });
  }

  const result = await withTransaction(async () => {
    const batch = await queryOne<{
      id: number;
      item_id: number;
      batch_number: string;
      location: string;
      qty_on_hand: number;
      unit_cost: number;
      status: string;
    }>('SELECT * FROM stock_batches WHERE id = ?', [batchId]);
    if (!batch) return { ok: false as const, error: 'Stock batch not found', httpStatus: 404 };
    if (batch.status === 'blocked_expired') {
      return { ok: false as const, error: 'Stock batch is already blocked/quarantined.', httpStatus: 409 };
    }

    // The blocked quantity is written off (GL 5020 and a negative movement below), so the
    // batch must not keep counting as on-hand stock in valuation reports.
    await execute("UPDATE stock_batches SET status = 'blocked_expired', block_reason = ?, qty_on_hand = 0 WHERE id = ?", [
      reason.trim(),
      batchId,
    ]);

    const item = await queryOne<{ medicine_id: number | null }>('SELECT medicine_id FROM store_items WHERE id = ?', [batch.item_id]);
    if (item?.medicine_id && batch.location === 'dispensary') {
      await syncMedicineFromBatches(item.medicine_id);
    }

    const writeOffVal = Number((Number(batch.qty_on_hand) * Number(batch.unit_cost || 0)).toFixed(2));
    let jeId: number | null = null;
    if (batch.status === 'active' && Number(batch.qty_on_hand) > 0 && writeOffVal > 0) {
      const je = await postJournalEntry({
        sourceType: 'stock_writeoff',
        sourceId: batchId,
        description: `Expired/damaged batch quarantine write-off (${batch.batch_number})`,
        postedBy: req.user!.id,
        lines: [
          { accountCode: '5020', debit: writeOffVal, memo: `Quarantine ${batch.batch_number}: ${reason.trim()}` },
          { accountCode: '1200', credit: writeOffVal, memo: `${batch.qty_on_hand} units blocked` },
        ],
      });
      jeId = je.entryId;
    }

    if (Number(batch.qty_on_hand) > 0) {
      await execute(
        `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, journal_entry_id, created_by)
         VALUES (?, ?, ?, 'write_off', ?, ?, ?, 'stock_batch', ?, ?, ?)`,
        [batch.item_id, batchId, batch.location, -Number(batch.qty_on_hand), Number(batch.unit_cost || 0), writeOffVal, batchId, jeId, req.user!.id]
      );
    }

    await writeAuditLog({
      user: req.user,
      action: 'store.batch.block',
      entityType: 'stock_batch',
      entityId: batchId,
      before: { status: batch.status, qty_on_hand: batch.qty_on_hand },
      after: { status: 'blocked_expired', batch_number: batch.batch_number, writeOffVal },
      reason: reason.trim(),
      req,
    });
    return { ok: true as const, writeOffVal };
  });

  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('store:updated', { batchId });
  broadcastClinicEvent('pharmacy:updated', { batchId });
  res.json(result);
});

// ---------------------------------------------------------------------------
// STOCK COUNT ADJUSTMENTS (maker-checker): a storekeeper records a physical count,
// a different Finance/Manager user approves it, and only then do stock and GL change.
// ---------------------------------------------------------------------------
router.get('/store/adjustments', requireAuth, requirePermission('store.item.read', 'accounting.ledger.manage', 'accounting.expense.approve'), async (_req, res) => {
  const rows = await query(
    `SELECT sa.*, si.code AS item_code, si.name AS item_name, sb.batch_number,
            ru.full_name AS requested_by_name, du.full_name AS decided_by_name
     FROM stock_adjustments sa
     INNER JOIN store_items si ON si.id = sa.item_id
     INNER JOIN stock_batches sb ON sb.id = sa.batch_id
     LEFT JOIN users ru ON ru.id = sa.requested_by
     LEFT JOIN users du ON du.id = sa.decided_by
     ORDER BY sa.id DESC LIMIT 300`
  );
  res.json({ adjustments: rows });
});

router.post('/store/adjustments', requireAuth, requirePermission('store.expiry.manage', 'store.requisition.issue'), async (req: AuthRequest, res: Response) => {
  const { batch_id, counted_qty, reason } = req.body || {};
  const counted = Math.floor(Number(counted_qty));
  if (!batch_id || !Number.isFinite(counted) || counted < 0 || String(reason || '').trim().length < 5) {
    return res.status(400).json({ error: 'Batch, a non-negative counted quantity, and a reason (min 5 characters) are required.' });
  }
  const batch = await queryOne<{ id: number; item_id: number; location: string; qty_on_hand: number; unit_cost: number; status: string }>(
    'SELECT id, item_id, location, qty_on_hand, unit_cost, status FROM stock_batches WHERE id = ?',
    [Number(batch_id)]
  );
  if (!batch) return res.status(404).json({ error: 'Stock batch not found.' });
  if (batch.status === 'blocked_expired') return res.status(409).json({ error: 'Blocked batches cannot be count-adjusted.' });
  if (counted === Number(batch.qty_on_hand)) return res.status(400).json({ error: 'Counted quantity equals system quantity; nothing to adjust.' });
  const pending = await queryOne<{ id: number }>("SELECT id FROM stock_adjustments WHERE batch_id = ? AND status = 'pending' LIMIT 1", [batch.id]);
  if (pending) return res.status(409).json({ error: 'This batch already has a pending count adjustment.' });
  const ins = await execute(
    `INSERT INTO stock_adjustments (batch_id, item_id, location, system_qty, counted_qty, unit_cost, reason, status, requested_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [batch.id, batch.item_id, batch.location, Number(batch.qty_on_hand), counted, Number(batch.unit_cost || 0), String(reason).trim(), req.user!.id]
  );
  await createNotification({
    targetRole: 'ACC',
    title: 'Stock Count Adjustment Awaiting Approval',
    message: `Batch #${batch.id} (${batch.location}): system ${batch.qty_on_hand}, counted ${counted}.`,
    severity: 'warning',
    entityType: 'stock_adjustment',
    entityId: ins.insertId,
  });
  await writeAuditLog({
    user: req.user,
    action: 'store.adjustment.request',
    entityType: 'stock_adjustment',
    entityId: ins.insertId,
    after: { batch_id: batch.id, system_qty: batch.qty_on_hand, counted_qty: counted },
    reason: String(reason).trim(),
    req,
  });
  res.status(201).json({ id: ins.insertId, status: 'pending' });
});

router.post('/store/adjustments/:id/decide', requireAuth, requirePermission('accounting.ledger.manage', 'accounting.expense.approve'), async (req: AuthRequest, res: Response) => {
  const id = Number(req.params.id);
  const { decision, decision_note } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Decision must be approved or rejected.' });
  const result = await withTransaction(() => decideStockAdjustment(id, decision, decision_note || null, req.user!, req));
  if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
  broadcastClinicEvent('store:updated', { adjustmentId: id });
  res.json(result);
});

router.get(
  '/store/counts/sheet',
  requireAuth,
  requirePermission('store.count.submit', 'store.expiry.manage', 'store.requisition.issue'),
  async (req: AuthRequest, res: Response) => {
    const location = String(req.query.location || 'ward').trim();
    if (!canCountLocation(req.user!, location)) {
      return res.status(403).json({ error: 'You can only count your own department or ward store.' });
    }
    const loc = await queryOne<{ code: string; name: string }>('SELECT code, name FROM inventory_locations WHERE code = ? AND active = 1', [location]);
    if (!loc) return res.status(404).json({ error: 'Unknown store location.' });
    const lines = await query(
      `SELECT sb.id AS batch_id, sb.batch_number, sb.expiry_date, si.id AS item_id, si.code AS item_code, si.name AS item_name, si.unit,
              (SELECT COUNT(*) FROM stock_adjustments sa WHERE sa.batch_id = sb.id AND sa.status = 'pending') AS pending_adjustments
       FROM stock_batches sb
       INNER JOIN store_items si ON si.id = sb.item_id
       WHERE sb.location = ? AND sb.status IN ('active','depleted') AND (sb.qty_on_hand > 0 OR sb.status = 'active')
       ORDER BY si.name ASC, COALESCE(sb.expiry_date, '9999-12-31') ASC, sb.id ASC`,
      [loc.code]
    );
    res.json({ location: loc, lines });
  }
);

router.get(
  '/store/counts',
  requireAuth,
  requirePermission('store.count.submit', 'store.item.read', 'accounting.ledger.manage', 'accounting.expense.approve'),
  async (req: AuthRequest, res: Response) => {
    const location = req.query.location ? String(req.query.location).trim() : '';
    const rows = await query(
      `SELECT sc.*, u.full_name AS counted_by_name, du.full_name AS decided_by_name, il.name AS location_name,
              (SELECT COUNT(*) FROM stock_adjustments sa WHERE sa.count_id = sc.id AND sa.status = 'pending') AS pending_count
       FROM stock_counts sc
       LEFT JOIN users u ON u.id = sc.counted_by
       LEFT JOIN users du ON du.id = sc.decided_by
       LEFT JOIN inventory_locations il ON il.code = sc.location
       ${location ? 'WHERE sc.location = ?' : ''}
       ORDER BY sc.id DESC LIMIT 100`,
      location ? [location] : []
    );
    res.json({ counts: rows });
  }
);

router.get(
  '/store/counts/:id',
  requireAuth,
  requirePermission('store.count.submit', 'store.item.read', 'accounting.ledger.manage', 'accounting.expense.approve'),
  async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const count = await queryOne<Record<string, unknown>>(
      `SELECT sc.*, u.full_name AS counted_by_name, il.name AS location_name
       FROM stock_counts sc LEFT JOIN users u ON u.id = sc.counted_by LEFT JOIN inventory_locations il ON il.code = sc.location
       WHERE sc.id = ?`,
      [id]
    );
    if (!count) return res.status(404).json({ error: 'Stock count not found.' });
    const lines = await query(
      `SELECT scl.*, si.code AS item_code, si.name AS item_name, sb.batch_number, sb.expiry_date,
              (scl.counted_qty - scl.system_qty) AS variance,
              ROUND((scl.counted_qty - scl.system_qty) * scl.unit_cost, 2) AS variance_value,
              sa.status AS adjustment_status, sa.decision_note
       FROM stock_count_lines scl
       INNER JOIN store_items si ON si.id = scl.item_id
       INNER JOIN stock_batches sb ON sb.id = scl.batch_id
       LEFT JOIN stock_adjustments sa ON sa.id = scl.adjustment_id
       WHERE scl.count_id = ?
       ORDER BY CASE WHEN scl.counted_qty <> scl.system_qty THEN 0 ELSE 1 END, si.name ASC`,
      [id]
    );
    res.json({ count, lines });
  }
);

router.post(
  '/store/counts',
  requireAuth,
  requirePermission('store.count.submit', 'store.expiry.manage', 'store.requisition.issue'),
  async (req: AuthRequest, res: Response) => {
    const { location, lines, note } = req.body || {};
    const loc = String(location || '').trim();
    if (!loc || !Array.isArray(lines) || lines.length === 0) {
      return res.status(400).json({ error: 'Location and at least one counted line are required.' });
    }
    if (!canCountLocation(req.user!, loc)) {
      return res.status(403).json({ error: 'You can only count your own department or ward store.' });
    }
    const seen = new Set<number>();
    const clean: Array<{ batchId: number; counted: number }> = [];
    for (const l of lines) {
      const batchId = Number(l?.batch_id);
      const counted = Number(l?.counted_qty);
      if (!Number.isInteger(batchId) || !Number.isInteger(counted) || counted < 0) {
        return res.status(400).json({ error: 'Each line needs a batch and a whole, non-negative counted quantity.' });
      }
      if (seen.has(batchId)) return res.status(400).json({ error: `Batch #${batchId} appears more than once.` });
      seen.add(batchId);
      clean.push({ batchId, counted });
    }

    const result = await withTransaction(async () => {
      const locRow = await queryOne<{ code: string; name: string }>('SELECT code, name FROM inventory_locations WHERE code = ? AND active = 1', [loc]);
      if (!locRow) return { ok: false as const, error: 'Unknown store location.', httpStatus: 404 };
      const countNumber = await nextSequence('SC');
      const reasonBase = `Stock count ${countNumber}${note ? `: ${String(note).trim().slice(0, 180)}` : ''}`;
      const cRes = await execute(
        "INSERT INTO stock_counts (count_number, location, status, note, counted_by) VALUES (?, ?, 'submitted', ?, ?)",
        [countNumber, locRow.code, note ? String(note).trim().slice(0, 250) : null, req.user!.id]
      );
      const countId = cRes.insertId;
      let varianceCount = 0;
      let varianceValue = 0;
      for (const l of clean) {
        const batch = await queryOne<{ id: number; item_id: number; location: string; qty_on_hand: number; unit_cost: number; status: string }>(
          'SELECT id, item_id, location, qty_on_hand, unit_cost, status FROM stock_batches WHERE id = ?',
          [l.batchId]
        );
        if (!batch || batch.location !== locRow.code) {
          return { ok: false as const, error: `Batch #${l.batchId} is not stocked at ${locRow.name}.`, httpStatus: 400 };
        }
        if (batch.status === 'blocked_expired') {
          return { ok: false as const, error: `Batch #${l.batchId} is blocked and cannot be counted.`, httpStatus: 409 };
        }
        const pending = await queryOne<{ id: number }>("SELECT id FROM stock_adjustments WHERE batch_id = ? AND status = 'pending' LIMIT 1", [batch.id]);
        if (pending) {
          return { ok: false as const, error: `Batch #${batch.id} already has a count waiting for Finance approval.`, httpStatus: 409 };
        }
        const systemQty = Number(batch.qty_on_hand);
        const unitCost = Number(batch.unit_cost || 0);
        let adjustmentId: number | null = null;
        if (l.counted !== systemQty) {
          const aRes = await execute(
            `INSERT INTO stock_adjustments (batch_id, item_id, location, system_qty, counted_qty, unit_cost, reason, status, requested_by, count_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
            [batch.id, batch.item_id, batch.location, systemQty, l.counted, unitCost, reasonBase, req.user!.id, countId]
          );
          adjustmentId = aRes.insertId;
          varianceCount += 1;
          varianceValue = Number((varianceValue + (l.counted - systemQty) * unitCost).toFixed(2));
        }
        await execute(
          'INSERT INTO stock_count_lines (count_id, batch_id, item_id, system_qty, counted_qty, unit_cost, adjustment_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [countId, batch.id, batch.item_id, systemQty, l.counted, unitCost, adjustmentId]
        );
      }
      const status = varianceCount > 0 ? 'submitted' : 'closed';
      await execute('UPDATE stock_counts SET line_count = ?, variance_count = ?, variance_value = ?, status = ? WHERE id = ?', [
        clean.length,
        varianceCount,
        varianceValue,
        status,
        countId,
      ]);
      if (varianceCount > 0) {
        await createNotification({
          targetRole: 'ACC',
          title: 'Stock Count Awaiting Approval',
          message: `${countNumber} (${locRow.name}): ${varianceCount} variance line(s), net ${varianceValue.toFixed(2)}.`,
          severity: 'warning',
          entityType: 'stock_count',
          entityId: countId,
        });
      }
      await writeAuditLog({
        user: req.user,
        action: 'store.count.submit',
        entityType: 'stock_count',
        entityId: countId,
        after: { countNumber, location: locRow.code, lines: clean.length, varianceCount, varianceValue },
        req,
      });
      return { ok: true as const, id: countId, countNumber, status, lineCount: clean.length, varianceCount, varianceValue };
    });
    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    res.status(201).json(result);
  }
);

router.post(
  '/store/counts/:id/decide',
  requireAuth,
  requirePermission('accounting.ledger.manage', 'accounting.expense.approve'),
  async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const { decision, decision_note } = req.body || {};
    if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Decision must be approved or rejected.' });
    const result = await withTransaction(async () => {
      const count = await queryOne<{ id: number; count_number: string; status: string; counted_by: number }>('SELECT * FROM stock_counts WHERE id = ?', [id]);
      if (!count) return { ok: false as const, error: 'Stock count not found.', httpStatus: 404 };
      if (count.status !== 'submitted') return { ok: false as const, error: `Stock count is already ${count.status}.`, httpStatus: 409 };
      if (Number(count.counted_by) === req.user!.id) {
        return { ok: false as const, error: 'Segregation of duties: you cannot approve your own stock count.', httpStatus: 403 };
      }
      const pending = await query<{ id: number }>("SELECT id FROM stock_adjustments WHERE count_id = ? AND status = 'pending' ORDER BY id ASC", [id]);
      let applied = 0;
      let stale = 0;
      for (const p of pending) {
        const r = await decideStockAdjustment(p.id, decision, decision_note || null, req.user!, req);
        if (r.ok) {
          applied += 1;
        } else if (r.httpStatus === 409) {
          // Stock moved after the count (a dose was charged, an issue arrived). Mark the line for recount.
          await execute("UPDATE stock_adjustments SET status = 'stale', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?", [
            req.user!.id,
            nowSql(),
            'Stock moved after the count; recount this batch.',
            p.id,
          ]);
          stale += 1;
        } else {
          return { ok: false as const, error: r.error, httpStatus: r.httpStatus };
        }
      }
      await execute("UPDATE stock_counts SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?", [
        decision === 'approved' ? 'approved' : 'rejected',
        req.user!.id,
        nowSql(),
        id,
      ]);
      await writeAuditLog({
        user: req.user,
        action: decision === 'approved' ? 'store.count.approve' : 'store.count.reject',
        entityType: 'stock_count',
        entityId: id,
        after: { countNumber: count.count_number, applied, stale },
        reason: decision_note || null,
        req,
      });
      return { ok: true as const, status: decision, applied, stale };
    });
    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('store:updated', { stockCountId: id });
    res.json(result);
  }
);

router.post(
  '/store/consumptions',
  requireAuth,
  requirePermission('store.requisition.create', 'store.requisition.issue', 'nursing.procedure.perform', 'lab.result.enter', 'ipd.bed.assign'),
  async (req: AuthRequest, res: Response) => {
    const { location_code, item_id, batch_id, quantity, department_note } = req.body || {};
    const qty = Math.floor(Number(quantity || 0));
    if (!location_code || !item_id || qty <= 0) {
      return res.status(400).json({ error: 'Department location, item, and positive quantity are required.' });
    }
    const today = await getClinicToday();

    const result = await withTransaction(async () => {
      const loc = await queryOne<{ code: string; name: string }>('SELECT code, name FROM inventory_locations WHERE code = ? AND active = 1', [
        String(location_code),
      ]);
      if (!loc) return { ok: false as const, error: 'Invalid department location.', httpStatus: 400 };
      if ((loc.code === 'main_store' || loc.code === 'dispensary') && !hasPermission(req.user!, 'store.requisition.issue')) {
        return {
          ok: false as const,
          error: 'Department consumption cannot draw from Main Store or Dispensary stock; requisition the items to your department first.',
          httpStatus: 403,
        };
      }

      const item = await queryOne<{ id: number; code: string; name: string; medicine_id: number | null }>(
        'SELECT id, code, name, medicine_id FROM store_items WHERE id = ?',
        [Number(item_id)]
      );
      if (!item) return { ok: false as const, error: 'Store item not found.', httpStatus: 404 };

      const batches = await query<{ id: number; batch_number: string; qty_on_hand: number; unit_cost: number }>(
        `SELECT id, batch_number, qty_on_hand, unit_cost
         FROM stock_batches
         WHERE item_id = ? AND location = ? AND status = 'active' AND qty_on_hand > 0
           AND (expiry_date IS NULL OR expiry_date >= ?)
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, COALESCE(expiry_date, '9999-12-31') ASC, id ASC`,
        [item.id, loc.code, today, batch_id ? Number(batch_id) : -1]
      );
      const avail = batches.reduce((s, b) => s + Number(b.qty_on_hand), 0);
      if (avail < qty) {
        return {
          ok: false as const,
          error: `Insufficient ${loc.name} stock for ${item.name} (available: ${avail}, requested: ${qty}).`,
          httpStatus: 409,
        };
      }

      const consNum = await nextSequence('CON');
      let need = qty;
      let totalCost = 0;
      let primaryBatchId: number | null = null;
      for (const b of batches) {
        if (need <= 0) break;
        const take = Math.min(need, Number(b.qty_on_hand));
        const upd = await execute(
          "UPDATE stock_batches SET qty_on_hand = qty_on_hand - ?, status = CASE WHEN qty_on_hand - ? <= 0 THEN 'depleted' ELSE 'active' END WHERE id = ? AND qty_on_hand >= ?",
          [take, take, b.id, take]
        );
        if (upd.affectedRows === 0) {
          return { ok: false as const, error: `Concurrent update on batch ${b.batch_number}; retry.`, httpStatus: 409 };
        }
        if (!primaryBatchId) primaryBatchId = b.id;
        const unitCost = Number(b.unit_cost || 0);
        const lineCost = Number((take * unitCost).toFixed(2));
        totalCost = Number((totalCost + lineCost).toFixed(2));
        await execute(
          `INSERT INTO stock_movements (item_id, batch_id, location, movement_type, quantity_change, unit_cost, total_cost, reference_type, reference_id, created_by)
           VALUES (?, ?, ?, 'dept_consume', ?, ?, ?, 'department_consumption', NULL, ?)`,
          [item.id, b.id, loc.code, -take, unitCost, lineCost, req.user!.id]
        );
        need -= take;
      }

      const avgCost = qty > 0 ? Number((totalCost / qty).toFixed(2)) : 0;
      const dcRes = await execute(
        `INSERT INTO department_consumptions (consumption_number, location_code, item_id, batch_id, quantity, unit_cost, total_cost, consumed_by, department_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [consNum, loc.code, item.id, primaryBatchId, qty, avgCost, totalCost, req.user!.id, department_note?.trim() || null]
      );

      if (totalCost > 0) {
        await postJournalEntry({
          sourceType: 'dept_consume',
          sourceId: dcRes.insertId,
          description: `Department consumption ${consNum} (${loc.name}: ${item.name})`,
          postedBy: req.user!.id,
          lines: [
            { accountCode: '5010', debit: totalCost, memo: `${loc.name} usage: ${item.code} x ${qty}` },
            { accountCode: '1200', credit: totalCost, memo: `${loc.code} store stock consumed` },
          ],
        });
      }

      if (item.medicine_id && loc.code === 'dispensary') {
        await syncMedicineFromBatches(item.medicine_id);
      }

      await writeAuditLog({
        user: req.user,
        action: 'store.consumption.create',
        entityType: 'department_consumption',
        entityId: dcRes.insertId,
        after: { consumptionNumber: consNum, location: loc.code, item: item.code, qty, totalCost },
        req,
      });

      return { ok: true as const, id: dcRes.insertId, consumptionNumber: consNum, totalCost };
    });

    if (!result.ok) return res.status(result.httpStatus).json({ error: result.error });
    broadcastClinicEvent('store:updated', { consumptionNumber: result.consumptionNumber });
    res.status(201).json(result);
  }
);

router.get(
  '/inventory/reports',
  requireAuth,
  requirePermission('store.item.read', 'pharmacy.report.view', 'finance.report.view'),
  async (req, res) => {
    const today = await getClinicToday();
    const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const in60 = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
    const in90 = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
    const locFilter = req.query.location ? String(req.query.location).trim() : '';
    const typeFilter = req.query.item_type ? String(req.query.item_type).trim() : '';
    const from = req.query.from ? String(req.query.from).slice(0, 10) : '2000-01-01';
    const to = req.query.to ? String(req.query.to).slice(0, 10) : '2099-12-31';

    const batchClauses: string[] = ["(sb.qty_on_hand > 0 OR sb.status = 'blocked_expired')"];
    const batchParams: unknown[] = [];
    if (locFilter && locFilter !== 'all') {
      batchClauses.push('sb.location = ?');
      batchParams.push(locFilter);
    }
    if (typeFilter && ['medicine', 'non_medicine'].includes(typeFilter)) {
      batchClauses.push("COALESCE(im.item_type, CASE WHEN si.category = 'medicine' THEN 'medicine' ELSE 'non_medicine' END) = ?");
      batchParams.push(typeFilter);
    }

    const [stockBalance, consumptions, deptTransfers] = await Promise.all([
      query<Record<string, unknown>>(
        `SELECT sb.id AS batch_id, sb.batch_number, sb.location, sb.expiry_date, sb.qty_on_hand, sb.initial_qty,
                sb.unit_cost,
                CASE WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price ELSE COALESCE(ib.default_selling_price, si.selling_price, 0) END AS unit_selling_price,
                sb.status, sb.received_at,
                si.id AS item_id, si.code AS sku_code, si.name AS item_name, si.category, si.unit AS base_uom,
                ib.id AS brand_sku_id, COALESCE(ib.brand_name, si.name) AS brand_name, ib.manufacturer,
                im.id AS master_id, COALESCE(im.generic_name, si.name) AS generic_name,
                COALESCE(im.item_type, CASE WHEN si.category = 'medicine' THEN 'medicine' ELSE 'non_medicine' END) AS item_type,
                COALESCE(im.requires_expiry, 1) AS requires_expiry,
                ROUND(sb.qty_on_hand * sb.unit_cost, 2) AS cost_value,
                ROUND(sb.qty_on_hand * (CASE WHEN COALESCE(sb.unit_selling_price, 0) > 0 THEN sb.unit_selling_price ELSE COALESCE(ib.default_selling_price, si.selling_price, 0) END), 2) AS retail_value
         FROM stock_batches sb
         INNER JOIN store_items si ON si.id = sb.item_id
         LEFT JOIN inventory_brand_skus ib ON ib.id = sb.brand_sku_id
         LEFT JOIN inventory_item_masters im ON im.id = ib.master_id
         WHERE ${batchClauses.join(' AND ')}
         ORDER BY COALESCE(im.generic_name, si.name) ASC, COALESCE(ib.brand_name, si.name) ASC, CASE WHEN sb.expiry_date IS NULL THEN 1 ELSE 0 END, sb.expiry_date ASC, sb.id ASC`,
        batchParams
      ),
      query<Record<string, unknown>>(
        `SELECT dc.*, si.code AS item_code, si.name AS item_name, si.category, si.unit,
                COALESCE(im.item_type, CASE WHEN si.category = 'medicine' THEN 'medicine' ELSE 'non_medicine' END) AS item_type,
                il.name AS location_name, u.full_name AS consumed_by_name, sb.batch_number
         FROM department_consumptions dc
         INNER JOIN store_items si ON si.id = dc.item_id
         LEFT JOIN inventory_brand_skus ib ON ib.store_item_id = si.id
         LEFT JOIN inventory_item_masters im ON im.id = ib.master_id
         LEFT JOIN inventory_locations il ON il.code = dc.location_code
         LEFT JOIN users u ON u.id = dc.consumed_by
         LEFT JOIN stock_batches sb ON sb.id = dc.batch_id
         WHERE substr(dc.consumed_at, 1, 10) BETWEEN ? AND ?
           ${locFilter && locFilter !== 'all' ? 'AND dc.location_code = ?' : ''}
         ORDER BY dc.id DESC`,
        locFilter && locFilter !== 'all' ? [from, to, locFilter] : [from, to]
      ),
      query<Record<string, unknown>>(
        `SELECT sm.location, COALESCE(il.name, sm.location) AS location_name,
                si.category, COUNT(*) AS tx_count,
                SUM(ABS(sm.quantity_change)) AS total_units,
                ROUND(SUM(sm.total_cost), 2) AS total_cost
         FROM stock_movements sm
         INNER JOIN store_items si ON si.id = sm.item_id
         LEFT JOIN inventory_locations il ON il.code = sm.location
         WHERE sm.movement_type IN ('dept_consume', 'transfer_in')
           AND sm.location != 'main_store'
           AND substr(sm.created_at, 1, 10) BETWEEN ? AND ?
         GROUP BY sm.location, si.category
         ORDER BY total_cost DESC`,
        [from, to]
      ),
    ]);

    const activeStock = stockBalance.filter((r) => r.status === 'active' && Number(r.qty_on_hand) > 0);
    const totalCostValue = Number(activeStock.reduce((s, r) => s + Number(r.cost_value || 0), 0).toFixed(2));
    const totalRetailValue = Number(activeStock.reduce((s, r) => s + Number(r.retail_value || 0), 0).toFixed(2));
    const medicineCostValue = Number(
      activeStock.filter((r) => r.item_type === 'medicine').reduce((s, r) => s + Number(r.cost_value || 0), 0).toFixed(2)
    );
    const medicineRetailValue = Number(
      activeStock.filter((r) => r.item_type === 'medicine').reduce((s, r) => s + Number(r.retail_value || 0), 0).toFixed(2)
    );
    const nonMedCostValue = Number(
      activeStock.filter((r) => r.item_type !== 'medicine').reduce((s, r) => s + Number(r.cost_value || 0), 0).toFixed(2)
    );

    const byLocationMap = new Map<string, { location: string; units: number; cost_value: number; retail_value: number }>();
    for (const r of activeStock) {
      const loc = String(r.location);
      const cur = byLocationMap.get(loc) || { location: loc, units: 0, cost_value: 0, retail_value: 0 };
      cur.units += Number(r.qty_on_hand || 0);
      cur.cost_value = Number((cur.cost_value + Number(r.cost_value || 0)).toFixed(2));
      cur.retail_value = Number((cur.retail_value + Number(r.retail_value || 0)).toFixed(2));
      byLocationMap.set(loc, cur);
    }

    const expiryReport = activeStock
      .filter((r) => r.expiry_date && String(r.expiry_date) <= in90)
      .map((r) => {
        const exp = String(r.expiry_date);
        const daysLeft = Math.ceil((new Date(`${exp}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86400000);
        const alert_band =
          exp < today ? 'expired' : exp <= in30 ? 'critical_30d' : exp <= in60 ? 'warning_60d' : 'watch_90d';
        return {
          ...r,
          days_left: daysLeft,
          alert_band,
        };
      });

    const consByDeptMap = new Map<string, { location_code: string; location_name: string; events: number; total_units: number; total_cost: number }>();
    for (const c of consumptions) {
      const code = String(c.location_code);
      const cur = consByDeptMap.get(code) || {
        location_code: code,
        location_name: String(c.location_name || code),
        events: 0,
        total_units: 0,
        total_cost: 0,
      };
      cur.events += 1;
      cur.total_units += Number(c.quantity || 0);
      cur.total_cost = Number((cur.total_cost + Number(c.total_cost || 0)).toFixed(2));
      consByDeptMap.set(code, cur);
    }

    res.json({
      generatedAt: nowSql(),
      range: { from, to },
      stockBalance,
      valuation: {
        summary: {
          totalBatches: activeStock.length,
          totalUnits: activeStock.reduce((s, r) => s + Number(r.qty_on_hand || 0), 0),
          totalCostValue,
          totalRetailValue,
          projectedMargin: Number((medicineRetailValue - medicineCostValue).toFixed(2)),
          medicineCostValue,
          medicineRetailValue,
          nonMedCostValue,
        },
        byLocation: Array.from(byLocationMap.values()),
        rows: activeStock,
      },
      expiryReport: {
        summary: {
          expiredCount: expiryReport.filter((x) => x.alert_band === 'expired').length,
          critical30dCount: expiryReport.filter((x) => x.alert_band === 'critical_30d').length,
          warning60dCount: expiryReport.filter((x) => x.alert_band === 'warning_60d').length,
          watch90dCount: expiryReport.filter((x) => x.alert_band === 'watch_90d').length,
          valueAtRisk: Number(expiryReport.reduce((s, x) => s + Number((x as Record<string, unknown>).cost_value || 0), 0).toFixed(2)),
        },
        rows: expiryReport,
      },
      departmentalConsumption: {
        byDepartment: Array.from(consByDeptMap.values()),
        transfersAndMovements: deptTransfers,
        rows: consumptions,
      },
    });
  }
);

export default router;
