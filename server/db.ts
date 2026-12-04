import mysql from 'mysql2/promise';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

export type DbDialect = 'mysql' | 'sqlite';

// Duties the System Administrator role must never hold (segregation of duties).
const ADM_EXCLUDED_PERMISSIONS = [
  'visit.update', 'visit.close', 'consultation.write', 'prescription.create', 'vitals.create',
  'order.lab.create', 'order.imaging.create', 'nursing.procedure.perform', 'ipd.admission.create',
  'ipd.mar.give', 'ipd.discharge.create', 'lab.sample.collect', 'lab.result.enter', 'lab.result.verify',
  'imaging.exam.perform', 'imaging.report.finalise', 'pharmacy.dispense', 'pharmacy.sale.walkin',
  'billing.payment.create', 'billing.shift.manage', 'billing.deposit.create',
  'billing.deposit.refund', 'ipd.charge.post', 'ipd.bill.finalize', 'store.count.submit',
];

let mysqlPool: mysql.Pool | null = null;
let sqliteDb: Database.Database | null = null;
let activeDialect: DbDialect = 'sqlite';

interface TxContext {
  dialect: DbDialect;
  mysqlConn?: mysql.PoolConnection;
}

const txStorage = new AsyncLocalStorage<TxContext>();
let sqliteTxMutex: Promise<void> = Promise.resolve();
// Resolves when the currently open SQLite transaction ends. SQLite uses one shared
// connection, so writes issued outside a transaction must wait for it; otherwise they
// would silently join (and be rolled back with) another request's transaction.
let sqliteActiveTxDone: Promise<void> | null = null;

/**
 * A transaction body may return `{ ok: false, ... }` to signal a handled failure.
 * Such results roll the transaction back, so earlier writes in the body are discarded.
 */
function isFailureResult(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && (value as { ok?: unknown }).ok === false;
}

export function getDialect(): DbDialect {
  return activeDialect;
}

export function nowSql(d: Date = new Date()): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

export async function closeDatabase(): Promise<void> {
  if (mysqlPool) {
    await mysqlPool.end();
    mysqlPool = null;
  }
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
}

export async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const ctx = txStorage.getStore();
  if (activeDialect === 'mysql') {
    if (ctx?.mysqlConn) {
      const [rows] = await ctx.mysqlConn.query(sql, params as never);
      return rows as T[];
    }
    if (mysqlPool) {
      const [rows] = await mysqlPool.query(sql, params as never);
      return rows as T[];
    }
  }
  if (!sqliteDb) throw new Error('Database not initialized');
  const stmt = sqliteDb.prepare(sql);
  return stmt.all(...params) as T[];
}

export async function queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

export async function execute(sql: string, params: unknown[] = []): Promise<{ insertId: number; affectedRows: number }> {
  const ctx = txStorage.getStore();
  if (activeDialect === 'mysql') {
    if (ctx?.mysqlConn) {
      const [result] = (await ctx.mysqlConn.query(sql, params as never)) as unknown as [
        { insertId: number; affectedRows: number },
        unknown,
      ];
      return { insertId: Number(result.insertId || 0), affectedRows: Number(result.affectedRows || 0) };
    }
    if (mysqlPool) {
      const [result] = (await mysqlPool.query(sql, params as never)) as unknown as [
        { insertId: number; affectedRows: number },
        unknown,
      ];
      return { insertId: Number(result.insertId || 0), affectedRows: Number(result.affectedRows || 0) };
    }
  }
  if (!sqliteDb) throw new Error('Database not initialized');
  while (!ctx && sqliteActiveTxDone) {
    await sqliteActiveTxDone;
  }
  const stmt = sqliteDb.prepare(sql);
  const info = stmt.run(...params);
  return { insertId: Number(info.lastInsertRowid || 0), affectedRows: Number(info.changes || 0) };
}

export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const existing = txStorage.getStore();
  if (existing) {
    return fn();
  }

  if (activeDialect === 'mysql' && mysqlPool) {
    const conn = await mysqlPool.getConnection();
    await conn.beginTransaction();
    try {
      const result = await txStorage.run({ dialect: 'mysql', mysqlConn: conn }, fn);
      if (isFailureResult(result)) {
        await conn.rollback().catch(() => {});
        return result;
      }
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  if (!sqliteDb) throw new Error('Database not initialized');

  let releaseMutex!: () => void;
  const prevMutex = sqliteTxMutex;
  sqliteTxMutex = new Promise<void>((resolve) => {
    releaseMutex = resolve;
  });

  await prevMutex;
  let markTxDone!: () => void;
  try {
    sqliteDb.exec('BEGIN IMMEDIATE');
    sqliteActiveTxDone = new Promise<void>((resolve) => {
      markTxDone = resolve;
    });
    try {
      const result = await txStorage.run({ dialect: 'sqlite' }, fn);
      if (isFailureResult(result)) {
        sqliteDb.exec('ROLLBACK');
        return result;
      }
      sqliteDb.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        sqliteDb.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  } finally {
    if (markTxDone) {
      sqliteActiveTxDone = null;
      markTxDone();
    }
    releaseMutex();
  }
}

export async function nextSequence(seqKey: string): Promise<string> {
  return withTransaction(async () => {
    const row = await queryOne<{ prefix: string; current_value: number }>(
      activeDialect === 'mysql'
        ? 'SELECT prefix, current_value FROM sequences WHERE seq_key = ? FOR UPDATE'
        : 'SELECT prefix, current_value FROM sequences WHERE seq_key = ?',
      [seqKey]
    );
    if (!row) {
      throw new Error(`Missing sequence key: ${seqKey}`);
    }
    const nextVal = row.current_value + 1;
    await execute('UPDATE sequences SET current_value = ? WHERE seq_key = ?', [nextVal, seqKey]);
    return `${row.prefix}${String(nextVal).padStart(6, '0')}`;
  });
}

function safeAddColumn(db: Database.Database, table: string, columnDef: string) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  } catch {
    // Column already exists
  }
}

async function initSqliteSchema(db: Database.Database) {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS branches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      address TEXT,
      phone TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'clinical',
      head_name TEXT NULL,
      description TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      system_role INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      module TEXT NOT NULL,
      description TEXT
    );

    CREATE TABLE IF NOT EXISTS role_permissions (
      role_id INTEGER NOT NULL,
      permission_id INTEGER NOT NULL,
      scope TEXT NOT NULL DEFAULT 'all',
      PRIMARY KEY (role_id, permission_id),
      FOREIGN KEY (role_id) REFERENCES roles(id),
      FOREIGN KEY (permission_id) REFERENCES permissions(id)
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      department_id INTEGER NULL,
      employee_id INTEGER NULL,
      username TEXT NULL,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      specialty TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active',
      exception_approved INTEGER NOT NULL DEFAULT 0,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      two_fa_enabled INTEGER NOT NULL DEFAULT 0,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT NULL,
      last_login_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_roles (
      user_id INTEGER NOT NULL,
      role_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, role_id, branch_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (role_id) REFERENCES roles(id)
    );

    CREATE TABLE IF NOT EXISTS sequences (
      seq_key TEXT PRIMARY KEY,
      prefix TEXT NOT NULL,
      current_value INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      mrn TEXT NOT NULL UNIQUE,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      sex TEXT NOT NULL,
      date_of_birth TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NULL,
      address TEXT NULL,
      next_of_kin_name TEXT NULL,
      next_of_kin_phone TEXT NULL,
      blood_group TEXT NULL,
      allergies TEXT NULL,
      patient_type TEXT NOT NULL DEFAULT 'self-pay',
      payer_name TEXT NULL,
      insurance_number TEXT NULL,
      national_id TEXT NULL,
      dob_estimated INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      merged_into_id INTEGER NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by INTEGER NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by INTEGER NULL
    );

    CREATE INDEX IF NOT EXISTS idx_patients_name ON patients(last_name, first_name);
    CREATE INDEX IF NOT EXISTS idx_patients_phone ON patients(phone);

    CREATE TABLE IF NOT EXISTS queue_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      ticket_number TEXT NOT NULL,
      department TEXT NOT NULL DEFAULT 'OPD',
      patient_id INTEGER NOT NULL,
      visit_id INTEGER NULL,
      priority TEXT NOT NULL DEFAULT 'routine',
      status TEXT NOT NULL DEFAULT 'waiting',
      notes TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by INTEGER NULL,
      called_at TEXT NULL,
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      patient_id INTEGER NOT NULL,
      doctor_id INTEGER NOT NULL,
      department_id INTEGER NULL,
      appointment_date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      visit_type TEXT NOT NULL DEFAULT 'consultation',
      reason TEXT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      notes TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by INTEGER NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id),
      FOREIGN KEY (doctor_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      visit_number TEXT NOT NULL UNIQUE,
      patient_id INTEGER NOT NULL,
      doctor_id INTEGER NULL,
      appointment_id INTEGER NULL,
      visit_type TEXT NOT NULL DEFAULT 'walk_in',
      specialty TEXT NULL,
      consultation_invoice_id INTEGER NULL,
      workflow_stage TEXT NOT NULL DEFAULT 'paid_awaiting_vitals',
      triage_priority TEXT NOT NULL DEFAULT 'routine',
      chief_complaint TEXT NULL,
      history_notes TEXT NULL,
      exam_notes TEXT NULL,
      diagnosis_code TEXT NULL,
      diagnosis_text TEXT NULL,
      treatment_plan TEXT NULL,
      follow_up_date TEXT NULL,
      status TEXT NOT NULL DEFAULT 'triage',
      closed_at TEXT NULL,
      closed_by INTEGER NULL,
      reopen_reason TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by INTEGER NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS vitals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NULL,
      admission_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      bp_systolic INTEGER NULL,
      bp_diastolic INTEGER NULL,
      temperature REAL NULL,
      pulse INTEGER NULL,
      respiratory_rate INTEGER NULL,
      spo2 INTEGER NULL,
      weight_kg REAL NULL,
      height_cm REAL NULL,
      bmi REAL NULL,
      blood_glucose REAL NULL,
      early_warning_flag INTEGER NOT NULL DEFAULT 0,
      notes TEXT NULL,
      corrected_of_id INTEGER NULL,
      correction_reason TEXT NULL,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
      recorded_by INTEGER NOT NULL,
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      unit_price REAL NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS lab_tests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      sample_type TEXT NOT NULL,
      unit TEXT NULL,
      reference_range TEXT NULL,
      price REAL NOT NULL,
      turnaround_mins INTEGER NOT NULL DEFAULT 60,
      analyte_template_json TEXT NULL
    );

    CREATE TABLE IF NOT EXISTS imaging_catalog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      modality TEXT NOT NULL,
      body_region TEXT NOT NULL,
      price REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS medicines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      generic_name TEXT NOT NULL,
      strength TEXT NOT NULL,
      form TEXT NOT NULL,
      unit_price REAL NOT NULL,
      stock_qty INTEGER NOT NULL DEFAULT 0,
      reorder_level INTEGER NOT NULL DEFAULT 20,
      batch_number TEXT NOT NULL,
      expiry_date TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cashier_shifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      cashier_id INTEGER NOT NULL,
      opening_float REAL NOT NULL DEFAULT 0,
      expected_cash REAL NOT NULL DEFAULT 0,
      counted_cash REAL NULL,
      variance REAL NULL,
      status TEXT NOT NULL DEFAULT 'open',
      opened_at TEXT NOT NULL DEFAULT (datetime('now')),
      closed_at TEXT NULL,
      reconciled_by INTEGER NULL,
      notes TEXT NULL,
      FOREIGN KEY (cashier_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      invoice_number TEXT NOT NULL UNIQUE,
      patient_id INTEGER NULL,
      visit_id INTEGER NULL,
      customer_name TEXT NULL,
      customer_phone TEXT NULL,
      source_type TEXT NULL,
      payer_type TEXT NOT NULL DEFAULT 'self-pay',
      payer_name TEXT NULL,
      subtotal REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unpaid',
      notes TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by INTEGER NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS invoice_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      service_code TEXT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL,
      line_total REAL NOT NULL,
      FOREIGN KEY (invoice_id) REFERENCES invoices(id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER NOT NULL DEFAULT 1,
      invoice_id INTEGER NOT NULL,
      patient_id INTEGER NULL,
      shift_id INTEGER NULL,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      reference_number TEXT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by INTEGER NOT NULL,
      FOREIGN KEY (invoice_id) REFERENCES invoices(id),
      FOREIGN KEY (shift_id) REFERENCES cashier_shifts(id)
    );

    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT NOT NULL UNIQUE,
      payment_id INTEGER NOT NULL,
      invoice_id INTEGER NOT NULL,
      patient_id INTEGER NULL,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL,
      reprint_count INTEGER NOT NULL DEFAULT 0,
      issued_at TEXT NOT NULL DEFAULT (datetime('now')),
      issued_by INTEGER NOT NULL,
      FOREIGN KEY (payment_id) REFERENCES payments(id),
      FOREIGN KEY (invoice_id) REFERENCES invoices(id)
    );

    CREATE TABLE IF NOT EXISTS approval_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      requested_amount REAL NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_by INTEGER NOT NULL,
      decided_by INTEGER NULL,
      decision_note TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at TEXT NULL,
      FOREIGN KEY (requested_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS lab_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NULL,
      admission_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      test_id INTEGER NOT NULL,
      invoice_id INTEGER NULL,
      ordered_by INTEGER NOT NULL,
      urgency TEXT NOT NULL DEFAULT 'routine',
      sample_barcode TEXT NULL,
      collected_by INTEGER NULL,
      collected_at TEXT NULL,
      result_value TEXT NULL,
      previous_result_value TEXT NULL,
      abnormal_flag TEXT NULL,
      result_notes TEXT NULL,
      panel_results_json TEXT NULL,
      rejection_reason TEXT NULL,
      amend_reason TEXT NULL,
      status TEXT NOT NULL DEFAULT 'ordered',
      entered_by INTEGER NULL,
      verified_by INTEGER NULL,
      critical_ack_by INTEGER NULL,
      critical_ack_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      verified_at TEXT NULL,
      FOREIGN KEY (visit_id) REFERENCES visits(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id),
      FOREIGN KEY (test_id) REFERENCES lab_tests(id)
    );

    CREATE TABLE IF NOT EXISTS imaging_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NULL,
      admission_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      catalog_id INTEGER NOT NULL,
      invoice_id INTEGER NULL,
      ordered_by INTEGER NOT NULL,
      urgency TEXT NOT NULL DEFAULT 'routine',
      clinical_question TEXT NULL,
      pregnancy_checked INTEGER NOT NULL DEFAULT 0,
      exam_notes TEXT NULL,
      findings TEXT NULL,
      impression TEXT NULL,
      addendum TEXT NULL,
      repeat_reason TEXT NULL,
      status TEXT NOT NULL DEFAULT 'ordered',
      performed_by INTEGER NULL,
      reported_by INTEGER NULL,
      finalised_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (visit_id) REFERENCES visits(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id),
      FOREIGN KEY (catalog_id) REFERENCES imaging_catalog(id)
    );

    CREATE TABLE IF NOT EXISTS prescriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prescription_number TEXT NULL,
      prescription_type TEXT NOT NULL DEFAULT 'OUTPATIENT',
      visit_id INTEGER NULL,
      admission_id INTEGER NULL,
      bed_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      doctor_id INTEGER NOT NULL,
      invoice_id INTEGER NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      allergy_override_reason TEXT NULL,
      notes TEXT NULL,
      expiry_date TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NULL,
      dispensed_at TEXT NULL,
      dispensed_by INTEGER NULL,
      cancelled_at TEXT NULL,
      cancelled_by INTEGER NULL,
      cancel_reason TEXT NULL,
      discontinued_at TEXT NULL,
      discontinued_by INTEGER NULL,
      discontinue_reason TEXT NULL,
      FOREIGN KEY (visit_id) REFERENCES visits(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS prescription_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prescription_id INTEGER NOT NULL,
      medicine_id INTEGER NOT NULL,
      dosage TEXT NOT NULL,
      frequency TEXT NOT NULL,
      duration_days INTEGER NOT NULL DEFAULT 5,
      quantity INTEGER NOT NULL,
      selected_qty INTEGER NULL,
      dispensed_qty INTEGER NOT NULL DEFAULT 0,
      external_qty INTEGER NOT NULL DEFAULT 0,
      unit_price REAL NOT NULL DEFAULT 0,
      instructions TEXT NULL,
      FOREIGN KEY (prescription_id) REFERENCES prescriptions(id),
      FOREIGN KEY (medicine_id) REFERENCES medicines(id)
    );

    CREATE TABLE IF NOT EXISTS wards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      department TEXT NOT NULL,
      daily_tariff REAL NOT NULL DEFAULT 80.0
    );

    CREATE TABLE IF NOT EXISTS beds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ward_id INTEGER NOT NULL,
      bed_number TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'vacant',
      FOREIGN KEY (ward_id) REFERENCES wards(id)
    );

    CREATE TABLE IF NOT EXISTS admissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_number TEXT NOT NULL UNIQUE,
      patient_id INTEGER NOT NULL,
      visit_id INTEGER NULL,
      admitting_doctor_id INTEGER NOT NULL,
      ward_id INTEGER NOT NULL,
      bed_id INTEGER NULL,
      admission_diagnosis TEXT NOT NULL,
      deposit_paid REAL NOT NULL DEFAULT 0,
      bed_days_billed INTEGER NOT NULL DEFAULT 0,
      last_bed_billed_at TEXT NULL,
      discharge_summary TEXT NULL,
      discharge_cleared INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ordered',
      admitted_at TEXT NOT NULL DEFAULT (datetime('now')),
      discharged_at TEXT NULL,
      FOREIGN KEY (patient_id) REFERENCES patients(id),
      FOREIGN KEY (ward_id) REFERENCES wards(id)
    );

    CREATE TABLE IF NOT EXISTS medication_administrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_id INTEGER NOT NULL,
      medication_order_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      medicine_name TEXT NOT NULL,
      dose TEXT NOT NULL,
      scheduled_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'due',
      reason_not_given TEXT NULL,
      administered_by_name TEXT NULL,
      administered_at TEXT NULL,
      FOREIGN KEY (admission_id) REFERENCES admissions(id)
    );

    CREATE TABLE IF NOT EXISTS inventory_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      location_type TEXT NOT NULL DEFAULT 'clinical_dept',
      department_name TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS inventory_item_masters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      master_code TEXT NOT NULL UNIQUE,
      generic_name TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT 'medicine',
      sub_category TEXT NOT NULL DEFAULT 'prescription',
      dosage_form_or_spec TEXT NOT NULL DEFAULT 'Unit',
      strength TEXT NULL,
      base_uom TEXT NOT NULL DEFAULT 'Unit',
      reorder_level INTEGER NOT NULL DEFAULT 25,
      requires_expiry INTEGER NOT NULL DEFAULT 1,
      notes TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS store_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'medicine',
      unit TEXT NOT NULL DEFAULT 'unit',
      medicine_id INTEGER NULL,
      reorder_level INTEGER NOT NULL DEFAULT 25,
      unit_cost REAL NOT NULL DEFAULT 0,
      selling_price REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (medicine_id) REFERENCES medicines(id)
    );

    CREATE TABLE IF NOT EXISTS inventory_brand_skus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      master_id INTEGER NOT NULL,
      sku_code TEXT NOT NULL UNIQUE,
      brand_name TEXT NOT NULL,
      manufacturer TEXT NULL,
      barcode TEXT NULL,
      store_item_id INTEGER NULL,
      medicine_id INTEGER NULL,
      default_unit_cost REAL NOT NULL DEFAULT 0,
      default_selling_price REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (master_id) REFERENCES inventory_item_masters(id),
      FOREIGN KEY (store_item_id) REFERENCES store_items(id),
      FOREIGN KEY (medicine_id) REFERENCES medicines(id)
    );

    CREATE TABLE IF NOT EXISTS inventory_uom_conversions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_sku_id INTEGER NOT NULL,
      uom_name TEXT NOT NULL,
      conversion_to_base INTEGER NOT NULL DEFAULT 1,
      is_purchase_default INTEGER NOT NULL DEFAULT 0,
      is_dispense_default INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (brand_sku_id) REFERENCES inventory_brand_skus(id)
    );

    CREATE TABLE IF NOT EXISTS stock_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL,
      brand_sku_id INTEGER NULL,
      location TEXT NOT NULL DEFAULT 'main_store',
      batch_number TEXT NOT NULL,
      expiry_date TEXT NULL,
      initial_qty INTEGER NOT NULL DEFAULT 0,
      qty_on_hand INTEGER NOT NULL DEFAULT 0,
      unit_cost REAL NOT NULL DEFAULT 0,
      unit_selling_price REAL NOT NULL DEFAULT 0,
      received_uom TEXT NULL,
      uom_qty REAL NULL,
      status TEXT NOT NULL DEFAULT 'active',
      block_reason TEXT NULL,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (item_id) REFERENCES store_items(id),
      FOREIGN KEY (brand_sku_id) REFERENCES inventory_brand_skus(id)
    );

    CREATE TABLE IF NOT EXISTS goods_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grn_number TEXT NOT NULL UNIQUE,
      supplier_name TEXT NOT NULL,
      invoice_ref TEXT NULL,
      total_cost REAL NOT NULL DEFAULT 0,
      notes TEXT NULL,
      received_by INTEGER NOT NULL,
      received_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS grn_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grn_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      brand_sku_id INTEGER NULL,
      batch_number TEXT NOT NULL,
      expiry_date TEXT NULL,
      quantity INTEGER NOT NULL,
      unit_cost REAL NOT NULL,
      unit_selling_price REAL NOT NULL DEFAULT 0,
      received_uom TEXT NULL,
      uom_qty REAL NULL,
      FOREIGN KEY (grn_id) REFERENCES goods_receipts(id),
      FOREIGN KEY (item_id) REFERENCES store_items(id)
    );

    CREATE TABLE IF NOT EXISTS stock_requisitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      req_number TEXT NOT NULL UNIQUE,
      from_location TEXT NOT NULL DEFAULT 'main_store',
      to_location TEXT NOT NULL DEFAULT 'dispensary',
      status TEXT NOT NULL DEFAULT 'pending',
      notes TEXT NULL,
      requested_by INTEGER NOT NULL,
      issued_by INTEGER NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      issued_at TEXT NULL
    );

    CREATE TABLE IF NOT EXISTS stock_requisition_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requisition_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      brand_sku_id INTEGER NULL,
      requested_qty INTEGER NOT NULL,
      issued_qty INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (requisition_id) REFERENCES stock_requisitions(id),
      FOREIGN KEY (item_id) REFERENCES store_items(id)
    );

    CREATE TABLE IF NOT EXISTS department_consumptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      consumption_number TEXT NOT NULL UNIQUE,
      location_code TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      batch_id INTEGER NULL,
      quantity INTEGER NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0,
      consumed_by INTEGER NOT NULL,
      department_note TEXT NULL,
      consumed_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (item_id) REFERENCES store_items(id),
      FOREIGN KEY (batch_id) REFERENCES stock_batches(id)
    );

    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      location TEXT NOT NULL,
      system_qty INTEGER NOT NULL,
      counted_qty INTEGER NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_by INTEGER NOT NULL,
      requested_at TEXT NOT NULL DEFAULT (datetime('now')),
      decided_by INTEGER NULL,
      decided_at TEXT NULL,
      decision_note TEXT NULL,
      journal_entry_id INTEGER NULL,
      FOREIGN KEY (batch_id) REFERENCES stock_batches(id)
    );

    CREATE TABLE IF NOT EXISTS ipd_deposit_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      rule_type TEXT NOT NULL DEFAULT 'percent',
      value REAL NOT NULL,
      description TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER NULL,
      updated_by INTEGER NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS stock_counts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      count_number TEXT NOT NULL UNIQUE,
      location TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'submitted',
      note TEXT NULL,
      line_count INTEGER NOT NULL DEFAULT 0,
      variance_count INTEGER NOT NULL DEFAULT 0,
      variance_value REAL NOT NULL DEFAULT 0,
      counted_by INTEGER NOT NULL,
      counted_at TEXT NOT NULL DEFAULT (datetime('now')),
      decided_by INTEGER NULL,
      decided_at TEXT NULL
    );

    CREATE TABLE IF NOT EXISTS stock_count_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      count_id INTEGER NOT NULL,
      batch_id INTEGER NOT NULL,
      item_id INTEGER NOT NULL,
      system_qty INTEGER NOT NULL,
      counted_qty INTEGER NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      adjustment_id INTEGER NULL,
      FOREIGN KEY (count_id) REFERENCES stock_counts(id)
    );

    CREATE TABLE IF NOT EXISTS patient_deposits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      deposit_number TEXT NOT NULL UNIQUE,
      patient_id INTEGER NOT NULL,
      admission_id INTEGER NULL,
      shift_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      remaining_amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      reference_number TEXT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      collected_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_role TEXT NOT NULL,
      target_user_id INTEGER NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      entity_type TEXT NULL,
      entity_id INTEGER NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
      user_id INTEGER NULL,
      user_name TEXT NOT NULL,
      role_at_time TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NULL,
      patient_id INTEGER NULL,
      before_json TEXT NULL,
      after_json TEXT NULL,
      reason TEXT NULL,
      ip_address TEXT NULL,
      user_agent TEXT NULL,
      branch_id INTEGER NOT NULL DEFAULT 1,
      prev_hash TEXT NOT NULL,
      row_hash TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_patients_status ON patients(status);
    CREATE INDEX IF NOT EXISTS idx_appt_doc_date ON appointments(doctor_id, appointment_date);
    CREATE INDEX IF NOT EXISTS idx_appt_patient ON appointments(patient_id);
    CREATE INDEX IF NOT EXISTS idx_visits_patient_status ON visits(patient_id, status);
    CREATE INDEX IF NOT EXISTS idx_invoices_patient_status ON invoices(patient_id, status);
    CREATE INDEX IF NOT EXISTS idx_payments_invoice_shift ON payments(invoice_id, shift_id);
    CREATE INDEX IF NOT EXISTS idx_lab_orders_visit_status ON lab_orders(visit_id, status);
    CREATE INDEX IF NOT EXISTS idx_imaging_orders_visit_status ON imaging_orders(visit_id, status);
    CREATE INDEX IF NOT EXISTS idx_prescriptions_visit_status ON prescriptions(visit_id, status);
    CREATE INDEX IF NOT EXISTS idx_admissions_patient_status ON admissions(patient_id, status);
    CREATE INDEX IF NOT EXISTS idx_batches_fefo ON stock_batches(item_id, location, status, expiry_date);
    CREATE INDEX IF NOT EXISTS idx_deposits_patient ON patient_deposits(patient_id, status);
    CREATE INDEX IF NOT EXISTS idx_notif_role_read ON notifications(target_role, is_read);
    CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);
    CREATE INDEX IF NOT EXISTS idx_audit_patient ON audit_logs(patient_id);
    CREATE INDEX IF NOT EXISTS idx_audit_occurred ON audit_logs(occurred_at);

    CREATE TABLE IF NOT EXISTS doctor_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doctor_id INTEGER NOT NULL,
      block_date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      block_type TEXT NOT NULL DEFAULT 'unavailable',
      reason TEXT NULL,
      source_leave_id INTEGER NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (doctor_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_doc_blocks_date ON doctor_blocks(doctor_id, block_date);

    CREATE TABLE IF NOT EXISTS nursing_procedures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      service_id INTEGER NOT NULL,
      service_code TEXT NOT NULL,
      service_name TEXT NOT NULL,
      invoice_id INTEGER NULL,
      ordered_by INTEGER NOT NULL,
      performed_by INTEGER NULL,
      notes TEXT NULL,
      status TEXT NOT NULL DEFAULT 'ordered',
      performed_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (visit_id) REFERENCES visits(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS imaging_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      imaging_order_id INTEGER NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      data_url TEXT NOT NULL,
      caption TEXT NULL,
      uploaded_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (imaging_order_id) REFERENCES imaging_orders(id)
    );

    CREATE TABLE IF NOT EXISTS chart_of_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      account_type TEXT NOT NULL,
      normal_balance TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_number TEXT NOT NULL UNIQUE,
      entry_date TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id INTEGER NULL,
      description TEXT NOT NULL,
      total_debit REAL NOT NULL,
      total_credit REAL NOT NULL,
      reversal_of_id INTEGER NULL,
      posted_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_je_date_source ON journal_entries(entry_date, source_type);
    CREATE INDEX IF NOT EXISTS idx_je_source_id ON journal_entries(source_type, source_id);

    CREATE TABLE IF NOT EXISTS journal_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id INTEGER NOT NULL,
      account_id INTEGER NOT NULL,
      debit REAL NOT NULL DEFAULT 0,
      credit REAL NOT NULL DEFAULT 0,
      memo TEXT NULL,
      FOREIGN KEY (entry_id) REFERENCES journal_entries(id),
      FOREIGN KEY (account_id) REFERENCES chart_of_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS supplier_bills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_number TEXT NOT NULL UNIQUE,
      grn_id INTEGER NULL,
      supplier_name TEXT NOT NULL,
      invoice_ref TEXT NULL,
      bill_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      total_amount REAL NOT NULL,
      paid_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      notes TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS expense_vouchers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      voucher_number TEXT NOT NULL UNIQUE,
      expense_date TEXT NOT NULL,
      category TEXT NOT NULL,
      account_id INTEGER NOT NULL,
      payee_name TEXT NOT NULL,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_by INTEGER NOT NULL,
      approved_by INTEGER NULL,
      paid_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (account_id) REFERENCES chart_of_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS insurance_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_number TEXT NOT NULL UNIQUE,
      payer_name TEXT NOT NULL,
      invoice_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      billed_amount REAL NOT NULL,
      settled_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'submitted',
      submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
      settled_at TEXT NULL,
      notes TEXT NULL,
      FOREIGN KEY (invoice_id) REFERENCES invoices(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS staff_contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      employee_code TEXT NOT NULL UNIQUE,
      department_name TEXT NOT NULL,
      contract_type TEXT NOT NULL DEFAULT 'full_time',
      base_salary REAL NOT NULL DEFAULT 0,
      housing_allowance REAL NOT NULL DEFAULT 0,
      licence_number TEXT NULL,
      licence_expiry TEXT NULL,
      contract_start TEXT NOT NULL,
      contract_end TEXT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS leave_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NULL,
      employee_id INTEGER NULL,
      leave_type TEXT NOT NULL DEFAULT 'annual',
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      days_count INTEGER NOT NULL DEFAULT 1,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by INTEGER NULL,
      decided_at TEXT NULL,
      decision_note TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS payroll_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_number TEXT NOT NULL UNIQUE,
      pay_month TEXT NOT NULL,
      total_gross REAL NOT NULL DEFAULT 0,
      total_deductions REAL NOT NULL DEFAULT 0,
      total_net REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'draft',
      journal_entry_id INTEGER NULL,
      payment_journal_entry_id INTEGER NULL,
      created_by INTEGER NOT NULL,
      verified_by INTEGER NULL,
      verified_at TEXT NULL,
      approved_by INTEGER NULL,
      approved_at TEXT NULL,
      posted_at TEXT NULL,
      paid_by INTEGER NULL,
      paid_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS payroll_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payroll_run_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      staff_name TEXT NOT NULL,
      role_code TEXT NOT NULL,
      base_salary REAL NOT NULL,
      allowances REAL NOT NULL,
      taxable_allowances REAL NOT NULL DEFAULT 0,
      pension_employee REAL NOT NULL DEFAULT 0,
      pension_employer REAL NOT NULL DEFAULT 0,
      paye_tax REAL NOT NULL DEFAULT 0,
      tax_deduction REAL NOT NULL,
      net_pay REAL NOT NULL,
      FOREIGN KEY (payroll_run_id) REFERENCES payroll_runs(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_by INTEGER NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_2fa_challenges (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      code TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS break_glass_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      reason TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );
    CREATE INDEX IF NOT EXISTS idx_bg_user_pat ON break_glass_logs(user_id, patient_id);

    CREATE TABLE IF NOT EXISTS patient_payer_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER NOT NULL,
      from_type TEXT NOT NULL,
      to_type TEXT NOT NULL,
      payer_name TEXT NULL,
      reason TEXT NOT NULL,
      valid_to TEXT NULL,
      changed_by INTEGER NOT NULL,
      approved_by INTEGER NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS payment_gate_bypasses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      set_by INTEGER NOT NULL,
      reason TEXT NOT NULL,
      follow_up_status TEXT NOT NULL DEFAULT 'pending_billing',
      resolved_by INTEGER NULL,
      resolution_note TEXT NULL,
      resolved_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS credit_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      credit_note_number TEXT NOT NULL UNIQUE,
      original_payment_id INTEGER NULL,
      receipt_id INTEGER NULL,
      invoice_id INTEGER NOT NULL,
      patient_id INTEGER NULL,
      amount REAL NOT NULL,
      payment_method TEXT NOT NULL,
      shift_id INTEGER NULL,
      journal_entry_id INTEGER NULL,
      reason TEXT NOT NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (invoice_id) REFERENCES invoices(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS accounting_periods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      period_code TEXT NOT NULL UNIQUE,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      closed_by INTEGER NULL,
      closed_at TEXT NULL
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL,
      batch_id INTEGER NULL,
      location TEXT NOT NULL,
      movement_type TEXT NOT NULL,
      quantity_change INTEGER NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0,
      reference_type TEXT NULL,
      reference_id INTEGER NULL,
      journal_entry_id INTEGER NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (item_id) REFERENCES store_items(id)
    );

    CREATE TABLE IF NOT EXISTS medication_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      medicine_id INTEGER NULL,
      medicine_name TEXT NOT NULL,
      dose TEXT NOT NULL,
      route TEXT NOT NULL DEFAULT 'Oral',
      frequency TEXT NOT NULL DEFAULT 'BID',
      prn INTEGER NOT NULL DEFAULT 0,
      start_at TEXT NOT NULL DEFAULT (datetime('now')),
      stop_at TEXT NULL,
      ordered_by INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (admission_id) REFERENCES admissions(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS ward_rounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      doctor_id INTEGER NOT NULL,
      subjective TEXT NULL,
      objective TEXT NULL,
      assessment TEXT NOT NULL,
      plan TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (admission_id) REFERENCES admissions(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS nursing_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      nurse_id INTEGER NOT NULL,
      note_type TEXT NOT NULL DEFAULT 'Shift Note',
      note TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (admission_id) REFERENCES admissions(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS tax_brackets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lower_bound REAL NOT NULL,
      upper_bound REAL NULL,
      rate REAL NOT NULL,
      deduction REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS hr_employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_number TEXT NOT NULL UNIQUE,
      user_id INTEGER NULL UNIQUE,
      full_name TEXT NOT NULL,
      gender TEXT NOT NULL DEFAULT 'unspecified',
      phone TEXT NULL,
      email TEXT NULL,
      address TEXT NULL,
      emergency_contact_name TEXT NULL,
      emergency_contact_phone TEXT NULL,
      department_name TEXT NOT NULL,
      job_position TEXT NOT NULL DEFAULT 'Staff',
      employment_type TEXT NOT NULL DEFAULT 'full_time',
      hire_date TEXT NOT NULL,
      contract_start TEXT NOT NULL,
      contract_end TEXT NULL,
      basic_salary REAL NOT NULL DEFAULT 0,
      housing_allowance REAL NOT NULL DEFAULT 0,
      licence_number TEXT NULL,
      licence_expiry TEXT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      terminated_at TEXT NULL,
      termination_reason TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS hr_employee_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      doc_type TEXT NOT NULL DEFAULT 'contract',
      title TEXT NOT NULL,
      file_ref TEXT NULL,
      expiry_date TEXT NULL,
      notes TEXT NULL,
      uploaded_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
    );

    CREATE TABLE IF NOT EXISTS hr_attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      user_id INTEGER NULL,
      attendance_date TEXT NOT NULL,
      check_in TEXT NULL,
      check_out TEXT NULL,
      hours_worked REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'present',
      late_minutes INTEGER NOT NULL DEFAULT 0,
      early_leave_minutes INTEGER NOT NULL DEFAULT 0,
      notes TEXT NULL,
      recorded_by INTEGER NOT NULL,
      updated_by INTEGER NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (employee_id, attendance_date),
      FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
    );

    CREATE TABLE IF NOT EXISTS hr_leave_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      annual_allowance_days INTEGER NOT NULL DEFAULT 0,
      paid INTEGER NOT NULL DEFAULT 1,
      description TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS hr_overtime (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      user_id INTEGER NULL,
      overtime_date TEXT NOT NULL,
      hours REAL NOT NULL,
      day_type TEXT NOT NULL DEFAULT 'regular',
      rate_multiplier REAL NOT NULL DEFAULT 1.5,
      hourly_rate_snapshot REAL NOT NULL DEFAULT 0,
      computed_amount REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by INTEGER NULL,
      decided_at TEXT NULL,
      decision_note TEXT NULL,
      payroll_run_id INTEGER NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
    );

    CREATE TABLE IF NOT EXISTS hr_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      user_id INTEGER NULL,
      adjustment_type TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      effective_month TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      recurring INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
    );

    CREATE TABLE IF NOT EXISTS hr_monthly_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pay_month TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'submitted',
      total_employees INTEGER NOT NULL DEFAULT 0,
      total_attendance_hours REAL NOT NULL DEFAULT 0,
      total_overtime_amount REAL NOT NULL DEFAULT 0,
      total_extra_earnings REAL NOT NULL DEFAULT 0,
      total_extra_deductions REAL NOT NULL DEFAULT 0,
      notes TEXT NULL,
      submitted_by INTEGER NOT NULL,
      submitted_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS payroll_components (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      component_type TEXT NOT NULL,
      calc_method TEXT NOT NULL DEFAULT 'fixed',
      default_value REAL NOT NULL DEFAULT 0,
      account_code TEXT NOT NULL DEFAULT '5100',
      is_recurring INTEGER NOT NULL DEFAULT 1,
      is_taxable INTEGER NOT NULL DEFAULT 1,
      is_pensionable INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS finance_cash_bank_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_name TEXT NOT NULL,
      account_type TEXT NOT NULL DEFAULT 'bank',
      account_number TEXT NULL,
      bank_name TEXT NULL,
      coa_code TEXT NOT NULL,
      opening_balance REAL NOT NULL DEFAULT 0,
      current_balance REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS finance_cash_bank_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_number TEXT NOT NULL UNIQUE,
      transfer_date TEXT NOT NULL,
      from_account_id INTEGER NOT NULL,
      to_account_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      reference_no TEXT NULL,
      notes TEXT NULL,
      journal_entry_id INTEGER NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (from_account_id) REFERENCES finance_cash_bank_accounts(id),
      FOREIGN KEY (to_account_id) REFERENCES finance_cash_bank_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS finance_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_number TEXT NOT NULL UNIQUE,
      payment_date TEXT NOT NULL,
      payment_category TEXT NOT NULL,
      payee_name TEXT NOT NULL,
      cash_bank_account_id INTEGER NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
      amount REAL NOT NULL,
      reference_no TEXT NULL,
      attachment_ref TEXT NULL,
      linked_type TEXT NULL,
      linked_id INTEGER NULL,
      notes TEXT NULL,
      journal_entry_id INTEGER NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (cash_bank_account_id) REFERENCES finance_cash_bank_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS finance_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT NOT NULL UNIQUE,
      receipt_date TEXT NOT NULL,
      income_category TEXT NOT NULL,
      payer_name TEXT NOT NULL,
      cash_bank_account_id INTEGER NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
      amount REAL NOT NULL,
      reference_no TEXT NULL,
      attachment_ref TEXT NULL,
      notes TEXT NULL,
      journal_entry_id INTEGER NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (cash_bank_account_id) REFERENCES finance_cash_bank_accounts(id)
    );

    CREATE TABLE IF NOT EXISTS specialties (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      department_id INTEGER NULL,
      description TEXT NULL,
      consultation_fee REAL NOT NULL DEFAULT 45.00,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (department_id) REFERENCES departments(id)
    );

    CREATE TABLE IF NOT EXISTS clinic_rooms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      department_id INTEGER NULL,
      specialty_id INTEGER NULL,
      room_type TEXT NOT NULL DEFAULT 'consultation',
      capacity INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (department_id) REFERENCES departments(id),
      FOREIGN KEY (specialty_id) REFERENCES specialties(id)
    );

    CREATE TABLE IF NOT EXISTS user_departments (
      user_id INTEGER NOT NULL,
      department_id INTEGER NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, department_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (department_id) REFERENCES departments(id)
    );

    CREATE TABLE IF NOT EXISTS user_clinic_units (
      user_id INTEGER NOT NULL,
      clinic_room_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, clinic_room_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (clinic_room_id) REFERENCES clinic_rooms(id)
    );

    CREATE TABLE IF NOT EXISTS doctor_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NOT NULL,
      patient_id INTEGER NOT NULL,
      doctor_id INTEGER NOT NULL,
      assigned_by INTEGER NULL,
      specialty TEXT NULL,
      clinic_room_id INTEGER NULL,
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT NULL,
      assigned_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      jti TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      ip_address TEXT NULL,
      user_agent TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      revoked_at TEXT NULL,
      revoked_by INTEGER NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS medicine_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL UNIQUE,
      description TEXT NULL,
      requires_prescription_default INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      contact_person TEXT NULL,
      phone TEXT NULL,
      email TEXT NULL,
      address TEXT NULL,
      payment_terms TEXT NULL DEFAULT 'Net 30',
      license_number TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS pharmacy_purchase_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_number TEXT NOT NULL UNIQUE,
      supplier_id INTEGER NULL,
      supplier_name TEXT NOT NULL,
      order_date TEXT NOT NULL,
      expected_date TEXT NULL,
      status TEXT NOT NULL DEFAULT 'ordered',
      total_amount REAL NOT NULL DEFAULT 0,
      invoice_ref TEXT NULL,
      notes TEXT NULL,
      created_by INTEGER NOT NULL,
      approved_by INTEGER NULL,
      received_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
    );

    CREATE TABLE IF NOT EXISTS pharmacy_purchase_order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id INTEGER NOT NULL,
      medicine_id INTEGER NOT NULL,
      store_item_id INTEGER NULL,
      ordered_qty INTEGER NOT NULL,
      received_qty INTEGER NOT NULL DEFAULT 0,
      unit_cost REAL NOT NULL DEFAULT 0,
      batch_number TEXT NULL,
      expiry_date TEXT NULL,
      line_total REAL NOT NULL DEFAULT 0,
      FOREIGN KEY (po_id) REFERENCES pharmacy_purchase_orders(id),
      FOREIGN KEY (medicine_id) REFERENCES medicines(id)
    );

    CREATE TABLE IF NOT EXISTS pharmacy_sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_number TEXT NOT NULL UNIQUE,
      sale_type TEXT NOT NULL DEFAULT 'prescription',
      prescription_id INTEGER NULL,
      visit_id INTEGER NULL,
      patient_id INTEGER NULL,
      customer_name TEXT NULL,
      customer_phone TEXT NULL,
      customer_gender TEXT NULL,
      customer_age INTEGER NULL,
      customer_type TEXT NULL DEFAULT 'walk_in',
      invoice_id INTEGER NULL UNIQUE,
      payment_status TEXT NOT NULL DEFAULT 'pending_payment',
      dispense_status TEXT NOT NULL DEFAULT 'pending',
      subtotal REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      payment_method TEXT NULL,
      receipt_number TEXT NULL,
      allergy_override_reason TEXT NULL,
      notes TEXT NULL,
      created_by INTEGER NOT NULL,
      cashier_id INTEGER NULL,
      dispensed_by INTEGER NULL,
      paid_at TEXT NULL,
      dispensed_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (prescription_id) REFERENCES prescriptions(id),
      FOREIGN KEY (patient_id) REFERENCES patients(id),
      FOREIGN KEY (invoice_id) REFERENCES invoices(id)
    );

    CREATE TABLE IF NOT EXISTS pharmacy_sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL,
      prescription_item_id INTEGER NULL,
      medicine_id INTEGER NOT NULL,
      medicine_name TEXT NOT NULL,
      generic_name TEXT NOT NULL,
      code TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL DEFAULT 0,
      purchase_cost REAL NOT NULL DEFAULT 0,
      discount_amount REAL NOT NULL DEFAULT 0,
      tax_amount REAL NOT NULL DEFAULT 0,
      line_total REAL NOT NULL DEFAULT 0,
      dispensed_qty INTEGER NOT NULL DEFAULT 0,
      returned_qty INTEGER NOT NULL DEFAULT 0,
      batch_number TEXT NULL,
      expiry_date TEXT NULL,
      notes TEXT NULL,
      FOREIGN KEY (sale_id) REFERENCES pharmacy_sales(id),
      FOREIGN KEY (medicine_id) REFERENCES medicines(id)
    );

    CREATE TABLE IF NOT EXISTS pharmacy_dispense_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispense_number TEXT NOT NULL UNIQUE,
      sale_id INTEGER NULL,
      prescription_id INTEGER NULL,
      patient_id INTEGER NULL,
      customer_name TEXT NULL,
      prescribing_doctor_id INTEGER NULL,
      prescribing_doctor_name TEXT NULL,
      prescribing_doctor_department TEXT NULL,
      prescribing_doctor_license TEXT NULL,
      dispensed_by INTEGER NOT NULL,
      dispensed_by_name TEXT NOT NULL,
      dispensed_at TEXT NOT NULL DEFAULT (datetime('now')),
      total_cogs REAL NOT NULL DEFAULT 0,
      notes TEXT NULL,
      FOREIGN KEY (sale_id) REFERENCES pharmacy_sales(id),
      FOREIGN KEY (prescription_id) REFERENCES prescriptions(id)
    );

    CREATE TABLE IF NOT EXISTS pharmacy_dispense_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispense_record_id INTEGER NOT NULL,
      sale_item_id INTEGER NULL,
      prescription_item_id INTEGER NULL,
      medicine_id INTEGER NOT NULL,
      medicine_name TEXT NOT NULL,
      generic_name TEXT NOT NULL,
      prescribed_qty INTEGER NOT NULL DEFAULT 0,
      previously_dispensed_qty INTEGER NOT NULL DEFAULT 0,
      dispensed_now_qty INTEGER NOT NULL,
      remaining_qty INTEGER NOT NULL DEFAULT 0,
      batch_number TEXT NULL,
      expiry_date TEXT NULL,
      unit_price REAL NOT NULL DEFAULT 0,
      unit_cost REAL NOT NULL DEFAULT 0,
      FOREIGN KEY (dispense_record_id) REFERENCES pharmacy_dispense_records(id),
      FOREIGN KEY (medicine_id) REFERENCES medicines(id)
    );

    CREATE TABLE IF NOT EXISTS pharmacy_returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_number TEXT NOT NULL UNIQUE,
      sale_id INTEGER NOT NULL,
      invoice_id INTEGER NULL,
      patient_id INTEGER NULL,
      customer_name TEXT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_approval',
      total_refund_amount REAL NOT NULL DEFAULT 0,
      restock_approved INTEGER NOT NULL DEFAULT 0,
      inspection_notes TEXT NULL,
      credit_note_id INTEGER NULL,
      requested_by INTEGER NOT NULL,
      approved_by INTEGER NULL,
      processed_by INTEGER NULL,
      requested_at TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at TEXT NULL,
      refunded_at TEXT NULL,
      FOREIGN KEY (sale_id) REFERENCES pharmacy_sales(id)
    );

    CREATE TABLE IF NOT EXISTS pharmacy_return_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_id INTEGER NOT NULL,
      sale_item_id INTEGER NOT NULL,
      medicine_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL DEFAULT 0,
      refund_amount REAL NOT NULL DEFAULT 0,
      condition_status TEXT NOT NULL DEFAULT 'good',
      restocked_qty INTEGER NOT NULL DEFAULT 0,
      batch_number TEXT NULL,
      expiry_date TEXT NULL,
      FOREIGN KEY (return_id) REFERENCES pharmacy_returns(id),
      FOREIGN KEY (sale_item_id) REFERENCES pharmacy_sale_items(id),
      FOREIGN KEY (medicine_id) REFERENCES medicines(id)
    );

    CREATE TABLE IF NOT EXISTS clinical_diagnoses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NULL,
      admission_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      icd_code TEXT NULL,
      description TEXT NOT NULL,
      diagnosis_type TEXT NOT NULL DEFAULT 'primary',
      clinical_status TEXT NOT NULL DEFAULT 'active',
      recorded_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS clinical_note_addenda (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      visit_id INTEGER NULL,
      admission_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      addendum_text TEXT NOT NULL,
      reason TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE TABLE IF NOT EXISTS clinical_referrals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visit_id INTEGER NULL,
      admission_id INTEGER NULL,
      patient_id INTEGER NOT NULL,
      ordered_by INTEGER NOT NULL,
      referral_type TEXT NOT NULL DEFAULT 'specialist',
      target_specialty TEXT NOT NULL,
      target_doctor_id INTEGER NULL,
      urgency TEXT NOT NULL DEFAULT 'routine',
      reason TEXT NOT NULL,
      clinical_summary TEXT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (patient_id) REFERENCES patients(id)
    );

    CREATE INDEX IF NOT EXISTS idx_invoices_patient ON invoices(patient_id, status);
    CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);
    CREATE INDEX IF NOT EXISTS idx_queue_dept_status ON queue_tickets(department, status);
    CREATE INDEX IF NOT EXISTS idx_hr_att_emp_date ON hr_attendance(employee_id, attendance_date);
    CREATE INDEX IF NOT EXISTS idx_hr_adj_emp_month ON hr_adjustments(employee_id, effective_month);
    CREATE INDEX IF NOT EXISTS idx_doc_assign_visit ON doctor_assignments(visit_id);
    CREATE INDEX IF NOT EXISTS idx_doc_assign_doctor ON doctor_assignments(doctor_id, status);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id, revoked_at);
    CREATE INDEX IF NOT EXISTS idx_phm_sales_type_status ON pharmacy_sales(sale_type, payment_status, created_at);
    CREATE INDEX IF NOT EXISTS idx_phm_sales_rx ON pharmacy_sales(prescription_id);
    CREATE INDEX IF NOT EXISTS idx_phm_sale_items_med ON pharmacy_sale_items(medicine_id);
    CREATE INDEX IF NOT EXISTS idx_phm_dispense_rx ON pharmacy_dispense_records(prescription_id, dispensed_at);
    CREATE INDEX IF NOT EXISTS idx_phm_returns_sale ON pharmacy_returns(sale_id, status);
    CREATE INDEX IF NOT EXISTS idx_clinical_diag_visit ON clinical_diagnoses(visit_id, admission_id);
    CREATE INDEX IF NOT EXISTS idx_clinical_addenda_entity ON clinical_note_addenda(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_clinical_referrals_pat ON clinical_referrals(patient_id, status);
  `);

  // Safe migrations for pre-existing clinic360.db files
  safeAddColumn(db, 'patients', 'dob_estimated INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'cashier_shifts', 'reconciled_by INTEGER NULL');
  safeAddColumn(db, 'receipts', 'reprint_count INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'lab_orders', 'collected_by INTEGER NULL');
  safeAddColumn(db, 'lab_orders', 'collected_at TEXT NULL');
  safeAddColumn(db, 'lab_orders', 'previous_result_value TEXT NULL');
  safeAddColumn(db, 'lab_orders', 'rejection_reason TEXT NULL');
  safeAddColumn(db, 'lab_orders', 'amend_reason TEXT NULL');
  safeAddColumn(db, 'lab_orders', 'critical_ack_by INTEGER NULL');
  safeAddColumn(db, 'lab_orders', 'critical_ack_at TEXT NULL');
  safeAddColumn(db, 'lab_orders', 'panel_results_json TEXT NULL');
  safeAddColumn(db, 'lab_tests', 'analyte_template_json TEXT NULL');
  safeAddColumn(db, 'imaging_orders', 'repeat_reason TEXT NULL');
  safeAddColumn(db, 'prescriptions', 'allergy_override_reason TEXT NULL');
  safeAddColumn(db, 'admissions', 'bed_days_billed INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'admissions', 'last_bed_billed_at TEXT NULL');
  safeAddColumn(db, 'medication_administrations', 'medication_order_id INTEGER NULL');
  safeAddColumn(db, 'users', 'two_fa_enabled INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'users', 'employee_id INTEGER NULL');
  safeAddColumn(db, 'users', 'username TEXT NULL');
  safeAddColumn(db, 'users', "status TEXT NOT NULL DEFAULT 'active'");
  safeAddColumn(db, 'users', 'exception_approved INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'departments', "category TEXT NOT NULL DEFAULT 'clinical'");
  safeAddColumn(db, 'departments', 'head_name TEXT NULL');
  safeAddColumn(db, 'departments', 'description TEXT NULL');
  safeAddColumn(db, 'departments', 'created_at TEXT NULL');
  safeAddColumn(db, 'hr_employees', 'access_review_required INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'hr_employees', 'access_reviewed_at TEXT NULL');
  safeAddColumn(db, 'hr_employees', 'access_reviewed_by INTEGER NULL');
  safeAddColumn(db, 'visits', "visit_type TEXT NOT NULL DEFAULT 'walk_in'");
  safeAddColumn(db, 'visits', 'specialty TEXT NULL');
  safeAddColumn(db, 'visits', 'consultation_invoice_id INTEGER NULL');
  safeAddColumn(db, 'visits', "workflow_stage TEXT NOT NULL DEFAULT 'paid_awaiting_vitals'");
  safeAddColumn(db, 'vitals', 'admission_id INTEGER NULL');
  safeAddColumn(db, 'vitals', 'corrected_of_id INTEGER NULL');
  safeAddColumn(db, 'vitals', 'correction_reason TEXT NULL');
  safeAddColumn(db, 'prescription_items', 'selected_qty INTEGER NULL');
  safeAddColumn(db, 'prescription_items', 'external_qty INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'prescription_items', 'unit_price REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'doctor_blocks', 'source_leave_id INTEGER NULL');
  safeAddColumn(db, 'journal_entries', 'reversal_of_id INTEGER NULL');
  safeAddColumn(db, 'payroll_runs', 'payment_journal_entry_id INTEGER NULL');
  safeAddColumn(db, 'payroll_runs', 'verified_by INTEGER NULL');
  safeAddColumn(db, 'payroll_runs', 'verified_at TEXT NULL');
  safeAddColumn(db, 'payroll_runs', 'approved_by INTEGER NULL');
  safeAddColumn(db, 'payroll_runs', 'approved_at TEXT NULL');
  safeAddColumn(db, 'payroll_runs', 'paid_by INTEGER NULL');
  safeAddColumn(db, 'payroll_runs', 'paid_at TEXT NULL');
  safeAddColumn(db, 'payroll_items', 'taxable_allowances REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', 'pension_employee REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', 'pension_employer REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', 'paye_tax REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', 'employee_id INTEGER NULL');
  safeAddColumn(db, 'payroll_items', 'overtime_pay REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', 'bonus_earnings REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', 'other_deductions REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', 'paid_amount REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'payroll_items', "payment_status TEXT NOT NULL DEFAULT 'unpaid'");
  safeAddColumn(db, 'payroll_items', 'payment_method TEXT NULL');
  safeAddColumn(db, 'payroll_items', 'payment_ref TEXT NULL');
  safeAddColumn(db, 'payroll_items', 'paid_at TEXT NULL');
  safeAddColumn(db, 'chart_of_accounts', 'parent_id INTEGER NULL');
  safeAddColumn(db, 'chart_of_accounts', 'description TEXT NULL');
  safeAddColumn(db, 'expense_vouchers', 'reference_number TEXT NULL');
  safeAddColumn(db, 'expense_vouchers', 'attachment_ref TEXT NULL');
  safeAddColumn(db, 'expense_vouchers', 'paid_amount REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'expense_vouchers', 'cash_bank_account_id INTEGER NULL');
  safeAddColumn(db, 'goods_receipts', 'delivery_date TEXT NULL');
  safeAddColumn(db, 'goods_receipts', 'received_date TEXT NULL');
  safeAddColumn(db, 'goods_receipts', 'department_name TEXT NULL');
  safeAddColumn(db, 'goods_receipts', 'attachment_ref TEXT NULL');
  safeAddColumn(db, 'goods_receipts', "approval_status TEXT NOT NULL DEFAULT 'approved'");
  safeAddColumn(db, 'goods_receipts', 'destination_location TEXT');
  safeAddColumn(db, 'stock_adjustments', 'count_id INTEGER NULL');
  safeAddColumn(db, 'invoices', 'admission_id INTEGER NULL');
  safeAddColumn(db, 'admissions', 'estimated_total REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'admissions', 'deposit_required REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'admissions', 'estimate_note TEXT NULL');
  safeAddColumn(db, 'admissions', 'estimate_set_by INTEGER NULL');
  safeAddColumn(db, 'admissions', 'deposit_rule_id INTEGER NULL');
  safeAddColumn(db, 'admissions', 'deposit_waiver_reason TEXT NULL');
  safeAddColumn(db, 'admissions', "bill_status TEXT NOT NULL DEFAULT 'open'");
  safeAddColumn(db, 'admissions', 'bill_submitted_by INTEGER NULL');
  safeAddColumn(db, 'admissions', 'bill_submitted_at TEXT NULL');
  safeAddColumn(db, 'admissions', 'bill_finalized_by INTEGER NULL');
  safeAddColumn(db, 'admissions', 'bill_finalized_at TEXT NULL');
  safeAddColumn(db, 'admissions', 'bill_total REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'admissions', 'bill_balance_due REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'admissions', 'bill_refund_due REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'admissions', 'bill_refunded_amount REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'admissions', 'bill_refunded_by INTEGER NULL');
  safeAddColumn(db, 'admissions', 'bill_refunded_at TEXT NULL');
  safeAddColumn(db, 'break_glass_logs', 'reviewed_by INTEGER NULL');
  safeAddColumn(db, 'break_glass_logs', 'reviewed_at TEXT NULL');
  safeAddColumn(db, 'break_glass_logs', 'review_outcome TEXT NULL');
  safeAddColumn(db, 'break_glass_logs', 'review_note TEXT NULL');
  safeAddColumn(db, 'goods_receipts', 'approved_by INTEGER NULL');
  safeAddColumn(db, 'goods_receipts', 'approved_at TEXT NULL');
  safeAddColumn(db, 'goods_receipts', 'rejected_reason TEXT NULL');
  safeAddColumn(db, 'leave_requests', 'employee_id INTEGER NULL');
  safeAddColumn(db, 'leave_requests', 'decision_note TEXT NULL');
  safeAddColumn(db, 'notifications', 'target_user_id INTEGER NULL');
  safeAddColumn(db, 'invoices', 'customer_name TEXT NULL');
  safeAddColumn(db, 'invoices', 'customer_phone TEXT NULL');
  safeAddColumn(db, 'invoices', 'source_type TEXT NULL');
  safeAddColumn(db, 'invoices', 'tax_amount REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'medicines', 'medicine_name TEXT NULL');
  safeAddColumn(db, 'medicines', 'brand_name TEXT NULL');
  safeAddColumn(db, 'medicines', 'category_id INTEGER NULL');
  safeAddColumn(db, 'medicines', "category TEXT NOT NULL DEFAULT 'General'");
  safeAddColumn(db, 'medicines', 'barcode TEXT NULL');
  safeAddColumn(db, 'medicines', 'manufacturer TEXT NULL');
  safeAddColumn(db, 'medicines', "unit_of_measure TEXT NOT NULL DEFAULT 'Tablet'");
  safeAddColumn(db, 'medicines', 'purchase_price REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'medicines', 'max_stock_level INTEGER NOT NULL DEFAULT 500');
  safeAddColumn(db, 'medicines', 'supplier_id INTEGER NULL');
  safeAddColumn(db, 'medicines', "storage_location TEXT NOT NULL DEFAULT 'Dispensary Shelf A'");
  safeAddColumn(db, 'medicines', "classification TEXT NOT NULL DEFAULT 'prescription_only'");
  safeAddColumn(db, 'medicines', 'prescription_required INTEGER NOT NULL DEFAULT 1');
  safeAddColumn(db, 'medicines', 'active INTEGER NOT NULL DEFAULT 1');
  safeAddColumn(db, 'medicines', "status TEXT NOT NULL DEFAULT 'active'");
  safeAddColumn(db, 'medicines', 'updated_at TEXT NULL');
  safeAddColumn(db, 'prescriptions', 'prescription_number TEXT NULL');
  safeAddColumn(db, 'prescriptions', 'expiry_date TEXT NULL');
  safeAddColumn(db, 'prescription_items', 'route TEXT NULL');
  safeAddColumn(db, 'prescription_items', 'pending_billed_qty INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'prescription_items', "item_status TEXT NOT NULL DEFAULT 'pending'");
  safeAddColumn(db, 'prescription_items', 'start_at TEXT NULL');
  safeAddColumn(db, 'prescription_items', 'prn_condition TEXT NULL');
  safeAddColumn(db, 'prescription_items', 'stop_review_at TEXT NULL');
  safeAddColumn(db, 'prescription_items', 'discontinued_at TEXT NULL');
  safeAddColumn(db, 'prescription_items', 'discontinue_reason TEXT NULL');

  // Doctor Consultation, Inpatient Care & Structured E-Prescribing schema extensions
  safeAddColumn(db, 'patients', 'chronic_conditions TEXT NULL');
  safeAddColumn(db, 'visits', "note_status TEXT NOT NULL DEFAULT 'draft'");
  safeAddColumn(db, 'visits', 'signed_by INTEGER NULL');
  safeAddColumn(db, 'visits', 'signed_at TEXT NULL');
  safeAddColumn(db, 'visits', 'clinical_goals TEXT NULL');
  safeAddColumn(db, 'visits', 'clinic_room_id INTEGER NULL');
  safeAddColumn(db, 'lab_orders', 'admission_id INTEGER NULL');
  safeAddColumn(db, 'lab_orders', "urgency TEXT NOT NULL DEFAULT 'routine'");
  safeAddColumn(db, 'imaging_orders', 'admission_id INTEGER NULL');
  safeAddColumn(db, 'imaging_orders', "urgency TEXT NOT NULL DEFAULT 'routine'");
  safeAddColumn(db, 'prescriptions', "prescription_type TEXT NOT NULL DEFAULT 'OUTPATIENT'");
  safeAddColumn(db, 'prescriptions', 'admission_id INTEGER NULL');
  safeAddColumn(db, 'prescriptions', 'bed_id INTEGER NULL');
  safeAddColumn(db, 'prescriptions', 'cancelled_at TEXT NULL');
  safeAddColumn(db, 'prescriptions', 'cancelled_by INTEGER NULL');
  safeAddColumn(db, 'prescriptions', 'cancel_reason TEXT NULL');
  safeAddColumn(db, 'prescriptions', 'discontinued_at TEXT NULL');
  safeAddColumn(db, 'prescriptions', 'discontinued_by INTEGER NULL');
  safeAddColumn(db, 'prescriptions', 'discontinue_reason TEXT NULL');
  safeAddColumn(db, 'prescriptions', 'updated_at TEXT NULL');
  safeAddColumn(db, 'admissions', 'attending_doctor_id INTEGER NULL');
  safeAddColumn(db, 'admissions', "acuity_level TEXT NOT NULL DEFAULT 'stable'");
  safeAddColumn(db, 'admissions', 'discharge_condition TEXT NULL');
  safeAddColumn(db, 'admissions', 'discharge_instructions TEXT NULL');
  safeAddColumn(db, 'admissions', 'discharge_medications_note TEXT NULL');
  safeAddColumn(db, 'admissions', 'follow_up_date TEXT NULL');
  safeAddColumn(db, 'admissions', 'discharge_signed_by INTEGER NULL');
  safeAddColumn(db, 'admissions', 'discharge_signed_at TEXT NULL');
  safeAddColumn(db, 'beds', 'room_number TEXT NULL');
  safeAddColumn(db, 'ward_rounds', "round_type TEXT NOT NULL DEFAULT 'daily_round'");
  safeAddColumn(db, 'ward_rounds', 'condition_status TEXT NULL');
  safeAddColumn(db, 'ward_rounds', 'clinical_goals TEXT NULL');
  safeAddColumn(db, 'ward_rounds', 'discharge_readiness TEXT NULL');
  safeAddColumn(db, 'ward_rounds', 'transfer_recommendation TEXT NULL');
  safeAddColumn(db, 'ward_rounds', "note_status TEXT NOT NULL DEFAULT 'signed'");
  safeAddColumn(db, 'ward_rounds', 'signed_by INTEGER NULL');
  safeAddColumn(db, 'ward_rounds', 'signed_at TEXT NULL');
  safeAddColumn(db, 'ward_rounds', 'bed_id INTEGER NULL');
  safeAddColumn(db, 'medication_orders', 'prn_condition TEXT NULL');
  safeAddColumn(db, 'medication_orders', 'stop_review_at TEXT NULL');
  safeAddColumn(db, 'medication_orders', 'prescription_id INTEGER NULL');
  safeAddColumn(db, 'medication_orders', 'discontinue_reason TEXT NULL');
  safeAddColumn(db, 'medication_orders', 'discontinued_by INTEGER NULL');
  safeAddColumn(db, 'medication_orders', 'discontinued_at TEXT NULL');
  safeAddColumn(db, 'stock_batches', 'brand_sku_id INTEGER NULL');
  safeAddColumn(db, 'stock_batches', 'initial_qty INTEGER NOT NULL DEFAULT 0');
  safeAddColumn(db, 'stock_batches', 'unit_selling_price REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'stock_batches', 'received_uom TEXT NULL');
  safeAddColumn(db, 'stock_batches', 'uom_qty REAL NULL');
  safeAddColumn(db, 'grn_items', 'brand_sku_id INTEGER NULL');
  safeAddColumn(db, 'grn_items', 'unit_selling_price REAL NOT NULL DEFAULT 0');
  safeAddColumn(db, 'grn_items', 'received_uom TEXT NULL');
  safeAddColumn(db, 'grn_items', 'uom_qty REAL NULL');
  safeAddColumn(db, 'stock_requisition_items', 'brand_sku_id INTEGER NULL');
  safeAddColumn(db, 'prescription_items', 'master_id INTEGER NULL');
  safeAddColumn(db, 'prescription_items', 'preferred_brand_sku_id INTEGER NULL');
  safeAddColumn(db, 'pharmacy_sale_items', 'brand_sku_id INTEGER NULL');
  safeAddColumn(db, 'pharmacy_sale_items', 'stock_batch_id INTEGER NULL');
  safeAddColumn(db, 'pharmacy_sale_items', 'brand_name TEXT NULL');
  safeAddColumn(db, 'pharmacy_dispense_items', 'brand_sku_id INTEGER NULL');
  safeAddColumn(db, 'pharmacy_dispense_items', 'stock_batch_id INTEGER NULL');
  safeAddColumn(db, 'pharmacy_dispense_items', 'brand_name TEXT NULL');
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_visits_patient ON visits(patient_id, workflow_stage)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_rx_admission ON prescriptions(admission_id, prescription_type)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_users_employee_id ON users(employee_id)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_emp_one_account ON users(employee_id) WHERE employee_id IS NOT NULL AND exception_approved = 0');
    db.exec('CREATE INDEX IF NOT EXISTS idx_medicines_barcode ON medicines(barcode)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_inv_brands_master ON inventory_brand_skus(master_id, store_item_id, medicine_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_inv_uom_brand ON inventory_uom_conversions(brand_sku_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_batches_brand ON stock_batches(brand_sku_id, location, status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_dept_cons_loc ON department_consumptions(location_code, consumed_at)');
    db.exec("UPDATE admissions SET attending_doctor_id = admitting_doctor_id WHERE attending_doctor_id IS NULL");
    db.exec("UPDATE beds SET room_number = 'RM-' || printf('%02d', ((id - 1) / 2) + 1) WHERE room_number IS NULL");
  } catch {
    // ignore index warning
  }

  // Allow payroll_items.user_id and leave_requests.user_id to be NULL for non-login staff on existing DBs
  const piCols = db.prepare('PRAGMA table_info(payroll_items)').all() as Array<{ name: string; notnull: number }>;
  const piUserCol = piCols.find((c) => c.name === 'user_id');
  if (piUserCol && piUserCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE payroll_items_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payroll_run_id INTEGER NOT NULL,
        user_id INTEGER NULL,
        employee_id INTEGER NULL,
        staff_name TEXT NOT NULL,
        role_code TEXT NOT NULL,
        base_salary REAL NOT NULL,
        allowances REAL NOT NULL,
        taxable_allowances REAL NOT NULL DEFAULT 0,
        overtime_pay REAL NOT NULL DEFAULT 0,
        bonus_earnings REAL NOT NULL DEFAULT 0,
        pension_employee REAL NOT NULL DEFAULT 0,
        pension_employer REAL NOT NULL DEFAULT 0,
        paye_tax REAL NOT NULL DEFAULT 0,
        other_deductions REAL NOT NULL DEFAULT 0,
        tax_deduction REAL NOT NULL,
        net_pay REAL NOT NULL,
        paid_amount REAL NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL DEFAULT 'unpaid',
        payment_method TEXT NULL,
        payment_ref TEXT NULL,
        paid_at TEXT NULL,
        FOREIGN KEY (payroll_run_id) REFERENCES payroll_runs(id)
      );
      INSERT INTO payroll_items_migr (
        id, payroll_run_id, user_id, employee_id, staff_name, role_code, base_salary, allowances,
        taxable_allowances, overtime_pay, bonus_earnings, pension_employee, pension_employer,
        paye_tax, other_deductions, tax_deduction, net_pay, paid_amount, payment_status, payment_method, payment_ref, paid_at
      )
      SELECT
        id, payroll_run_id, user_id, employee_id, staff_name, role_code, base_salary, allowances,
        taxable_allowances, overtime_pay, bonus_earnings, pension_employee, pension_employer,
        paye_tax, other_deductions, tax_deduction, net_pay, paid_amount, payment_status, payment_method, payment_ref, paid_at
      FROM payroll_items;
      DROP TABLE payroll_items;
      ALTER TABLE payroll_items_migr RENAME TO payroll_items;
    `);
    db.pragma('foreign_keys = ON');
  }

  const lrCols = db.prepare('PRAGMA table_info(leave_requests)').all() as Array<{ name: string; notnull: number }>;
  const lrUserCol = lrCols.find((c) => c.name === 'user_id');
  if (lrUserCol && lrUserCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE leave_requests_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NULL,
        employee_id INTEGER NULL,
        leave_type TEXT NOT NULL DEFAULT 'annual',
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        days_count INTEGER NOT NULL DEFAULT 1,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decided_by INTEGER NULL,
        decided_at TEXT NULL,
        decision_note TEXT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO leave_requests_migr (
        id, user_id, employee_id, leave_type, start_date, end_date, days_count, reason, status, decided_by, decided_at, decision_note, created_at
      )
      SELECT
        id, user_id, employee_id, leave_type, start_date, end_date, days_count, reason, status, decided_by, decided_at, decision_note, created_at
      FROM leave_requests;
      DROP TABLE leave_requests;
      ALTER TABLE leave_requests_migr RENAME TO leave_requests;
    `);
    db.pragma('foreign_keys = ON');
  }

  // Allow invoices/payments/receipts/credit_notes patient_id to be NULL for Walk-In Pharmacy customers on existing DBs
  const invCols = db.prepare('PRAGMA table_info(invoices)').all() as Array<{ name: string; notnull: number }>;
  const invPatCol = invCols.find((c) => c.name === 'patient_id');
  if (invPatCol && invPatCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE invoices_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        branch_id INTEGER NOT NULL DEFAULT 1,
        invoice_number TEXT NOT NULL UNIQUE,
        patient_id INTEGER NULL,
        visit_id INTEGER NULL,
        customer_name TEXT NULL,
        customer_phone TEXT NULL,
        source_type TEXT NULL,
        payer_type TEXT NOT NULL DEFAULT 'self-pay',
        payer_name TEXT NULL,
        subtotal REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        paid_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'unpaid',
        notes TEXT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_by INTEGER NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (patient_id) REFERENCES patients(id)
      );
      INSERT INTO invoices_migr (id, branch_id, invoice_number, patient_id, visit_id, customer_name, customer_phone, source_type, payer_type, payer_name, subtotal, discount_amount, tax_amount, total_amount, paid_amount, status, notes, created_at, created_by, updated_at)
      SELECT id, branch_id, invoice_number, patient_id, visit_id, customer_name, customer_phone, source_type, payer_type, payer_name, subtotal, discount_amount, COALESCE(tax_amount, 0), total_amount, paid_amount, status, notes, created_at, created_by, updated_at FROM invoices;
      DROP TABLE invoices;
      ALTER TABLE invoices_migr RENAME TO invoices;
    `);
    db.pragma('foreign_keys = ON');
  }

  const payCols = db.prepare('PRAGMA table_info(payments)').all() as Array<{ name: string; notnull: number }>;
  const payPatCol = payCols.find((c) => c.name === 'patient_id');
  const payShiftCol = payCols.find((c) => c.name === 'shift_id');
  if ((payPatCol && payPatCol.notnull === 1) || (payShiftCol && payShiftCol.notnull === 1)) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE payments_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        branch_id INTEGER NOT NULL DEFAULT 1,
        invoice_id INTEGER NOT NULL,
        patient_id INTEGER NULL,
        shift_id INTEGER NULL,
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'cash',
        reference_number TEXT NULL,
        status TEXT NOT NULL DEFAULT 'completed',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_by INTEGER NOT NULL,
        FOREIGN KEY (invoice_id) REFERENCES invoices(id),
        FOREIGN KEY (shift_id) REFERENCES cashier_shifts(id)
      );
      INSERT INTO payments_migr (id, branch_id, invoice_id, patient_id, shift_id, amount, payment_method, reference_number, status, created_at, created_by)
      SELECT id, branch_id, invoice_id, patient_id, shift_id, amount, payment_method, reference_number, status, created_at, created_by FROM payments;
      DROP TABLE payments;
      ALTER TABLE payments_migr RENAME TO payments;
    `);
    db.pragma('foreign_keys = ON');
  }

  const rcpCols = db.prepare('PRAGMA table_info(receipts)').all() as Array<{ name: string; notnull: number }>;
  const rcpPatCol = rcpCols.find((c) => c.name === 'patient_id');
  if (rcpPatCol && rcpPatCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE receipts_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        receipt_number TEXT NOT NULL UNIQUE,
        payment_id INTEGER NOT NULL,
        invoice_id INTEGER NOT NULL,
        patient_id INTEGER NULL,
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL,
        reprint_count INTEGER NOT NULL DEFAULT 0,
        issued_at TEXT NOT NULL DEFAULT (datetime('now')),
        issued_by INTEGER NOT NULL,
        FOREIGN KEY (payment_id) REFERENCES payments(id),
        FOREIGN KEY (invoice_id) REFERENCES invoices(id)
      );
      INSERT INTO receipts_migr (id, receipt_number, payment_id, invoice_id, patient_id, amount, payment_method, reprint_count, issued_at, issued_by)
      SELECT id, receipt_number, payment_id, invoice_id, patient_id, amount, payment_method, reprint_count, issued_at, issued_by FROM receipts;
      DROP TABLE receipts;
      ALTER TABLE receipts_migr RENAME TO receipts;
    `);
    db.pragma('foreign_keys = ON');
  }

  const cnCols = db.prepare('PRAGMA table_info(credit_notes)').all() as Array<{ name: string; notnull: number }>;
  const cnPatCol = cnCols.find((c) => c.name === 'patient_id');
  if (cnPatCol && cnPatCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE credit_notes_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        credit_note_number TEXT NOT NULL UNIQUE,
        original_payment_id INTEGER NULL,
        receipt_id INTEGER NULL,
        invoice_id INTEGER NOT NULL,
        patient_id INTEGER NULL,
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL,
        shift_id INTEGER NULL,
        journal_entry_id INTEGER NULL,
        reason TEXT NOT NULL,
        created_by INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (invoice_id) REFERENCES invoices(id),
        FOREIGN KEY (patient_id) REFERENCES patients(id)
      );
      INSERT INTO credit_notes_migr (id, credit_note_number, original_payment_id, receipt_id, invoice_id, patient_id, amount, payment_method, shift_id, journal_entry_id, reason, created_by, created_at)
      SELECT id, credit_note_number, original_payment_id, receipt_id, invoice_id, patient_id, amount, payment_method, shift_id, journal_entry_id, reason, created_by, created_at FROM credit_notes;
      DROP TABLE credit_notes;
      ALTER TABLE credit_notes_migr RENAME TO credit_notes;
    `);
    db.pragma('foreign_keys = ON');
  }

  // Allow prescriptions, lab_orders, and imaging_orders visit_id to be NULL for direct Inpatient orders on existing DBs
  const rxCols = db.prepare('PRAGMA table_info(prescriptions)').all() as Array<{ name: string; notnull: number }>;
  const rxVisitCol = rxCols.find((c) => c.name === 'visit_id');
  if (rxVisitCol && rxVisitCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE prescriptions_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prescription_number TEXT NULL,
        prescription_type TEXT NOT NULL DEFAULT 'OUTPATIENT',
        visit_id INTEGER NULL,
        admission_id INTEGER NULL,
        bed_id INTEGER NULL,
        patient_id INTEGER NOT NULL,
        doctor_id INTEGER NOT NULL,
        invoice_id INTEGER NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        allergy_override_reason TEXT NULL,
        notes TEXT NULL,
        expiry_date TEXT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NULL,
        dispensed_at TEXT NULL,
        dispensed_by INTEGER NULL,
        cancelled_at TEXT NULL,
        cancelled_by INTEGER NULL,
        cancel_reason TEXT NULL,
        discontinued_at TEXT NULL,
        discontinued_by INTEGER NULL,
        discontinue_reason TEXT NULL,
        FOREIGN KEY (visit_id) REFERENCES visits(id),
        FOREIGN KEY (patient_id) REFERENCES patients(id)
      );
      INSERT INTO prescriptions_migr (
        id, prescription_number, prescription_type, visit_id, admission_id, bed_id, patient_id, doctor_id,
        invoice_id, status, allergy_override_reason, notes, expiry_date, created_at, updated_at,
        dispensed_at, dispensed_by, cancelled_at, cancelled_by, cancel_reason, discontinued_at, discontinued_by, discontinue_reason
      )
      SELECT
        id, prescription_number, COALESCE(prescription_type, 'OUTPATIENT'), visit_id, admission_id, bed_id, patient_id, doctor_id,
        invoice_id, COALESCE(status, 'pending'), allergy_override_reason, notes, expiry_date, COALESCE(created_at, datetime('now')), updated_at,
        dispensed_at, dispensed_by, cancelled_at, cancelled_by, cancel_reason, discontinued_at, discontinued_by, discontinue_reason
      FROM prescriptions;
      DROP TABLE prescriptions;
      ALTER TABLE prescriptions_migr RENAME TO prescriptions;
    `);
    db.pragma('foreign_keys = ON');
  }

  const labCols = db.prepare('PRAGMA table_info(lab_orders)').all() as Array<{ name: string; notnull: number }>;
  const labVisitCol = labCols.find((c) => c.name === 'visit_id');
  if (labVisitCol && labVisitCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE lab_orders_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        visit_id INTEGER NULL,
        admission_id INTEGER NULL,
        patient_id INTEGER NOT NULL,
        test_id INTEGER NOT NULL,
        invoice_id INTEGER NULL,
        ordered_by INTEGER NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'routine',
        sample_barcode TEXT NULL,
        collected_by INTEGER NULL,
        collected_at TEXT NULL,
        result_value TEXT NULL,
        previous_result_value TEXT NULL,
        abnormal_flag TEXT NULL,
        result_notes TEXT NULL,
        panel_results_json TEXT NULL,
        rejection_reason TEXT NULL,
        amend_reason TEXT NULL,
        status TEXT NOT NULL DEFAULT 'ordered',
        entered_by INTEGER NULL,
        verified_by INTEGER NULL,
        critical_ack_by INTEGER NULL,
        critical_ack_at TEXT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        verified_at TEXT NULL,
        FOREIGN KEY (visit_id) REFERENCES visits(id),
        FOREIGN KEY (patient_id) REFERENCES patients(id),
        FOREIGN KEY (test_id) REFERENCES lab_tests(id)
      );
      INSERT INTO lab_orders_migr (
        id, visit_id, admission_id, patient_id, test_id, invoice_id, ordered_by, urgency,
        sample_barcode, collected_by, collected_at, result_value, previous_result_value, abnormal_flag,
        result_notes, panel_results_json, rejection_reason, amend_reason, status, entered_by, verified_by,
        critical_ack_by, critical_ack_at, created_at, verified_at
      )
      SELECT
        id, visit_id, admission_id, patient_id, test_id, invoice_id, ordered_by, COALESCE(urgency, 'routine'),
        sample_barcode, collected_by, collected_at, result_value, previous_result_value, abnormal_flag,
        result_notes, panel_results_json, rejection_reason, amend_reason, COALESCE(status, 'ordered'), entered_by, verified_by,
        critical_ack_by, critical_ack_at, COALESCE(created_at, datetime('now')), verified_at
      FROM lab_orders;
      DROP TABLE lab_orders;
      ALTER TABLE lab_orders_migr RENAME TO lab_orders;
    `);
    db.pragma('foreign_keys = ON');
  }

  const imgCols = db.prepare('PRAGMA table_info(imaging_orders)').all() as Array<{ name: string; notnull: number }>;
  const imgVisitCol = imgCols.find((c) => c.name === 'visit_id');
  if (imgVisitCol && imgVisitCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE imaging_orders_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        visit_id INTEGER NULL,
        admission_id INTEGER NULL,
        patient_id INTEGER NOT NULL,
        catalog_id INTEGER NOT NULL,
        invoice_id INTEGER NULL,
        ordered_by INTEGER NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'routine',
        clinical_question TEXT NULL,
        pregnancy_checked INTEGER NOT NULL DEFAULT 0,
        exam_notes TEXT NULL,
        findings TEXT NULL,
        impression TEXT NULL,
        addendum TEXT NULL,
        repeat_reason TEXT NULL,
        status TEXT NOT NULL DEFAULT 'ordered',
        performed_by INTEGER NULL,
        reported_by INTEGER NULL,
        finalised_at TEXT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (visit_id) REFERENCES visits(id),
        FOREIGN KEY (patient_id) REFERENCES patients(id),
        FOREIGN KEY (catalog_id) REFERENCES imaging_catalog(id)
      );
      INSERT INTO imaging_orders_migr (
        id, visit_id, admission_id, patient_id, catalog_id, invoice_id, ordered_by, urgency,
        clinical_question, pregnancy_checked, exam_notes, findings, impression, addendum,
        repeat_reason, status, performed_by, reported_by, finalised_at, created_at
      )
      SELECT
        id, visit_id, admission_id, patient_id, catalog_id, invoice_id, ordered_by, COALESCE(urgency, 'routine'),
        clinical_question, COALESCE(pregnancy_checked, 0), exam_notes, findings, impression, addendum,
        repeat_reason, COALESCE(status, 'ordered'), performed_by, reported_by, finalised_at, COALESCE(created_at, datetime('now'))
      FROM imaging_orders;
      DROP TABLE imaging_orders;
      ALTER TABLE imaging_orders_migr RENAME TO imaging_orders;
    `);
    db.pragma('foreign_keys = ON');
  }

  // Allow stock_batches.expiry_date and grn_items.expiry_date to be NULL for non-medical consumables
  const sbCols = db.prepare('PRAGMA table_info(stock_batches)').all() as Array<{ name: string; notnull: number }>;
  const sbExpCol = sbCols.find((c) => c.name === 'expiry_date');
  if (sbExpCol && sbExpCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE stock_batches_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL,
        brand_sku_id INTEGER NULL,
        location TEXT NOT NULL DEFAULT 'main_store',
        batch_number TEXT NOT NULL,
        expiry_date TEXT NULL,
        initial_qty INTEGER NOT NULL DEFAULT 0,
        qty_on_hand INTEGER NOT NULL DEFAULT 0,
        unit_cost REAL NOT NULL DEFAULT 0,
        unit_selling_price REAL NOT NULL DEFAULT 0,
        received_uom TEXT NULL,
        uom_qty REAL NULL,
        status TEXT NOT NULL DEFAULT 'active',
        block_reason TEXT NULL,
        received_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (item_id) REFERENCES store_items(id),
        FOREIGN KEY (brand_sku_id) REFERENCES inventory_brand_skus(id)
      );
      INSERT INTO stock_batches_migr (
        id, item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, received_uom, uom_qty, status, block_reason, received_at
      )
      SELECT
        id, item_id, brand_sku_id, location, batch_number, expiry_date, COALESCE(initial_qty, qty_on_hand), qty_on_hand, unit_cost, COALESCE(unit_selling_price, 0), received_uom, uom_qty, status, block_reason, received_at
      FROM stock_batches;
      DROP TABLE stock_batches;
      ALTER TABLE stock_batches_migr RENAME TO stock_batches;
      CREATE INDEX IF NOT EXISTS idx_batches_fefo ON stock_batches(item_id, location, status, expiry_date);
      CREATE INDEX IF NOT EXISTS idx_batches_brand ON stock_batches(brand_sku_id, location, status);
    `);
    db.pragma('foreign_keys = ON');
  }

  const grnItemCols = db.prepare('PRAGMA table_info(grn_items)').all() as Array<{ name: string; notnull: number }>;
  const grnExpCol = grnItemCols.find((c) => c.name === 'expiry_date');
  if (grnExpCol && grnExpCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE grn_items_migr (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grn_id INTEGER NOT NULL,
        item_id INTEGER NOT NULL,
        brand_sku_id INTEGER NULL,
        batch_number TEXT NOT NULL,
        expiry_date TEXT NULL,
        quantity INTEGER NOT NULL,
        unit_cost REAL NOT NULL,
        unit_selling_price REAL NOT NULL DEFAULT 0,
        received_uom TEXT NULL,
        uom_qty REAL NULL,
        FOREIGN KEY (grn_id) REFERENCES goods_receipts(id),
        FOREIGN KEY (item_id) REFERENCES store_items(id)
      );
      INSERT INTO grn_items_migr (
        id, grn_id, item_id, brand_sku_id, batch_number, expiry_date, quantity, unit_cost, unit_selling_price, received_uom, uom_qty
      )
      SELECT
        id, grn_id, item_id, brand_sku_id, batch_number, expiry_date, quantity, unit_cost, COALESCE(unit_selling_price, 0), received_uom, uom_qty
      FROM grn_items;
      DROP TABLE grn_items;
      ALTER TABLE grn_items_migr RENAME TO grn_items;
    `);
    db.pragma('foreign_keys = ON');
  }
}

async function ensureExtraPermissionsAndSeeds() {
  const allowDemoSeed = process.env.NODE_ENV !== 'production' || process.env.SEED_DEMO === 'true';

  const defaultSettings: Array<[string, string]> = [
    ['clinic_name', 'Clinic360 Central Medical Center'],
    ['currency_code', 'ETB'],
    ['currency_symbol', 'Br'],
    ['timezone', 'Africa/Addis_Ababa'],
    ['expense_auto_post_limit', '100'],
  ];
  for (const [k, v] of defaultSettings) {
    const exists = await queryOne('SELECT setting_key FROM system_settings WHERE setting_key = ?', [k]);
    if (!exists) {
      await execute('INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?)', [k, v]);
    }
  }

  // Birr became the default currency on 2026-12-04. Move installs still on the old
  // USD seed once; a clinic that later picks another currency keeps it.
  const etbDefaultApplied = await queryOne("SELECT setting_value FROM system_settings WHERE setting_key = 'currency_etb_default_applied'");
  if (!etbDefaultApplied) {
    const code = await queryOne<{ setting_value: string }>("SELECT setting_value FROM system_settings WHERE setting_key = 'currency_code'");
    const sym = await queryOne<{ setting_value: string }>("SELECT setting_value FROM system_settings WHERE setting_key = 'currency_symbol'");
    if (code?.setting_value === 'USD' && sym?.setting_value === '$') {
      await execute("UPDATE system_settings SET setting_value = 'ETB' WHERE setting_key = 'currency_code'");
      await execute("UPDATE system_settings SET setting_value = 'Br' WHERE setting_key = 'currency_symbol'");
    }
    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('currency_etb_default_applied', '1')");
  }

  const extraPerms: Array<[string, string, string]> = [
    ['order.imaging.create', 'OPD', 'Order diagnostic imaging exams'],
    ['imaging.order.read', 'Imaging', 'View imaging worklist and reports'],
    ['imaging.exam.perform', 'Imaging', 'Perform imaging scan and record exam details'],
    ['imaging.report.finalise', 'Imaging', 'Write and finalise radiology report'],
    ['ipd.admission.read', 'Inpatient', 'View wards, bed board, and admissions'],
    ['ipd.admission.create', 'Inpatient', 'Admit patient to inpatient ward'],
    ['ipd.bed.assign', 'Inpatient', 'Assign, transfer, and clear ward beds'],
    ['ipd.mar.give', 'Inpatient', 'Administer scheduled inpatient medications (MAR)'],
    ['ipd.discharge.create', 'Inpatient', 'Write discharge summary and order discharge'],
    ['ipd.discharge.clear', 'Inpatient', 'Clear paid inpatient bill for discharge'],
    ['ipd.discharge.override', 'Inpatient', 'Override unpaid inpatient discharge balance with manager approval'],
    ['ipd.bed.bill', 'Inpatient', 'Post daily ward bed charges to inpatient statement'],
    ['billing.shift.reconcile', 'Finance', 'Reconcile closed cashier shifts'],
    ['billing.deposit.create', 'Cashier', 'Collect and apply patient advance deposits'],
    ['billing.deposit.refund', 'Cashier', 'Refund unused inpatient deposit balance at discharge'],
    ['ipd.charge.post', 'Inpatient', 'Record ward supplies and medicines used for an inpatient and submit the discharge bill list'],
    ['ipd.bill.finalize', 'Finance', 'Reconcile the inpatient discharge bill against deposits and finalize it'],
    ['store.count.submit', 'Store', 'Submit a physical stock count for a department or ward store'],
    ['store.item.read', 'Store', 'View main store, sub-store batches, and expiry alerts'],
    ['store.grn.create', 'Store', 'Receive supplier stock via Goods Received Note (GRN)'],
    ['store.requisition.create', 'Store', 'Submit internal stock requisitions to Main Store'],
    ['store.requisition.issue', 'Store', 'Issue stock from Main Store to departments using FEFO'],
    ['store.expiry.manage', 'Store', 'Quarantine or block expired/damaged stock batches'],
    ['audit.trace', 'Audit', 'Run end-to-end patient and user audit traces'],
    ['accounting.ledger.manage', 'Finance', 'Post journal entries, manage supplier AP, AR claims, and expense vouchers'],
    ['accounting.expense.create', 'Finance', 'Record operational expense vouchers and post to general ledger'],
    ['accounting.expense.approve', 'Finance', 'Approve and post pending operational expense vouchers'],
    ['accounting.journal.reverse', 'Finance', 'Post reversing journal entries with mandatory audit reason'],
    ['accounting.period.manage', 'Finance', 'Manage and lock monthly/quarterly accounting periods'],
    ['nursing.procedure.perform', 'Triage', 'Order and perform billable OPD nursing procedures'],
    ['hr.manage', 'HR', 'Manage staff contracts, licence expiry alerts, leave approvals, and payroll drafts'],
    ['hr.payroll.verify', 'HR', 'Verify draft payroll run calculations before manager approval'],
    ['hr.payroll.approve', 'HR', 'Approve verified payroll runs for GL posting'],
    ['hr.payroll.post', 'HR', 'Post approved payroll run accruals to General Ledger'],
    ['hr.payroll.pay', 'HR', 'Mark posted payroll run as paid and post bank disbursement journal'],
    ['hr.payslip.own', 'HR', 'View own personal monthly payslips'],
    ['hr.leave.request', 'HR', 'Submit personal staff leave request'],
    ['appointment.block.manage', 'Appointments', 'Manage clinician availability and leave blocks'],
    ['payment.gate.bypass', 'Cashier', 'Emergency bypass of self-pay payment gates with audit reason'],
    ['billing.receipt.print', 'Cashier', 'View and reprint official payment receipts'],
    ['patient.identity.update', 'Registration', 'Update patient legal name, sex, and date of birth with audit reason'],
    ['patient.payer.change', 'Cashier', 'Change patient billing category (self-pay, insurance, credit, exempt)'],
    ['triage.emergency.set', 'Triage', 'Assign emergency triage priority that unlocks emergency payment bypass'],
    ['lab.critical.ack', 'Laboratory', 'Acknowledge critical laboratory results on patient chart'],
    ['lab.sample.recollect', 'Laboratory', 'Reset rejected laboratory sample for recollection'],
    ['catalog.manage', 'Administration', 'Create and update services, tariffs, lab tests, imaging exams, medicines, and wards'],
    ['hr.attendance.manage', 'HR', 'Register and correct daily employee attendance and working hours'],
    ['hr.overtime.manage', 'HR', 'Register and approve employee overtime records'],
    ['hr.payroll.submit', 'HR', 'Finalize and submit monthly employee payroll inputs to Finance'],
    ['finance.coa.manage', 'Finance', 'Create, edit, and organize hierarchical Chart of Accounts'],
    ['finance.payroll.generate', 'Finance', 'Configure payroll components and generate monthly payroll from HR inputs'],
    ['finance.payment.manage', 'Finance', 'Register outgoing payment vouchers and salary disbursements'],
    ['finance.receipt.manage', 'Finance', 'Register general non-patient receipts and other income'],
    ['finance.bank.manage', 'Finance', 'Manage cash and bank accounts, transfers, and reconciliation'],
    ['finance.grv.manage', 'Finance', 'Register and approve supplier Goods Received Vouchers (GRVs)'],
    ['visit.assign_doctor', 'OPD', 'Assign OPD doctor to patient visit'],
    ['billing.report.own', 'Cashier', 'View own cashier daily payment collection report'],
    ['admin.config.manage', 'Administration', 'Configure clinic departments, specialties, rooms, clinical rules, and system policies'],
    ['admin.backup.manage', 'Administration', 'Inspect database backup status, integrity verification, and maintenance tasks'],
    ['pharmacy.sale.walkin', 'Pharmacy', 'Create walk-in customer OTC pharmacy sales and send bills to Cashier'],
    ['pharmacy.medicine.manage', 'Pharmacy', 'Create, update, import, and manage medicine catalog and categories'],
    ['pharmacy.po.manage', 'Pharmacy', 'Manage suppliers, pharmacy purchase orders, and stock receiving'],
    ['pharmacy.return.request', 'Pharmacy', 'Submit pharmacy customer return and refund requests with item inspection'],
    ['pharmacy.return.approve', 'Pharmacy', 'Approve or reject pharmacy return/refund requests and issue credit notes'],
    ['pharmacy.report.view', 'Pharmacy', 'View pharmacy analytics, sales trends, stock movement, and profitability reports'],
    ['pharmacy.settings.manage', 'Pharmacy', 'Configure pharmacy tax/discount rules, printing defaults, and Rx-only restrictions'],
  ];

  const newlyAddedPermCodes: string[] = [];
  for (const [code, module, description] of extraPerms) {
    const existing = await queryOne<{ id: number }>('SELECT id FROM permissions WHERE code = ?', [code]);
    if (!existing) {
      await execute('INSERT INTO permissions (code, module, description) VALUES (?, ?, ?)', [code, module, description]);
      newlyAddedPermCodes.push(code);
    }
  }

  // Grant ADM only permissions created in this run (never re-grant ones an admin or a
  // least-privilege migration removed), and never the clinical/cashier duties ADM must not hold.
  const admRoleAlways = await queryOne<{ id: number }>("SELECT id FROM roles WHERE code = 'ADM'");
  if (admRoleAlways && newlyAddedPermCodes.length > 0) {
    const grantable = newlyAddedPermCodes.filter((c) => !ADM_EXCLUDED_PERMISSIONS.includes(c));
    const allPermsAlways =
      grantable.length > 0
        ? await query<{ id: number }>(`SELECT id FROM permissions WHERE code IN (${grantable.map(() => '?').join(',')})`, grantable)
        : [];
    for (const perm of allPermsAlways) {
      const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [
        admRoleAlways.id,
        perm.id,
      ]);
      if (!exists) {
        await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [
          admRoleAlways.id,
          perm.id,
          'all',
        ]);
      }
    }
  }

  const rbacApplied = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'rbac_defaults_v2_applied'"
  );
  if (!rbacApplied) {
    const extraRoleBindings: Record<string, string[]> = {
      DOC: [
        'order.imaging.create', 'imaging.order.read', 'ipd.admission.read', 'ipd.admission.create',
        'ipd.discharge.create', 'nursing.procedure.perform', 'appointment.block.manage',
        'hr.leave.request', 'hr.payslip.own', 'payment.gate.bypass', 'triage.emergency.set', 'lab.critical.ack',
      ],
      WRD: [
        'ipd.admission.read', 'ipd.bed.assign', 'ipd.mar.give', 'ipd.bed.bill',
        'imaging.order.read', 'store.item.read', 'store.requisition.create', 'hr.leave.request', 'hr.payslip.own',
      ],
      IMG: ['imaging.order.read', 'imaging.exam.perform', 'imaging.report.finalise', 'hr.leave.request', 'hr.payslip.own'],
      REC: [
        'ipd.admission.read', 'appointment.block.manage', 'billing.invoice.create',
        'patient.identity.update', 'hr.leave.request', 'hr.payslip.own',
      ],
      CSH: [
        'patient.create', 'patient.update', 'visit.create', 'visit.read', 'queue.manage',
        'appointment.read', 'appointment.update', 'ipd.admission.read', 'ipd.discharge.clear',
        'ipd.bed.bill', 'billing.deposit.create', 'billing.receipt.print', 'hr.leave.request', 'hr.payslip.own',
      ],
      NUR: ['imaging.order.read', 'nursing.procedure.perform', 'triage.emergency.set', 'hr.leave.request', 'hr.payslip.own'],
      PHA: ['store.item.read', 'store.requisition.create', 'hr.leave.request', 'hr.payslip.own'],
      LAB: ['store.item.read', 'store.requisition.create', 'lab.sample.recollect', 'hr.leave.request', 'hr.payslip.own'],
      STO: ['store.item.read', 'store.grn.create', 'store.requisition.create', 'store.requisition.issue', 'store.expiry.manage', 'hr.leave.request', 'hr.payslip.own'],
      ACC: [
        'billing.shift.reconcile', 'ipd.admission.read', 'ipd.bed.bill', 'ipd.discharge.override',
        'store.item.read', 'accounting.ledger.manage', 'accounting.expense.create', 'accounting.expense.approve',
        'accounting.journal.reverse', 'accounting.period.manage', 'hr.payroll.verify', 'hr.payroll.post',
        'hr.payroll.pay', 'patient.payer.change', 'billing.receipt.print', 'hr.leave.request', 'hr.payslip.own',
      ],
      MGR: [
        'imaging.order.read', 'ipd.admission.read', 'ipd.discharge.override', 'store.item.read', 'audit.trace',
        'accounting.expense.approve', 'accounting.period.manage', 'hr.payroll.approve', 'hr.payroll.pay',
        'appointment.block.manage', 'payment.gate.bypass', 'triage.emergency.set', 'billing.receipt.print',
        'patient.identity.update', 'patient.payer.change', 'catalog.manage', 'hr.leave.request', 'hr.payslip.own',
      ],
      HRO: ['hr.manage', 'appointment.block.manage', 'hr.leave.request', 'hr.payslip.own'],
      ADM: ['patient.identity.update', 'catalog.manage', 'hr.leave.request', 'hr.payslip.own'],
      AUD: ['imaging.order.read', 'ipd.admission.read', 'store.item.read', 'audit.trace', 'hr.leave.request', 'hr.payslip.own'],
    };

    for (const [roleCode, permCodes] of Object.entries(extraRoleBindings)) {
      const role = await queryOne<{ id: number }>('SELECT id FROM roles WHERE code = ?', [roleCode]);
      if (!role) continue;
      for (const pCode of permCodes) {
        const perm = await queryOne<{ id: number }>('SELECT id FROM permissions WHERE code = ?', [pCode]);
        if (!perm) continue;
        const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [
          role.id,
          perm.id,
        ]);
        if (!exists) {
          await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [
            role.id,
            perm.id,
            'all',
          ]);
        }
      }
    }

    // Enforce least-privilege cleanup on existing DBs
    const revocations: Array<[string, string]> = [
      ['HRO', 'admin.user.manage'],
      ['REC', 'billing.invoice.read'],
      ['ADM', 'accounting.expense.create'],
      ['MGR', 'accounting.ledger.manage'],
      ['MGR', 'hr.manage'],
    ];
    for (const [rCode, pCode] of revocations) {
      await execute(
        `DELETE FROM role_permissions
         WHERE role_id = (SELECT id FROM roles WHERE code = ?)
           AND permission_id = (SELECT id FROM permissions WHERE code = ?)`,
        [rCode, pCode]
      );
    }

    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('rbac_defaults_v2_applied', '1')");
  }

  const rbacV3Applied = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'rbac_defaults_v3_applied'"
  );
  if (!rbacV3Applied) {
    const v3Bindings: Record<string, string[]> = {
      HRO: ['hr.attendance.manage', 'hr.overtime.manage', 'hr.payroll.submit'],
      ACC: [
        'finance.coa.manage',
        'finance.payroll.generate',
        'finance.payment.manage',
        'finance.receipt.manage',
        'finance.bank.manage',
        'finance.grv.manage',
      ],
      STO: ['finance.grv.manage'],
    };
    for (const [roleCode, permCodes] of Object.entries(v3Bindings)) {
      const role = await queryOne<{ id: number }>('SELECT id FROM roles WHERE code = ?', [roleCode]);
      if (!role) continue;
      for (const pCode of permCodes) {
        const perm = await queryOne<{ id: number }>('SELECT id FROM permissions WHERE code = ?', [pCode]);
        if (!perm) continue;
        const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [
          role.id,
          perm.id,
        ]);
        if (!exists) {
          await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [
            role.id,
            perm.id,
            'all',
          ]);
        }
      }
    }
    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('rbac_defaults_v3_applied', '1')");
  }

  const rbacV4Applied = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'rbac_defaults_v4_applied'"
  );
  if (!rbacV4Applied) {
    // 1. Grant ADM full system permissions across all modules
    const admRole = await queryOne<{ id: number }>("SELECT id FROM roles WHERE code = 'ADM'");
    if (admRole) {
      const allPerms = await query<{ id: number }>('SELECT id FROM permissions');
      for (const perm of allPerms) {
        const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [
          admRole.id,
          perm.id,
        ]);
        if (!exists) {
          await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [
            admRole.id,
            perm.id,
            'all',
          ]);
        }
      }
    }

    // 2. Role-specific strict RBAC additions
    const v4Bindings: Record<string, string[]> = {
      CSH: [
        'patient.create', 'patient.read', 'patient.update', 'visit.create', 'visit.read', 'visit.assign_doctor',
        'vitals.create', 'vitals.read', 'queue.manage', 'appointment.read', 'appointment.create', 'appointment.update',
        'billing.invoice.create', 'billing.invoice.read', 'billing.payment.create', 'billing.shift.manage',
        'billing.approval.request', 'billing.deposit.create', 'billing.receipt.print', 'billing.report.own',
        'ipd.discharge.clear', 'hr.leave.request', 'hr.payslip.own',
      ],
      REC: [
        'patient.create', 'patient.read', 'patient.update', 'patient.identity.update', 'visit.create', 'visit.read',
        'visit.assign_doctor', 'vitals.create', 'vitals.read', 'queue.manage', 'appointment.create',
        'appointment.read', 'appointment.update', 'appointment.block.manage', 'billing.invoice.create',
        'billing.invoice.read', 'billing.payment.create', 'billing.shift.manage', 'billing.receipt.print',
        'billing.report.own', 'hr.leave.request', 'hr.payslip.own',
      ],
      DOC: [
        'patient.read', 'patient.clinical.read', 'patient.update', 'appointment.read', 'appointment.update',
        'appointment.block.manage', 'vitals.create', 'vitals.read', 'visit.read', 'visit.update', 'visit.close',
        'order.lab.create', 'order.imaging.create', 'prescription.create', 'lab.order.read', 'imaging.order.read',
        'lab.critical.ack', 'pharmacy.prescription.read', 'ipd.admission.read', 'ipd.admission.create',
        'ipd.discharge.create', 'nursing.procedure.perform', 'payment.gate.bypass', 'triage.emergency.set',
        'hr.leave.request', 'hr.payslip.own',
      ],
      NUR: [
        'patient.read', 'patient.clinical.read', 'queue.manage', 'appointment.read', 'appointment.update',
        'vitals.create', 'vitals.read', 'visit.read', 'visit.create', 'visit.assign_doctor',
        'nursing.procedure.perform', 'triage.emergency.set', 'lab.order.read', 'imaging.order.read',
        'ipd.admission.read', 'ipd.bed.assign', 'ipd.mar.give', 'hr.leave.request', 'hr.payslip.own',
      ],
      MGR: [
        'visit.assign_doctor',
      ],
    };
    for (const [roleCode, permCodes] of Object.entries(v4Bindings)) {
      const role = await queryOne<{ id: number }>('SELECT id FROM roles WHERE code = ?', [roleCode]);
      if (!role) continue;
      for (const pCode of permCodes) {
        const perm = await queryOne<{ id: number }>('SELECT id FROM permissions WHERE code = ?', [pCode]);
        if (!perm) continue;
        const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [
          role.id,
          perm.id,
        ]);
        if (!exists) {
          await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [
            role.id,
            perm.id,
            roleCode === 'CSH' ? 'own' : 'all',
          ]);
        }
      }
    }

    // 3. Enforce strict least-privilege revocations (no role cross-bleed)
    const v4Revocations: Array<[string, string]> = [
      // Cashier / Reception: strictly no clinical chart editing, prescribing, or inpatient ward board
      ['CSH', 'patient.clinical.read'],
      ['CSH', 'visit.update'],
      ['CSH', 'visit.close'],
      ['CSH', 'prescription.create'],
      ['CSH', 'order.lab.create'],
      ['CSH', 'order.imaging.create'],
      ['CSH', 'ipd.admission.read'],
      ['CSH', 'ipd.bed.bill'],
      ['REC', 'patient.clinical.read'],
      ['REC', 'visit.update'],
      ['REC', 'visit.close'],
      ['REC', 'prescription.create'],
      ['REC', 'order.lab.create'],
      ['REC', 'order.imaging.create'],
      ['REC', 'ipd.admission.read'],
      // Doctor: no cashier/billing/admin/queue/appointment-booking-for-others clutter
      ['DOC', 'billing.invoice.create'],
      ['DOC', 'billing.invoice.read'],
      ['DOC', 'billing.payment.create'],
      ['DOC', 'billing.shift.manage'],
      ['DOC', 'admin.user.manage'],
      ['DOC', 'admin.role.manage'],
      ['DOC', 'finance.report.view'],
      ['DOC', 'accounting.ledger.manage'],
      ['DOC', 'pharmacy.dispense'],
      ['DOC', 'visit.create'],
      ['DOC', 'queue.manage'],
      ['DOC', 'appointment.create'],
      // Nurse: no physician prescribing/diagnosis closing/lab ordering
      ['NUR', 'visit.update'],
      ['NUR', 'visit.close'],
      ['NUR', 'prescription.create'],
      ['NUR', 'order.lab.create'],
      ['NUR', 'order.imaging.create'],
      // Diagnostics & Pharmacy: strictly own department workflow (no OPD triage/consult tab)
      ['LAB', 'visit.read'],
      ['LAB', 'vitals.read'],
      ['LAB', 'patient.clinical.read'],
      ['IMG', 'visit.read'],
      ['IMG', 'vitals.read'],
      ['IMG', 'patient.clinical.read'],
      ['PHA', 'visit.read'],
      ['PHA', 'vitals.read'],
      ['PHA', 'patient.clinical.read'],
      // Accountant: focused financial access without inpatient ward clutter
      ['ACC', 'ipd.admission.read'],
      ['ACC', 'ipd.bed.bill'],
    ];
    for (const [rCode, pCode] of v4Revocations) {
      await execute(
        `DELETE FROM role_permissions
         WHERE role_id = (SELECT id FROM roles WHERE code = ?)
           AND permission_id = (SELECT id FROM permissions WHERE code = ?)`,
        [rCode, pCode]
      );
    }

    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('rbac_defaults_v4_applied', '1')");
  }

  const rbacV5Applied = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'rbac_defaults_v5_applied'"
  );
  if (!rbacV5Applied) {
    const v5Bindings: Record<string, string[]> = {
      PHA: [
        'pharmacy.sale.walkin',
        'pharmacy.medicine.manage',
        'pharmacy.po.manage',
        'pharmacy.return.request',
        'pharmacy.report.view',
        'billing.receipt.print',
      ],
      STO: ['pharmacy.medicine.manage', 'pharmacy.po.manage', 'pharmacy.report.view'],
      ACC: ['pharmacy.return.approve', 'pharmacy.report.view'],
      MGR: ['pharmacy.return.approve', 'pharmacy.report.view', 'pharmacy.settings.manage'],
    };
    for (const [roleCode, permCodes] of Object.entries(v5Bindings)) {
      const role = await queryOne<{ id: number }>('SELECT id FROM roles WHERE code = ?', [roleCode]);
      if (!role) continue;
      for (const pCode of permCodes) {
        const perm = await queryOne<{ id: number }>('SELECT id FROM permissions WHERE code = ?', [pCode]);
        if (!perm) continue;
        const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [
          role.id,
          perm.id,
        ]);
        if (!exists) {
          await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [
            role.id,
            perm.id,
            'all',
          ]);
        }
      }
    }
    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('rbac_defaults_v5_applied', '1')");
  }

  const rbacV6Applied = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'rbac_defaults_v6_applied'"
  );
  if (!rbacV6Applied) {
    const v6Bindings: Record<string, string[]> = {
      CSH: ['patient.payer.change'],
    };
    for (const [roleCode, permCodes] of Object.entries(v6Bindings)) {
      const role = await queryOne<{ id: number }>('SELECT id FROM roles WHERE code = ?', [roleCode]);
      if (!role) continue;
      for (const pCode of permCodes) {
        const perm = await queryOne<{ id: number }>('SELECT id FROM permissions WHERE code = ?', [pCode]);
        if (!perm) continue;
        const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [
          role.id,
          perm.id,
        ]);
        if (!exists) {
          await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [
            role.id,
            perm.id,
            'all',
          ]);
        }
      }
    }

    const v6Revocations: Array<[string, string]> = [
      // System Administrator (ADM): governance/config/catalog/audit/oversight only; no clinical charting, results, dispensing, or cashier payment posting
      ['ADM', 'visit.update'],
      ['ADM', 'visit.close'],
      ['ADM', 'consultation.write'],
      ['ADM', 'prescription.create'],
      ['ADM', 'vitals.create'],
      ['ADM', 'order.lab.create'],
      ['ADM', 'order.imaging.create'],
      ['ADM', 'nursing.procedure.perform'],
      ['ADM', 'ipd.admission.create'],
      ['ADM', 'ipd.mar.give'],
      ['ADM', 'ipd.discharge.create'],
      ['ADM', 'lab.sample.collect'],
      ['ADM', 'lab.result.enter'],
      ['ADM', 'lab.result.verify'],
      ['ADM', 'imaging.exam.perform'],
      ['ADM', 'imaging.report.finalise'],
      ['ADM', 'pharmacy.dispense'],
      ['ADM', 'pharmacy.sale.walkin'],
      ['ADM', 'billing.payment.create'],
      ['ADM', 'billing.shift.manage'],
      ['ADM', 'billing.deposit.create'],
      // Receptionist (REC): front-desk registration/appointments/visits only; no vitals or cashier payment collection
      ['REC', 'vitals.create'],
      ['REC', 'vitals.read'],
      ['REC', 'billing.payment.create'],
      ['REC', 'billing.shift.manage'],
      ['REC', 'billing.receipt.print'],
      ['REC', 'billing.report.own'],
      // Cashier (CSH): billing/shifts/payments/payer requests only; no patient registration, visit creation, vitals, or OPD queue management
      ['CSH', 'patient.create'],
      ['CSH', 'visit.create'],
      ['CSH', 'vitals.create'],
      ['CSH', 'vitals.read'],
      ['CSH', 'queue.manage'],
      // OPD Nurse (NUR): outpatient triage/vitals/procedures only; inpatient bed & MAR belong to Ward Nurse (WRD)
      ['NUR', 'ipd.bed.assign'],
      ['NUR', 'ipd.mar.give'],
      // Storekeeper (STO): procurement/GRV/store only; retail medicine pricing & catalog belong to PHA/ADM
      ['STO', 'pharmacy.medicine.manage'],
    ];
    for (const [rCode, pCode] of v6Revocations) {
      await execute(
        `DELETE FROM role_permissions
         WHERE role_id = (SELECT id FROM roles WHERE code = ?)
           AND permission_id = (SELECT id FROM permissions WHERE code = ?)`,
        [rCode, pCode]
      );
    }

    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('rbac_defaults_v6_applied', '1')");
  }

  const rbacV7Applied = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'rbac_defaults_v7_applied'"
  );
  if (!rbacV7Applied) {
    // Earlier builds re-granted every permission to ADM on each boot, undoing v6.
    const v7Revocations: Array<[string, string]> = [
      ...ADM_EXCLUDED_PERMISSIONS.map((p) => ['ADM', p] as [string, string]),
    ];
    for (const [rCode, pCode] of v7Revocations) {
      await execute(
        `DELETE FROM role_permissions
         WHERE role_id = (SELECT id FROM roles WHERE code = ?)
           AND permission_id = (SELECT id FROM permissions WHERE code = ?)`,
        [rCode, pCode]
      );
    }
    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('rbac_defaults_v7_applied', '1')");
  }

  const rbacV8Applied = await queryOne<{ setting_value: string }>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'rbac_defaults_v8_applied'"
  );
  if (!rbacV8Applied) {
    const v8Grants: Array<[string, string]> = [
      ['WRD', 'ipd.charge.post'],
      ['WRD', 'store.count.submit'],
      ['STO', 'store.count.submit'],
      ['PHA', 'store.count.submit'],
      ['LAB', 'store.count.submit'],
      ['ACC', 'ipd.bill.finalize'],
      ['CSH', 'billing.deposit.refund'],
    ];
    for (const [rCode, pCode] of v8Grants) {
      const role = await queryOne<{ id: number }>('SELECT id FROM roles WHERE code = ?', [rCode]);
      const perm = await queryOne<{ id: number }>('SELECT id FROM permissions WHERE code = ?', [pCode]);
      if (!role || !perm) continue;
      const exists = await queryOne('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission_id = ?', [role.id, perm.id]);
      if (!exists) {
        await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [role.id, perm.id, 'all']);
      }
    }
    await execute("INSERT INTO system_settings (setting_key, setting_value) VALUES ('rbac_defaults_v8_applied', '1')");
  }

  const extraSeqs: Array<[string, string, number]> = [
    ['SC', 'SC-26-', 0],
    ['ADM', 'ADM-26-', 10],
    ['GRN', 'GRN-26-', 10],
    ['REQ', 'REQ-26-', 10],
    ['DEP', 'DEP-26-', 10],
    ['JE', 'JE-26-', 10],
    ['AP', 'AP-26-', 10],
    ['EXP', 'EXP-26-', 10],
    ['CLM', 'CLM-26-', 10],
    ['PAY', 'PAY-26-', 10],
    ['CN', 'CN-26-', 10],
    ['FPV', 'FPV-26-', 10],
    ['FRV', 'FRV-26-', 10],
    ['TRF', 'TRF-26-', 10],
    ['EMP', 'EMP-', 200],
    ['PHM', 'PHM-26-', 100],
    ['DSP', 'DSP-26-', 100],
    ['PO', 'PO-26-', 100],
    ['RET', 'RET-26-', 100],
    ['RX', 'RX-26-', 100],
    ['CON', 'CON-26-', 100],
  ];
  for (const [seqKey, prefix, curVal] of extraSeqs) {
    const seqRow = await queryOne('SELECT seq_key FROM sequences WHERE seq_key = ?', [seqKey]);
    if (!seqRow) {
      await execute('INSERT INTO sequences (seq_key, prefix, current_value) VALUES (?, ?, ?)', [seqKey, prefix, curVal]);
    }
  }

  // Seed progressive PAYE brackets if empty
  const tbCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM tax_brackets');
  if (Number(tbCount?.cnt || 0) === 0) {
    const brackets: Array<[number, number | null, number, number]> = [
      [0, 600, 0, 0],
      [600, 1650, 0.10, 60],
      [1650, 3200, 0.15, 142.5],
      [3200, 5250, 0.20, 302.5],
      [5250, 7800, 0.25, 565],
      [7800, 10900, 0.30, 955],
      [10900, null, 0.35, 1500],
    ];
    for (const [low, high, rate, ded] of brackets) {
      await execute('INSERT INTO tax_brackets (lower_bound, upper_bound, rate, deduction, active) VALUES (?, ?, ?, ?, 1)', [
        low,
        high,
        rate,
        ded,
      ]);
    }
  }

  // Ensure open accounting period for current month
  const curMonth = new Date().toISOString().slice(0, 7);
  const existingPeriod = await queryOne('SELECT id FROM accounting_periods WHERE period_code = ?', [curMonth]);
  if (!existingPeriod) {
    const [yr, mo] = curMonth.split('-').map(Number);
    const lastDay = new Date(Date.UTC(yr, mo, 0)).toISOString().slice(0, 10);
    await execute("INSERT INTO accounting_periods (period_code, start_date, end_date, status) VALUES (?, ?, ?, 'open')", [
      curMonth,
      `${curMonth}-01`,
      lastDay,
    ]);
  }

  if (allowDemoSeed) {
    const demoPasswordHash = await bcrypt.hash('Clinic360!', 10);
    const newUsers = [
      { name: 'Grace Okonkwo, RN', email: 'wrd@clinic360.local', role: 'WRD', specialty: 'Medical & Surgical Wards' },
      { name: 'Dr. Kenji Sato', email: 'img@clinic360.local', role: 'IMG', specialty: 'Diagnostic Radiology' },
      { name: 'Dr. Leyla Farah (Lead Lab)', email: 'lab2@clinic360.local', role: 'LAB', specialty: 'Senior Lab Verifier' },
      { name: 'Samuel Osei', email: 'sto@clinic360.local', role: 'STO', specialty: 'Central Medical Store & Cold Chain' },
      { name: 'Elena Rostova', email: 'hro@clinic360.local', role: 'HRO', specialty: 'People Operations & Medical Credentialing' },
    ];
    for (const nu of newUsers) {
      const existing = await queryOne<{ id: number }>('SELECT id FROM users WHERE email = ?', [nu.email]);
      if (!existing) {
        const role = await queryOne<{ id: number }>('SELECT id FROM roles WHERE code = ?', [nu.role]);
        const res = await execute(
          'INSERT INTO users (branch_id, full_name, email, password_hash, specialty) VALUES (1, ?, ?, ?, ?)',
          [nu.name, nu.email, demoPasswordHash, nu.specialty]
        );
        if (role) {
          await execute('INSERT INTO user_roles (user_id, role_id, branch_id) VALUES (?, ?, 1)', [res.insertId, role.id]);
        }
      }
    }

    // Enforce 2FA flag on ADM, ACC, MGR users
    await execute(
      `UPDATE users SET two_fa_enabled = 1
       WHERE id IN (
         SELECT ur.user_id FROM user_roles ur
         INNER JOIN roles r ON r.id = ur.role_id
         WHERE r.code IN ('ADM', 'ACC', 'MGR')
       )`
    );
  }

  // Seed Imaging Catalog
  const imgCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM imaging_catalog');
  if (Number(imgCount?.cnt || 0) === 0) {
    const exams = [
      ['IMG-CXR', 'Chest X-Ray (PA & Lateral)', 'X-Ray', 'Thorax', 65.0],
      ['IMG-US-ABD', 'Abdominal & Pelvic Ultrasound', 'Ultrasound', 'Abdomen', 90.0],
      ['IMG-ECG', '12-Lead Resting ECG', 'ECG', 'Cardiac', 35.0],
      ['IMG-ECHO', 'Transthoracic Echocardiogram', 'Echo', 'Cardiac', 140.0],
      ['IMG-KUB', 'Kidney-Ureter-Bladder X-Ray', 'X-Ray', 'Abdomen', 60.0],
    ];
    for (const [code, name, modality, region, price] of exams) {
      await execute(
        'INSERT INTO imaging_catalog (code, name, modality, body_region, price) VALUES (?, ?, ?, ?, ?)',
        [code, name, modality, region, price]
      );
    }
  }

  // Seed Wards & Beds
  const wardCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM wards');
  if (Number(wardCount?.cnt || 0) === 0) {
    const wGen = await execute('INSERT INTO wards (code, name, department, daily_tariff) VALUES (?, ?, ?, ?)', [
      'WARD-GEN', 'General Medical Ward', 'Inpatient Medicine', 85.0,
    ]);
    const wMat = await execute('INSERT INTO wards (code, name, department, daily_tariff) VALUES (?, ?, ?, ?)', [
      'WARD-SUR', 'Surgical & Recovery Ward', 'Surgery', 110.0,
    ]);
    const wIcu = await execute('INSERT INTO wards (code, name, department, daily_tariff) VALUES (?, ?, ?, ?)', [
      'WARD-ICU', 'High Dependency / ICU', 'Critical Care', 240.0,
    ]);

    const bedDefs: Array<[number, string, string]> = [
      [wGen.insertId, 'GEN-101', 'occupied'],
      [wGen.insertId, 'GEN-102', 'vacant'],
      [wGen.insertId, 'GEN-103', 'vacant'],
      [wGen.insertId, 'GEN-104', 'cleaning'],
      [wMat.insertId, 'SUR-201', 'vacant'],
      [wMat.insertId, 'SUR-202', 'reserved'],
      [wIcu.insertId, 'ICU-01', 'vacant'],
      [wIcu.insertId, 'ICU-02', 'vacant'],
    ];
    for (const [wId, bNum, status] of bedDefs) {
      await execute('INSERT INTO beds (ward_id, bed_number, status) VALUES (?, ?, ?)', [wId, bNum, status]);
    }

    // Seed 1 active admission + MAR schedule for Evelyn Chen
    const evelyn = await queryOne<{ id: number }>("SELECT id FROM patients WHERE mrn = 'C360-000100'");
    const doc = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'doc@clinic360.local'");
    const bed101 = await queryOne<{ id: number }>("SELECT id FROM beds WHERE bed_number = 'GEN-101'");
    if (evelyn && doc && bed101) {
      const admRes = await execute(
        `INSERT INTO admissions (admission_number, patient_id, admitting_doctor_id, ward_id, bed_id, admission_diagnosis, deposit_paid, status)
         VALUES ('ADM-26-000010', ?, ?, ?, ?, 'Hypertensive urgency & community-acquired pneumonia monitoring', 250.00, 'admitted')`,
        [evelyn.id, doc.id, wGen.insertId, bed101.id]
      );
      await execute(
        `INSERT INTO medication_administrations (admission_id, patient_id, medicine_name, dose, scheduled_time, status, administered_by_name, administered_at)
         VALUES (?, ?, 'Azithromycin 500mg IV', '500mg once daily', '08:00', 'given', 'Grace Okonkwo, RN', ?)`,
        [admRes.insertId, evelyn.id, nowSql()]
      );
      await execute(
        `INSERT INTO medication_administrations (admission_id, patient_id, medicine_name, dose, scheduled_time, status)
         VALUES (?, ?, 'Lisinopril 10mg Oral', '10mg every 12h', '20:00', 'due')`,
        [admRes.insertId, evelyn.id]
      );
    }
  }

  // Seed initial imaging order & notifications if empty
  const imgOrdCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM imaging_orders');
  if (Number(imgOrdCount?.cnt || 0) === 0) {
    const amira = await queryOne<{ id: number }>("SELECT id FROM patients WHERE mrn = 'C360-000096'");
    const v1 = await queryOne<{ id: number }>("SELECT id FROM visits WHERE visit_number = 'VIS-26-000099'");
    const doc = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'doc@clinic360.local'");
    const cxr = await queryOne<{ id: number }>("SELECT id FROM imaging_catalog WHERE code = 'IMG-CXR'");
    const inv2 = await queryOne<{ id: number }>("SELECT id FROM invoices WHERE invoice_number = 'INV-26-000100'");
    if (amira && v1 && doc && cxr) {
      await execute(
        `INSERT INTO imaging_orders (visit_id, patient_id, catalog_id, invoice_id, ordered_by, clinical_question, status)
         VALUES (?, ?, ?, ?, ?, 'Rule out right lower lobe consolidation (productive cough, SpO2 91%)', 'ordered')`,
        [v1.id, amira.id, cxr.id, inv2?.id ?? null, doc.id]
      );
    }
  }

  const notifCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM notifications');
  if (Number(notifCount?.cnt || 0) === 0) {
    const primaryDoc = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'doc@clinic360.local'");
    await execute(
      "INSERT INTO notifications (target_role, target_user_id, title, message, severity, entity_type) VALUES ('DOC', ?, 'Urgent Triage Alert', 'Amira Kassahun (C360-000096) flagged SpO2 91% and Temp 38.6C in Triage.', 'critical', 'visit')",
      [primaryDoc?.id ?? null]
    );
    await execute(
      "INSERT INTO notifications (target_role, title, message, severity, entity_type) VALUES ('ACC', 'Discount Approval Pending', 'Cashier David Kim requested $10.00 courtesy waiver on INV-26-000100.', 'warning', 'approval')"
    );
    await execute(
      "INSERT INTO notifications (target_role, title, message, severity, entity_type) VALUES ('WRD', 'Inpatient Medication Due', 'Evelyn Chen (GEN-101) has Lisinopril 10mg due at 20:00.', 'info', 'admission')"
    );
  }

  // Seed Store Items, Multi-Batch FEFO stock, GRN & Requisition if empty
  const storeCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM store_items');
  if (Number(storeCount?.cnt || 0) === 0) {
    const meds = await query<{
      id: number;
      code: string;
      generic_name: string;
      strength: string;
      form: string;
      unit_price: number;
      stock_qty: number;
      reorder_level: number;
      batch_number: string;
      expiry_date: string;
    }>('SELECT * FROM medicines ORDER BY id ASC');

    const nearExpiry20d = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
    const expiry75d = new Date(Date.now() + 75 * 86400000).toISOString().slice(0, 10);
    const expired10d = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);

    const itemByCode: Record<string, number> = {};
    for (const m of meds) {
      const itemRes = await execute(
        'INSERT INTO store_items (code, name, category, unit, medicine_id, reorder_level, unit_cost, selling_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [m.code, `${m.generic_name} ${m.strength}`, 'medicine', m.form, m.id, m.reorder_level, Number((m.unit_price * 0.55).toFixed(2)), m.unit_price]
      );
      itemByCode[m.code] = itemRes.insertId;

      // Dispensary batch matching existing medicine stock
      await execute(
        'INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [itemRes.insertId, 'dispensary', m.batch_number, m.expiry_date, m.stock_qty, Number((m.unit_price * 0.55).toFixed(2)), 'active']
      );

      // Additional Main Store reserve batches for FEFO replenishment
      await execute(
        'INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [itemRes.insertId, 'main_store', `${m.batch_number}-MS1`, expiry75d, 250, Number((m.unit_price * 0.52).toFixed(2)), 'active']
      );
    }

    // Add a near-expiry batch in Dispensary for Azithromycin (so FEFO picks it first!) and an expired batch in Main Store for quarantine demo
    if (itemByCode['MED-AZIT']) {
      await execute(
        'INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [itemByCode['MED-AZIT'], 'dispensary', 'BCH-AZIT-FEFO', nearExpiry20d, 12, 11.5, 'active']
      );
      await execute('UPDATE medicines SET stock_qty = stock_qty + 12, batch_number = ?, expiry_date = ? WHERE code = ?', [
        'BCH-AZIT-FEFO',
        nearExpiry20d,
        'MED-AZIT',
      ]);
    }
    if (itemByCode['MED-PARA']) {
      await execute(
        'INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [itemByCode['MED-PARA'], 'main_store', 'BCH-OLD-EXP', expired10d, 40, 2.1, 'active']
      );
    }

    // Lab & Clinical consumables
    const consumables: Array<[string, string, string, string, number, number, number, string, string]> = [
      ['LAB-EDTA', 'EDTA Blood Tubes (100s)', 'reagent', 'Box', 10, 18.0, 0, 'LOT-LAB-901', '2027-06-30'],
      ['LAB-CBC-RG', 'Hematology Analyzer Lyse Reagent', 'reagent', 'Bottle', 5, 95.0, 0, 'LOT-HEM-44', expiry75d],
      ['CON-GLOV', 'Nitrile Exam Gloves (M, 100s)', 'consumable', 'Box', 30, 8.5, 0, 'LOT-GLV-21', '2028-01-15'],
      ['CON-SYR5', 'Sterile 5ml Syringes (100s)', 'consumable', 'Box', 20, 11.0, 0, 'LOT-SYR-18', '2028-04-30'],
    ];
    for (const [code, name, cat, unit, reorder, cost, sell, batch, exp] of consumables) {
      const res = await execute(
        'INSERT INTO store_items (code, name, category, unit, reorder_level, unit_cost, selling_price) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [code, name, cat, unit, reorder, cost, sell]
      );
      await execute(
        'INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [res.insertId, cat === 'reagent' ? 'lab' : 'main_store', batch, exp, 45, cost, 'active']
      );
      if (cat === 'reagent') {
        await execute(
          'INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, qty_on_hand, unit_cost, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [res.insertId, 'main_store', `${batch}-RES`, '2028-03-01', 60, cost, 'active']
        );
      }
    }

    const stoUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'sto@clinic360.local'");
    const phaUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'pha@clinic360.local'");
    if (stoUser) {
      const grnRes = await execute(
        "INSERT INTO goods_receipts (grn_number, supplier_name, invoice_ref, total_cost, notes, received_by) VALUES ('GRN-26-000010', 'MedSupply East Africa Ltd', 'SUP-INV-7741', 1480.00, 'Initial central warehouse replenishment', ?)",
        [stoUser.id]
      );
      if (itemByCode['MED-AMOX']) {
        await execute(
          'INSERT INTO grn_items (grn_id, item_id, batch_number, expiry_date, quantity, unit_cost) VALUES (?, ?, ?, ?, 250, 6.88)',
          [grnRes.insertId, itemByCode['MED-AMOX'], 'BCH-2604A-MS1', expiry75d]
        );
      }
    }
    if (phaUser && itemByCode['MED-AZIT']) {
      const reqRes = await execute(
        "INSERT INTO stock_requisitions (req_number, from_location, to_location, status, notes, requested_by) VALUES ('REQ-26-000010', 'main_store', 'dispensary', 'pending', 'Weekly dispensary Azithromycin replenishment', ?)",
        [phaUser.id]
      );
      await execute(
        'INSERT INTO stock_requisition_items (requisition_id, item_id, requested_qty, issued_qty) VALUES (?, ?, 60, 0)',
        [reqRes.insertId, itemByCode['MED-AZIT']]
      );
    }
  }

  // Seed initial IPD advance deposit for Evelyn Chen if none exist
  const depCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM patient_deposits');
  if (Number(depCount?.cnt || 0) === 0) {
    const evelynAdm = await queryOne<{ id: number; patient_id: number; deposit_paid: number }>(
      "SELECT id, patient_id, deposit_paid FROM admissions WHERE admission_number = 'ADM-26-000010'"
    );
    const cshUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'csh@clinic360.local'");
    const shiftRow = await queryOne<{ id: number }>('SELECT id FROM cashier_shifts ORDER BY id ASC LIMIT 1');
    if (evelynAdm && cshUser && shiftRow) {
      const depAmt = Number(evelynAdm.deposit_paid || 250);
      await execute(
        `INSERT INTO patient_deposits (deposit_number, patient_id, admission_id, shift_id, amount, remaining_amount, payment_method, reference_number, status, collected_by)
         VALUES ('DEP-26-000010', ?, ?, ?, ?, ?, 'cash', 'IPD-ADV-10', 'active', ?)`,
        [evelynAdm.patient_id, evelynAdm.id, shiftRow.id, depAmt, depAmt, cshUser.id]
      );
    }
  }

  // Seed multi-analyte panel templates on LAB-CBC, LAB-BMP, LAB-LFT
  const panelTemplates: Record<string, Array<{ code: string; name: string; unit: string; refRange: string }>> = {
    'LAB-CBC': [
      { code: 'WBC', name: 'White Blood Cell Count', unit: '10^9/L', refRange: '4.0 - 11.0' },
      { code: 'HGB', name: 'Hemoglobin', unit: 'g/dL', refRange: '12.0 - 17.5' },
      { code: 'PLT', name: 'Platelets', unit: '10^9/L', refRange: '150 - 400' },
      { code: 'NEUT', name: 'Neutrophils', unit: '%', refRange: '40 - 75' },
    ],
    'LAB-BMP': [
      { code: 'GLU', name: 'Fasting Glucose', unit: 'mmol/L', refRange: '3.9 - 5.5' },
      { code: 'NA', name: 'Sodium (Na+)', unit: 'mmol/L', refRange: '135 - 145' },
      { code: 'K', name: 'Potassium (K+)', unit: 'mmol/L', refRange: '3.5 - 5.0' },
      { code: 'CREA', name: 'Serum Creatinine', unit: 'mg/dL', refRange: '0.6 - 1.3' },
    ],
    'LAB-LFT': [
      { code: 'ALT', name: 'Alanine Aminotransferase (ALT)', unit: 'U/L', refRange: '7 - 56' },
      { code: 'AST', name: 'Aspartate Aminotransferase (AST)', unit: 'U/L', refRange: '10 - 40' },
      { code: 'ALP', name: 'Alkaline Phosphatase (ALP)', unit: 'U/L', refRange: '44 - 147' },
      { code: 'TBIL', name: 'Total Bilirubin', unit: 'mg/dL', refRange: '0.1 - 1.2' },
    ],
  };
  for (const [code, tmpl] of Object.entries(panelTemplates)) {
    await execute('UPDATE lab_tests SET analyte_template_json = ? WHERE code = ? AND analyte_template_json IS NULL', [
      JSON.stringify(tmpl),
      code,
    ]);
  }

  const nursingSeeds: Array<[string, string, string, number]> = [
    ['NUR-INJ', 'Intramuscular Injection & Dressing', 'procedure', 18.0],
    ['NUR-NEB', 'Nebulization Therapy', 'procedure', 22.0],
    ['CON-GEN', 'General Medicine Consultation', 'consultation', 45.0],
    ['CON-PED', 'Pediatrics Consultation', 'consultation', 55.0],
    ['CON-GYN', 'Gynecology Consultation', 'consultation', 65.0],
    ['CON-DERM', 'Dermatology Consultation', 'consultation', 60.0],
  ];
  for (const [code, name, cat, price] of nursingSeeds) {
    const exists = await queryOne<{ id: number }>('SELECT id FROM services WHERE code = ?', [code]);
    if (!exists) {
      await execute('INSERT INTO services (code, name, category, unit_price) VALUES (?, ?, ?, ?)', [code, name, cat, price]);
    }
  }

  // Seed sample doctor availability block (tomorrow afternoon surgery/leave block for Dr. Bekele)
  const blockCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doctor_blocks');
  if (Number(blockCount?.cnt || 0) === 0) {
    const doc2 = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'doc2@clinic360.local'");
    const admUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'adm@clinic360.local'");
    const todayStr = new Date().toISOString().slice(0, 10);
    if (doc2 && admUser) {
      await execute(
        `INSERT INTO doctor_blocks (doctor_id, block_date, start_time, end_time, block_type, reason, created_by)
         VALUES (?, ?, '14:00', '16:30', 'off_duty', 'Pediatric ward rounds & CME conference', ?)`,
        [doc2.id, todayStr, admUser.id]
      );
    }
  }

  // Seed sample vector Chest X-Ray schematic attachment for imaging order #1 if none exist
  const imgAttCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM imaging_attachments');
  if (Number(imgAttCount?.cnt || 0) === 0) {
    const imgOrd = await queryOne<{ id: number }>('SELECT id FROM imaging_orders ORDER BY id ASC LIMIT 1');
    const imgUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'img@clinic360.local'");
    if (imgOrd && imgUser) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 320" width="400" height="320"><rect width="400" height="320" fill="#0f172a"/><ellipse cx="145" cy="155" rx="58" ry="96" fill="#1e293b" stroke="#64748b" stroke-width="2"/><ellipse cx="255" cy="155" rx="58" ry="96" fill="#1e293b" stroke="#64748b" stroke-width="2"/><rect x="192" y="38" width="16" height="240" rx="6" fill="#94a3b8" opacity="0.55"/><path d="M100 100 Q200 72 300 100 M95 130 Q200 104 305 130 M95 162 Q200 138 305 162 M100 194 Q200 172 300 194" stroke="#cbd5e1" stroke-width="2.5" fill="none" opacity="0.45"/><circle cx="132" cy="195" r="22" fill="#e2e8f0" opacity="0.22"/><text x="16" y="24" fill="#94a3b8" font-family="monospace" font-size="11">PA CHEST · CLINIC360 PACS PREVIEW</text><text x="16" y="304" fill="#64748b" font-family="monospace" font-size="10">R                                    L</text></svg>`;
      const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
      await execute(
        'INSERT INTO imaging_attachments (imaging_order_id, file_name, mime_type, data_url, caption, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)',
        [imgOrd.id, 'cxr_pa_baseline_preview.svg', 'image/svg+xml', dataUrl, 'PA Chest Radiograph Reference Study', imgUser.id]
      );
    }
  }

  // Seed Chart of Accounts & initial Accounting Ledger (ACC)
  const extraCoa: Array<[string, string, string, string]> = [
    ['1150', 'Patient Accounts Receivable (Self-Pay)', 'asset', 'debit'],
    ['2210', 'PAYE Income Tax Payable', 'liability', 'credit'],
    ['2220', 'Employee & Employer Pension Payable', 'liability', 'credit'],
    ['3000', "Owner's Capital & Clinic Equity", 'equity', 'credit'],
    ['3100', 'Retained Earnings', 'equity', 'credit'],
    ['4050', 'Other Income, Grants & General Receipts', 'revenue', 'credit'],
    ['5020', 'Inventory Expiry & Shrinkage Loss', 'expense', 'debit'],
    ['5210', 'Electricity, Water & Utility Bills', 'expense', 'debit'],
    ['5220', 'Clinic Rent & Facility Lease', 'expense', 'debit'],
    ['5230', 'Internet & Communications Expense', 'expense', 'debit'],
    ['5300', 'Medical Equipment Maintenance & Repairs', 'expense', 'debit'],
    ['5400', 'Office, IT & Operational Admin Expense', 'expense', 'debit'],
    ['5410', 'Cashier Cash Over / Short', 'expense', 'debit'],
  ];
  const coaCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM chart_of_accounts');
  if (Number(coaCount?.cnt || 0) === 0) {
    const accounts: Array<[string, string, string, string]> = [
      ['1010', 'Cash on Hand & Till Drawer', 'asset', 'debit'],
      ['1020', 'Operating Bank & Card Settlement', 'asset', 'debit'],
      ['1100', 'Insurance & Corporate Accounts Receivable', 'asset', 'debit'],
      ['1150', 'Patient Accounts Receivable (Self-Pay)', 'asset', 'debit'],
      ['1200', 'Medical Store & Pharmacy Inventory', 'asset', 'debit'],
      ['2010', 'Patient Advance Deposits Liability', 'liability', 'credit'],
      ['2100', 'Supplier Accounts Payable', 'liability', 'credit'],
      ['2200', 'Net Payroll & Statutory Payables', 'liability', 'credit'],
      ['2210', 'PAYE Income Tax Payable', 'liability', 'credit'],
      ['2220', 'Employee & Employer Pension Payable', 'liability', 'credit'],
      ['4010', 'Consultation & OPD Revenue', 'revenue', 'credit'],
      ['4020', 'Laboratory & Diagnostic Imaging Revenue', 'revenue', 'credit'],
      ['4030', 'Dispensary Pharmacy Sales Revenue', 'revenue', 'credit'],
      ['4040', 'Inpatient Ward & Nursing Procedures Revenue', 'revenue', 'credit'],
      ['5010', 'Cost of Medical Supplies & Drugs', 'expense', 'debit'],
      ['5020', 'Inventory Expiry & Shrinkage Loss', 'expense', 'debit'],
      ['5100', 'Staff Salaries & Benefits Expense', 'expense', 'debit'],
      ['5200', 'Clinic Utilities, Maintenance & Admin Expense', 'expense', 'debit'],
      ['5300', 'Medical Equipment Maintenance & Repairs', 'expense', 'debit'],
      ['5400', 'Office, IT & Operational Admin Expense', 'expense', 'debit'],
    ];
    for (const [code, name, type, normal] of accounts) {
      await execute(
        'INSERT INTO chart_of_accounts (code, name, account_type, normal_balance) VALUES (?, ?, ?, ?)',
        [code, name, type, normal]
      );
    }
  }

  for (const [code, name, type, normal] of extraCoa) {
    const exists = await queryOne<{ id: number }>('SELECT id FROM chart_of_accounts WHERE code = ?', [code]);
    if (!exists) {
      await execute(
        'INSERT INTO chart_of_accounts (code, name, account_type, normal_balance) VALUES (?, ?, ?, ?)',
        [code, name, type, normal]
      );
    }
  }

  if (Number(coaCount?.cnt || 0) === 0) {

    const coaByCode: Record<string, number> = {};
    const coaRows = await query<{ id: number; code: string }>('SELECT id, code FROM chart_of_accounts');
    for (const r of coaRows) coaByCode[r.code] = r.id;

    const accUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'acc@clinic360.local'");
    const cshUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'csh@clinic360.local'");
    const todayStr = new Date().toISOString().slice(0, 10);
    const due30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

    if (accUser) {
      // Seed JE-26-000009 (cash consultation INV-26-000099) & JE-26-000010 (GRN-26-000010 Inventory/AP)
      const je1 = await execute(
        `INSERT INTO journal_entries (entry_number, entry_date, source_type, source_id, description, total_debit, total_credit, posted_by)
         VALUES ('JE-26-000009', ?, 'cashier_payment', 1, 'Cash collection INV-26-000099 (OPD Consultation)', 45.00, 45.00, ?)`,
        [todayStr, cshUser?.id || accUser.id]
      );
      await execute('INSERT INTO journal_lines (entry_id, account_id, debit, credit, memo) VALUES (?, ?, 45.00, 0, ?)', [
        je1.insertId, coaByCode['1010'], 'Cash drawer receipt RCP-26-000099'
      ]);
      await execute('INSERT INTO journal_lines (entry_id, account_id, debit, credit, memo) VALUES (?, ?, 0, 45.00, ?)', [
        je1.insertId, coaByCode['4010'], 'OPD consultation fee earned'
      ]);

      const grnRow = await queryOne<{ id: number; total_cost: number }>("SELECT id, total_cost FROM goods_receipts WHERE grn_number = 'GRN-26-000010'");
      if (grnRow) {
        const je2 = await execute(
          `INSERT INTO journal_entries (entry_number, entry_date, source_type, source_id, description, total_debit, total_credit, posted_by)
           VALUES ('JE-26-000010', ?, 'grn_receipt', ?, 'GRN-26-000010 stock receipt from MedSupply East Africa Ltd', ?, ?, ?)`,
          [todayStr, grnRow.id, grnRow.total_cost, grnRow.total_cost, accUser.id]
        );
        await execute('INSERT INTO journal_lines (entry_id, account_id, debit, credit, memo) VALUES (?, ?, ?, 0, ?)', [
          je2.insertId, coaByCode['1200'], grnRow.total_cost, 'Medical inventory received into Main Store'
        ]);
        await execute('INSERT INTO journal_lines (entry_id, account_id, debit, credit, memo) VALUES (?, ?, 0, ?, ?)', [
          je2.insertId, coaByCode['2100'], grnRow.total_cost, 'Supplier payable SUP-INV-7741'
        ]);

        await execute(
          `INSERT INTO supplier_bills (bill_number, grn_id, supplier_name, invoice_ref, bill_date, due_date, total_amount, paid_amount, status, notes)
           VALUES ('AP-26-000010', ?, 'MedSupply East Africa Ltd', 'SUP-INV-7741', ?, ?, ?, 0.00, 'open', 'Net-30 warehouse replenishment invoice')`,
          [grnRow.id, todayStr, due30, grnRow.total_cost]
        );
      }

      // Seed 1 pending Expense Voucher
      await execute(
        `INSERT INTO expense_vouchers (voucher_number, expense_date, category, account_id, payee_name, amount, payment_method, description, status, requested_by)
         VALUES ('EXP-26-000010', ?, 'Utilities & Power', ?, 'City Power & Water Utility', 320.00, 'bank_transfer', 'Monthly clinic electricity & medical cold-chain generator fuel', 'pending', ?)`,
        [todayStr, coaByCode['5200'], accUser.id]
      );

      // Seed 1 Insurance Credit Invoice + Insurance Claim AR (submitted 38 days ago to show ageing buckets!)
      const marcus = await queryOne<{ id: number; payer_name: string | null }>("SELECT id, payer_name FROM patients WHERE mrn = 'C360-000097'");
      if (marcus) {
        const invIns = await execute(
          `INSERT INTO invoices (invoice_number, patient_id, payer_type, payer_name, subtotal, discount_amount, total_amount, paid_amount, status, notes, created_by)
           VALUES ('INV-26-000098', ?, 'insurance', ?, 140.00, 0.00, 140.00, 0.00, 'credit_billed', 'Aetna Health Plan outpatient specialist & echo claim', ?)`,
          [marcus.id, marcus.payer_name || 'Aetna Health Plan', accUser.id]
        );
        await execute(
          'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, 140.00, 140.00)',
          [invIns.insertId, 'IMG-ECHO', 'Transthoracic Echocardiogram', 'imaging']
        );
        const daysAgo38 = new Date(Date.now() - 38 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
        await execute(
          `INSERT INTO insurance_claims (claim_number, payer_name, invoice_id, patient_id, billed_amount, settled_amount, status, submitted_at, notes)
           VALUES ('CLM-26-000010', ?, ?, ?, 140.00, 0.00, 'submitted', ?, 'Awaiting Aetna batch remittance')`,
          [marcus.payer_name || 'Aetna Health Plan', invIns.insertId, marcus.id, daysAgo38]
        );
      }
    }
  }

  // Seed HR Contracts & Leave Requests
  const contractCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM staff_contracts');
  if (Number(contractCount?.cnt || 0) === 0) {
    const allUsers = await query<{ id: number; email: string; full_name: string }>(
      'SELECT id, email, full_name FROM users ORDER BY id ASC'
    );
    const expiringSoon = new Date(Date.now() + 18 * 86400000).toISOString().slice(0, 10);
    const valid2028 = '2028-06-30';
    const salaryMap: Record<string, { dept: string; base: number; allow: number; lic?: string; exp?: string }> = {
      'doc@clinic360.local': { dept: 'Internal Medicine', base: 4800, allow: 600, lic: 'MD-88412', exp: valid2028 },
      'doc2@clinic360.local': { dept: 'Pediatrics', base: 4600, allow: 600, lic: 'MD-91024', exp: expiringSoon },
      'nur@clinic360.local': { dept: 'Triage & Nursing', base: 2400, allow: 300, lic: 'RN-44109', exp: valid2028 },
      'wrd@clinic360.local': { dept: 'Inpatient Wards', base: 2550, allow: 350, lic: 'RN-55210', exp: valid2028 },
      'pha@clinic360.local': { dept: 'Dispensary Pharmacy', base: 3100, allow: 400, lic: 'RPH-2190', exp: valid2028 },
      'lab@clinic360.local': { dept: 'Clinical Laboratory', base: 2600, allow: 300, lic: 'MLS-7721', exp: valid2028 },
      'img@clinic360.local': { dept: 'Diagnostic Imaging', base: 3400, allow: 400, lic: 'RAD-3019', exp: valid2028 },
      'acc@clinic360.local': { dept: 'Finance & Ledger', base: 3200, allow: 350 },
      'hro@clinic360.local': { dept: 'Human Resources', base: 2900, allow: 300 },
      'csh@clinic360.local': { dept: 'Cashier Desk', base: 1800, allow: 200 },
      'rec@clinic360.local': { dept: 'Front Desk', base: 1650, allow: 200 },
      'sto@clinic360.local': { dept: 'Central Medical Store', base: 2100, allow: 250 },
    };
    let empSeq = 101;
    for (const u of allUsers) {
      const cfg = salaryMap[u.email] || { dept: 'Administration', base: 2200, allow: 250 };
      await execute(
        `INSERT INTO staff_contracts (user_id, employee_code, department_name, contract_type, base_salary, housing_allowance, licence_number, licence_expiry, contract_start, status)
         VALUES (?, ?, ?, 'full_time', ?, ?, ?, ?, '2025-01-01', 'active')`,
        [u.id, `EMP-${empSeq++}`, cfg.dept, cfg.base, cfg.allow, cfg.lic || null, cfg.exp || null]
      );
    }

    const nurUser = allUsers.find((u) => u.email === 'nur@clinic360.local');
    if (nurUser) {
      const nextMon = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
      const nextWed = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10);
      await execute(
        `INSERT INTO leave_requests (user_id, leave_type, start_date, end_date, days_count, reason, status)
         VALUES (?, 'annual', ?, ?, 3, 'Annual family leave (coverage arranged with WRD)', 'pending')`,
        [nurUser.id, nextMon, nextWed]
      );
    }
  }

  // Seed Leave Types if empty
  const leaveTypeCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM hr_leave_types');
  if (Number(leaveTypeCnt?.cnt || 0) === 0) {
    const defaultLeaveTypes: Array<[string, string, number, number, string]> = [
      ['annual', 'Annual Leave', 21, 1, 'Paid annual vacation leave entitlement'],
      ['sick', 'Sick Leave', 12, 1, 'Paid medical or sick leave with certificate above 2 days'],
      ['maternity', 'Maternity / Paternity Leave', 90, 1, 'Paid parental leave per clinic policy'],
      ['emergency', 'Emergency Leave', 5, 1, 'Urgent family or compassionate emergency leave'],
      ['unpaid', 'Unpaid Leave', 0, 0, 'Authorized leave without pay (pro-rata salary deduction applies)'],
      ['study', 'CME / Special Study Leave', 10, 1, 'Continuing medical education & licensing conference leave'],
    ];
    for (const [code, name, days, paid, desc] of defaultLeaveTypes) {
      await execute(
        'INSERT INTO hr_leave_types (code, name, annual_allowance_days, paid, description, active) VALUES (?, ?, ?, ?, ?, 1)',
        [code, name, days, paid, desc]
      );
    }
  }

  // Seed Payroll Components if empty
  const pcCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM payroll_components');
  if (Number(pcCnt?.cnt || 0) === 0) {
    const defaultComponents: Array<[string, string, string, string, number, string, number, number, number]> = [
      ['BASIC', 'Basic Salary', 'earning', 'fixed', 0, '5100', 1, 1, 1],
      ['HOUSING', 'Housing Allowance', 'earning', 'fixed', 0, '5100', 1, 1, 0],
      ['TRANSPORT', 'Transport Allowance', 'earning', 'fixed', 0, '5100', 1, 1, 0],
      ['MEDICAL', 'Medical Allowance', 'earning', 'fixed', 0, '5100', 1, 0, 0],
      ['OVERTIME', 'Overtime Payment', 'earning', 'manual', 0, '5100', 0, 1, 0],
      ['BONUS', 'Performance Bonus & Incentives', 'earning', 'manual', 0, '5100', 0, 1, 0],
      ['PAYE', 'Income Tax (PAYE)', 'deduction', 'percentage', 0, '2210', 1, 0, 0],
      ['PENSION_EE', 'Pension Contribution (7% EE)', 'deduction', 'percentage', 7, '2220', 1, 0, 0],
      ['LOAN', 'Employee Loan Deduction', 'deduction', 'manual', 0, '2200', 0, 0, 0],
      ['ADVANCE', 'Salary Advance Deduction', 'deduction', 'manual', 0, '2200', 0, 0, 0],
      ['UNPAID_LEAVE', 'Unpaid Leave / Absence Deduction', 'deduction', 'manual', 0, '5100', 0, 0, 0],
    ];
    for (const [code, name, cType, method, defVal, acct, recur, taxable, pensionable] of defaultComponents) {
      await execute(
        `INSERT INTO payroll_components (code, name, component_type, calc_method, default_value, account_code, is_recurring, is_taxable, is_pensionable, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [code, name, cType, method, defVal, acct, recur, taxable, pensionable]
      );
    }
  }

  // Seed Finance Cash & Bank Accounts if empty
  const cbCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM finance_cash_bank_accounts');
  if (Number(cbCnt?.cnt || 0) === 0) {
    await execute(
      `INSERT INTO finance_cash_bank_accounts (account_name, account_type, account_number, bank_name, coa_code, opening_balance, current_balance, active)
       VALUES ('Clinic Petty Cash Safe', 'cash', 'CASH-001', 'Main Clinic Vault', '1010', 2500.00, 2500.00, 1)`
    );
    await execute(
      `INSERT INTO finance_cash_bank_accounts (account_name, account_type, account_number, bank_name, coa_code, opening_balance, current_balance, active)
       VALUES ('Clinic Operating Bank Account', 'bank', '0011-4892-7701', 'Commercial Bank of East Africa', '1020', 48500.00, 48500.00, 1)`
    );
  }

  // Backfill hr_employees from staff_contracts + users if hr_employees is empty
  const hrEmpCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM hr_employees');
  if (Number(hrEmpCnt?.cnt || 0) === 0) {
    const existingContracts = await query<{
      user_id: number;
      employee_code: string;
      department_name: string;
      contract_type: string;
      base_salary: number;
      housing_allowance: number;
      licence_number: string | null;
      licence_expiry: string | null;
      contract_start: string;
      contract_end: string | null;
      status: string;
      full_name: string;
      email: string;
      specialty: string | null;
      role_name: string | null;
    }>(
      `SELECT sc.*, u.full_name, u.email, u.specialty,
              (SELECT r.name FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id ORDER BY ur.role_id ASC LIMIT 1) AS role_name
       FROM staff_contracts sc
       INNER JOIN users u ON u.id = sc.user_id
       ORDER BY sc.employee_code ASC`
    );
    for (const c of existingContracts) {
      await execute(
        `INSERT INTO hr_employees (
          employee_number, user_id, full_name, gender, email, department_name, job_position,
          employment_type, hire_date, contract_start, contract_end, basic_salary, housing_allowance,
          licence_number, licence_expiry, status
        ) VALUES (?, ?, ?, 'unspecified', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          c.employee_code,
          c.user_id,
          c.full_name,
          c.email,
          c.department_name,
          c.specialty || c.role_name || 'Staff Member',
          c.contract_type || 'full_time',
          c.contract_start,
          c.contract_start,
          c.contract_end || null,
          Number(c.base_salary),
          Number(c.housing_allowance || 0),
          c.licence_number || null,
          c.licence_expiry || null,
          c.status === 'active' ? 'active' : 'inactive',
        ]
      );
    }
  }

  // Ensure every existing user has an HR employee register record (unless already linked) and backfill users.employee_id / username / status
  if (allowDemoSeed) {
    const usersToLink = await query<{
      id: number;
      full_name: string;
      email: string;
      specialty: string | null;
      active: number;
      locked_until: string | null;
      employee_id: number | null;
      username: string | null;
      role_code: string | null;
      role_name: string | null;
    }>(
      `SELECT u.id, u.full_name, u.email, u.specialty, u.active, u.locked_until, u.employee_id, u.username,
              (SELECT r.code FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id ORDER BY ur.role_id ASC LIMIT 1) AS role_code,
              (SELECT r.name FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id ORDER BY ur.role_id ASC LIMIT 1) AS role_name
       FROM users u
       ORDER BY u.id ASC`
    );

    const deptByRole: Record<string, string> = {
      DOC: 'Outpatient Department',
      NUR: 'Triage & Nursing',
      WRD: 'Inpatient Wards',
      LAB: 'Clinical Laboratory',
      IMG: 'Diagnostic Imaging',
      PHA: 'Dispensary Pharmacy',
      STO: 'Central Medical Store',
      CSH: 'Cashier & Finance',
      REC: 'Front Desk & Reception',
      ACC: 'Cashier & Finance',
      HRO: 'Human Resources',
      MGR: 'Medical Administration',
      ADM: 'System Administration',
      AUD: 'Internal Audit & Compliance',
    };

    for (const u of usersToLink) {
      let hrEmp = await queryOne<{ id: number }>('SELECT id FROM hr_employees WHERE user_id = ? LIMIT 1', [u.id]);
      if (!hrEmp && u.employee_id) {
        hrEmp = await queryOne<{ id: number }>('SELECT id FROM hr_employees WHERE id = ? LIMIT 1', [u.employee_id]);
      }
      if (!hrEmp) {
        const empNum = await nextSequence('EMP').catch(() => `EMP-${String(300 + u.id)}`);
        const deptName = deptByRole[u.role_code || 'ADM'] || 'Administration';
        const insHr = await execute(
          `INSERT INTO hr_employees (
            employee_number, user_id, full_name, gender, email, department_name, job_position,
            employment_type, hire_date, contract_start, basic_salary, housing_allowance, status
          ) VALUES (?, ?, ?, 'unspecified', ?, ?, ?, 'full_time', '2025-01-01', '2025-01-01', 2800, 350, 'active')`,
          [empNum, u.id, u.full_name, u.email, deptName, u.specialty || u.role_name || 'Clinic Staff']
        );
        hrEmp = { id: insHr.insertId };
      }
      const nextUsername = u.username || u.email.split('@')[0].toLowerCase();
      const nextStatus = !u.active ? 'inactive' : u.locked_until ? 'locked' : 'active';
      await execute(
        'UPDATE users SET employee_id = COALESCE(employee_id, ?), username = COALESCE(username, ?), status = ? WHERE id = ?',
        [hrEmp.id, nextUsername, nextStatus, u.id]
      );
    }

    // Seed two unprovisioned HR staff members so Admin can test HR-to-User creation out of the box!
    const unlinkedHr = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM hr_employees WHERE user_id IS NULL');
    if (Number(unlinkedHr?.cnt || 0) === 0) {
      const candidates: Array<[string, string, string, string, string, string]> = [
        ['EMP-901', 'Dr. Miriam Bekele', 'miriam.bekele@clinic360.local', '+1-555-0191', 'Outpatient Department', 'Consultant Physician'],
        ['EMP-902', 'Daniel Tesfaye, RN', 'daniel.tesfaye@clinic360.local', '+1-555-0192', 'Triage & Nursing', 'Triage Registered Nurse'],
      ];
      for (const [empNum, fullName, email, phone, deptName, jobPos] of candidates) {
        const existsEmp = await queryOne('SELECT id FROM hr_employees WHERE employee_number = ?', [empNum]);
        if (!existsEmp) {
          await execute(
            `INSERT INTO hr_employees (
              employee_number, user_id, full_name, gender, phone, email, department_name, job_position,
              employment_type, hire_date, contract_start, basic_salary, housing_allowance, status
            ) VALUES (?, NULL, ?, 'unspecified', ?, ?, ?, ?, 'full_time', '2026-01-15', '2026-01-15', 3200, 400, 'active')`,
            [empNum, fullName, phone, email, deptName, jobPos]
          );
        }
      }
    }
  }

  // Ensure standard clinic departments exist and are enriched
  const standardDepts: Array<[string, string, string, string, string]> = [
    ['OPD', 'Outpatient Department', 'clinical', 'Dr. Elena Vance', 'General and specialist outpatient consultations'],
    ['EMG', 'Emergency & Resuscitation', 'clinical', 'Dr. Marcus Thorne', 'Acute emergency stabilization and trauma bay'],
    ['TRIAGE', 'Triage & Nursing', 'clinical', 'Clara Ortiz, RN', 'Vital signs, triage scoring, and OPD nursing procedures'],
    ['WRD', 'Inpatient Wards', 'clinical', 'Grace Okonkwo, RN', 'Inpatient admissions, ward beds, and medication administration'],
    ['LAB', 'Clinical Laboratory', 'diagnostic', 'Tariq Hassan', 'Hematology, biochemistry, microbiology, and pathology'],
    ['IMG', 'Diagnostic Imaging', 'diagnostic', 'Dr. Kenji Sato', 'Radiology, X-Ray, ultrasound, ECG, and echocardiography'],
    ['PHA', 'Dispensary Pharmacy', 'pharmacy', 'Nadia Patel, PharmD', 'Outpatient/inpatient medication dispensing and counselling'],
    ['STO', 'Central Medical Store', 'inventory', 'Samuel Osei', 'Main warehouse receiving, cold chain, and FEFO stock issue'],
    ['FIN', 'Cashier & Finance', 'finance', 'Arthur Pendelton', 'Patient billing, cashier desks, GL accounting, and payouts'],
    ['REC', 'Front Desk & Reception', 'operations', 'Maya Lin', 'Patient registration, appointments, and queue control'],
    ['HR', 'Human Resources', 'administration', 'Elena Rostova', 'Staff register, attendance, leave, and payroll prep'],
    ['ADM', 'Administration', 'administration', 'Hannah Brooks', 'System configuration, RBAC governance, and audit compliance'],
  ];
  for (const [code, name, category, headName, desc] of standardDepts) {
    const existing = await queryOne<{ id: number; category: string | null }>('SELECT id, category FROM departments WHERE code = ?', [code]);
    if (!existing) {
      await execute(
        'INSERT INTO departments (branch_id, code, name, category, head_name, description, active) VALUES (1, ?, ?, ?, ?, ?, 1)',
        [code, name, category, headName, desc]
      );
    } else if (!existing.category) {
      await execute(
        'UPDATE departments SET category = ?, head_name = COALESCE(head_name, ?), description = COALESCE(description, ?) WHERE id = ?',
        [category, headName, desc, existing.id]
      );
    }
  }

  // Seed default medical specialties if empty
  const specCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM specialties');
  if (Number(specCnt?.cnt || 0) === 0) {
    const opdDept = await queryOne<{ id: number }>("SELECT id FROM departments WHERE code = 'OPD'");
    const imgDept = await queryOne<{ id: number }>("SELECT id FROM departments WHERE code = 'IMG'");
    const emgDept = await queryOne<{ id: number }>("SELECT id FROM departments WHERE code = 'EMG'");
    const defaultSpecs: Array<[string, string, number | null, string, number]> = [
      ['GEN_MED', 'General Medicine', opdDept?.id ?? null, 'Primary outpatient adult consultations and chronic care', 45],
      ['INT_MED', 'Internal Medicine', opdDept?.id ?? null, 'Complex medical diagnostics and specialist follow-up', 75],
      ['PEDS', 'Pediatrics & Family Care', opdDept?.id ?? null, 'Pediatric wellness, immunization, and acute child care', 55],
      ['SURG', 'General Surgery', opdDept?.id ?? null, 'Pre-operative evaluation and minor surgical follow-up', 75],
      ['OBGYN', 'Gynecology & Obstetrics', opdDept?.id ?? null, 'Antenatal, postnatal, and gynecologic consultations', 75],
      ['CARD', 'Cardiology', opdDept?.id ?? null, 'Cardiovascular assessment, ECG, and echo review', 85],
      ['EMG_MED', 'Emergency Medicine', emgDept?.id ?? null, 'Acute stabilization and urgent walk-in care', 65],
      ['RAD', 'Diagnostic Radiology', imgDept?.id ?? null, 'Radiology imaging interpretation and reporting', 65],
    ];
    for (const [code, name, deptId, desc, fee] of defaultSpecs) {
      await execute(
        'INSERT INTO specialties (code, name, department_id, description, consultation_fee, active) VALUES (?, ?, ?, ?, ?, 1)',
        [code, name, deptId, desc, fee]
      );
    }
  }

  // Seed default clinic rooms & units if empty
  const roomCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM clinic_rooms');
  if (Number(roomCnt?.cnt || 0) === 0) {
    const deptRows = await query<{ id: number; code: string }>('SELECT id, code FROM departments');
    const deptByCode = new Map(deptRows.map((d) => [d.code, d.id]));
    const specRows = await query<{ id: number; code: string }>('SELECT id, code FROM specialties');
    const specByCode = new Map(specRows.map((s) => [s.code, s.id]));

    const defaultRooms: Array<[string, string, string, string | null, string, number]> = [
      ['OPD-R1', 'OPD Consultation Room 1', 'OPD', 'INT_MED', 'consultation', 1],
      ['OPD-R2', 'OPD Consultation Room 2', 'OPD', 'PEDS', 'consultation', 1],
      ['OPD-R3', 'OPD Specialist Suite 3', 'OPD', 'CARD', 'consultation', 1],
      ['TRG-01', 'Triage Assessment Bay 1', 'TRIAGE', null, 'triage', 2],
      ['TRG-02', 'Triage Assessment Bay 2', 'TRIAGE', null, 'triage', 2],
      ['EMG-01', 'Emergency Stabilization Bay', 'EMG', 'EMG_MED', 'examination', 2],
      ['PROC-01', 'OPD Minor Procedure & Dressing Room', 'TRIAGE', null, 'procedure', 1],
      ['LAB-01', 'Phlebotomy & Sample Booth', 'LAB', null, 'diagnostic', 2],
      ['RAD-01', 'X-Ray & Ultrasound Suite', 'IMG', 'RAD', 'diagnostic', 1],
    ];
    for (const [roomCode, name, deptCode, specCode, roomType, capacity] of defaultRooms) {
      await execute(
        'INSERT INTO clinic_rooms (room_code, name, department_id, specialty_id, room_type, capacity, active) VALUES (?, ?, ?, ?, ?, ?, 1)',
        [roomCode, name, deptByCode.get(deptCode) ?? null, specCode ? specByCode.get(specCode) ?? null : null, roomType, capacity]
      );
    }
  }

  // Backfill user_departments from primary roles if empty
  const udCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM user_departments');
  if (Number(udCnt?.cnt || 0) === 0) {
    const deptRows = await query<{ id: number; code: string }>('SELECT id, code FROM departments');
    const deptByCode = new Map(deptRows.map((d) => [d.code, d.id]));
    const roleDeptCode: Record<string, string> = {
      DOC: 'OPD', NUR: 'TRIAGE', WRD: 'WRD', LAB: 'LAB', IMG: 'IMG',
      PHA: 'PHA', STO: 'STO', CSH: 'FIN', ACC: 'FIN', REC: 'REC',
      HRO: 'HR', ADM: 'ADM', MGR: 'ADM', AUD: 'ADM',
    };
    const uRoles = await query<{ user_id: number; role_code: string }>(
      'SELECT ur.user_id, r.code AS role_code FROM user_roles ur INNER JOIN roles r ON r.id = ur.role_id'
    );
    for (const ur of uRoles) {
      const deptId = deptByCode.get(roleDeptCode[ur.role_code] || 'ADM');
      if (deptId) {
        const exists = await queryOne('SELECT 1 FROM user_departments WHERE user_id = ? AND department_id = ?', [ur.user_id, deptId]);
        if (!exists) {
          await execute('INSERT INTO user_departments (user_id, department_id, is_primary) VALUES (?, ?, 1)', [ur.user_id, deptId]);
        }
      }
    }
  }

  // Backfill doctor_assignments from visits
  const daCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doctor_assignments');
  if (Number(daCnt?.cnt || 0) === 0) {
    const assignedVisits = await query<{ id: number; patient_id: number; doctor_id: number; specialty: string | null; status: string; created_by: number | null }>(
      'SELECT id, patient_id, doctor_id, specialty, status, created_by FROM visits WHERE doctor_id IS NOT NULL'
    );
    for (const v of assignedVisits) {
      await execute(
        'INSERT INTO doctor_assignments (visit_id, patient_id, doctor_id, assigned_by, specialty, status, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [v.id, v.patient_id, v.doctor_id, v.created_by, v.specialty || 'General Medicine', v.status === 'closed' ? 'completed' : 'active', 'Initial visit assignment']
      );
    }
  }

  // Seed extended categorized system settings if missing
  const extendedSettings: Array<[string, string]> = [
    ['clinic_profile_json', JSON.stringify({
      legalName: 'Clinic360 Central Medical Center Ltd.',
      facilityCode: 'C360-MAIN',
      address: '420 Bole Medhanialem Ave, Suite 100',
      phone: '+1 (555) 234-8900',
      email: 'info@clinic360.local',
      operatingHours: 'Mon-Sat 07:30 - 20:00, Emergency 24/7',
      taxId: 'TIN-004921882',
    })],
    ['clinical_config_json', JSON.stringify({
      mrnPrefix: 'C360-',
      visitPrefix: 'VIS-26-',
      defaultSlotMinutes: 20,
      maxDailyPatientsPerDoctor: 35,
      allowWalkInRegistration: true,
      requireVitalsBeforeConsultation: true,
      requirePaymentBeforeConsultation: true,
      vitalReferenceRanges: {
        bpSystolicMin: 90, bpSystolicMax: 140,
        bpDiastolicMin: 60, bpDiastolicMax: 90,
        tempMinC: 36.1, tempMaxC: 37.8,
        pulseMin: 60, pulseMax: 100,
        spo2Min: 95,
      },
      autoAssignRoomBySpecialty: true,
    })],
    ['billing_config_json', JSON.stringify({
      defaultTaxRatePct: 0,
      cashierMaxDiscountPct: 10,
      requireShiftForCollection: true,
      allowPartialPayments: true,
      allowInsuranceCreditBilling: true,
      receiptFooterNote: 'Thank you for choosing Clinic360 Central Medical Center.',
    })],
    ['notifications_config_json', JSON.stringify({
      enableInAppAlerts: true,
      enableSmsAlerts: false,
      enableEmailAlerts: true,
      notifyDoctorOnAssignment: true,
      notifyNurseOnPaymentClearance: true,
      notifyAdminOnAccessReview: true,
      criticalLabAlertImmediate: true,
    })],
    ['documents_config_json', JSON.stringify({
      prescriptionHeader: 'Clinic360 Outpatient Pharmacy & Medical Prescription',
      labReportHeader: 'Clinic360 Accredited Clinical Laboratory Report',
      radiologyHeader: 'Clinic360 Diagnostic Imaging & Radiology Report',
      invoiceHeader: 'Official Clinic360 Tax Invoice & Statement',
      showClinicStampOnPrint: true,
    })],
    ['security_config_json', JSON.stringify({
      sessionTimeoutMinutes: 720,
      passwordMinLength: 8,
      requireMixedCasePassword: true,
      maxFailedLoginAttempts: 5,
      lockoutDurationMinutes: 15,
      enforce2faForPrivilegedRoles: true,
      allowMultipleActiveSessions: true,
    })],
    ['pharmacy_config_json', JSON.stringify({
      taxRatePercent: 0,
      maxDiscountPercent: 15,
      allowWalkInOtcSales: true,
      requirePrescriptionForRxOnly: true,
      allowPartialDispensing: true,
      allowManualPriceOverride: false,
      allowReturnRestockOnlyIfGood: true,
      expiryAlertDays: 30,
      prescriptionValidityDays: 30,
      defaultPaperSize: 'A4',
      autoSendWalkInToCashier: true,
      clinicTagline: 'Licensed Outpatient & Retail Dispensary',
    })],
  ];
  for (const [k, v] of extendedSettings) {
    const exists = await queryOne('SELECT setting_key FROM system_settings WHERE setting_key = ?', [k]);
    if (!exists) {
      await execute('INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?)', [k, v]);
    }
  }

  // Seed medicine categories, suppliers & enrich existing medicines catalog
  const catCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM medicine_categories');
  if (Number(catCnt?.cnt || 0) === 0) {
    const defaultCategories: Array<[string, string, string, number]> = [
      ['CAT-ABX', 'Antibiotics', 'Anti-infective and antimicrobial therapies', 1],
      ['CAT-ANALG', 'Analgesics & Antipyretics', 'Pain relief and fever reducers (OTC & Rx)', 0],
      ['CAT-CARD', 'Cardiovascular', 'Antihypertensives, statins, and cardiac agents', 1],
      ['CAT-ENDO', 'Endocrine & Diabetes', 'Oral hypoglycemics, insulin, and thyroid agents', 1],
      ['CAT-RESP', 'Respiratory', 'Bronchodilators, inhalers, and cough preparations', 1],
      ['CAT-GI', 'Gastrointestinal', 'Antacids, PPIs, and antiemetics', 0],
      ['CAT-VIT', 'Vitamins & Supplements', 'Over-the-counter nutritional and mineral supplements', 0],
    ];
    for (const [code, name, desc, reqRx] of defaultCategories) {
      await execute(
        'INSERT INTO medicine_categories (code, name, description, requires_prescription_default, active) VALUES (?, ?, ?, ?, 1)',
        [code, name, desc, reqRx]
      );
    }
  }

  const supCnt = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM suppliers');
  if (Number(supCnt?.cnt || 0) === 0) {
    const defaultSuppliers: Array<[string, string, string, string, string, string, string, string]> = [
      ['SUP-001', 'MedSupply East Africa Ltd', 'Daniel Mekonnen', '+1-555-310-4400', 'orders@medsupply.local', 'Industrial Pharma Park, Block 4', 'Net 30', 'WHL-EA-9012'],
      ['SUP-002', 'PharmaCare Global Distributors', 'Sarah Jenkins', '+1-555-310-7820', 'dispatch@pharmacare.local', '220 Logistics Way, Suite 12', 'Net 45', 'WHL-PG-4418'],
      ['SUP-003', 'BioHealth Wholesale', 'Dr. Rajesh Nair', '+1-555-310-9155', 'supply@biohealth.local', '85 Medical Plaza North', 'COD / Net 15', 'WHL-BH-7730'],
    ];
    for (const [code, name, contact, phone, email, addr, terms, lic] of defaultSuppliers) {
      await execute(
        'INSERT INTO suppliers (code, name, contact_person, phone, email, address, payment_terms, license_number, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
        [code, name, contact, phone, email, addr, terms, lic]
      );
    }
  }

  const primarySup = await queryOne<{ id: number }>('SELECT id FROM suppliers ORDER BY id ASC LIMIT 1');
  const medEnrichment: Record<string, {
    medicineName: string;
    brandName: string;
    category: string;
    barcode: string;
    manufacturer: string;
    unitOfMeasure: string;
    purchasePrice: number;
    maxStock: number;
    storage: string;
    classification: 'otc' | 'prescription_only' | 'controlled';
    rxReq: number;
  }> = {
    'MED-AMOX': { medicineName: 'Amoxil 500mg', brandName: 'Amoxil', category: 'Antibiotics', barcode: '890100100101', manufacturer: 'GSK Pharma', unitOfMeasure: 'Capsule', purchasePrice: 6.88, maxStock: 600, storage: 'Shelf A-1', classification: 'prescription_only', rxReq: 1 },
    'MED-PARA': { medicineName: 'Panadol 500mg', brandName: 'Panadol', category: 'Analgesics & Antipyretics', barcode: '890100100102', manufacturer: 'Haleon Health', unitOfMeasure: 'Tablet', purchasePrice: 2.10, maxStock: 1000, storage: 'OTC Counter B-2', classification: 'otc', rxReq: 0 },
    'MED-METF': { medicineName: 'Glucophage 850mg', brandName: 'Glucophage', category: 'Endocrine & Diabetes', barcode: '890100100103', manufacturer: 'Merck Serono', unitOfMeasure: 'Tablet', purchasePrice: 8.80, maxStock: 500, storage: 'Shelf C-1', classification: 'prescription_only', rxReq: 1 },
    'MED-LISI': { medicineName: 'Zestril 10mg', brandName: 'Zestril', category: 'Cardiovascular', barcode: '890100100104', manufacturer: 'AstraZeneca', unitOfMeasure: 'Tablet', purchasePrice: 10.45, maxStock: 400, storage: 'Shelf C-3', classification: 'prescription_only', rxReq: 1 },
    'MED-AZIT': { medicineName: 'Zithromax 250mg', brandName: 'Zithromax', category: 'Antibiotics', barcode: '890100100105', manufacturer: 'Pfizer Labs', unitOfMeasure: 'Tablet', purchasePrice: 11.50, maxStock: 300, storage: 'Shelf A-4', classification: 'prescription_only', rxReq: 1 },
    'MED-SALB': { medicineName: 'Ventolin HFA 100mcg', brandName: 'Ventolin', category: 'Respiratory', barcode: '890100100106', manufacturer: 'GSK Pharma', unitOfMeasure: 'Inhaler', purchasePrice: 15.40, maxStock: 150, storage: 'Shelf D-1', classification: 'prescription_only', rxReq: 1 },
  };
  for (const [mCode, meta] of Object.entries(medEnrichment)) {
    const catRow = await queryOne<{ id: number }>('SELECT id FROM medicine_categories WHERE name = ?', [meta.category]);
    await execute(
      `UPDATE medicines SET
        medicine_name = COALESCE(medicine_name, ?),
        brand_name = COALESCE(brand_name, ?),
        category_id = COALESCE(category_id, ?),
        category = CASE WHEN category IS NULL OR category = 'General' THEN ? ELSE category END,
        barcode = COALESCE(barcode, ?),
        manufacturer = COALESCE(manufacturer, ?),
        unit_of_measure = CASE WHEN unit_of_measure IS NULL OR unit_of_measure = 'Tablet' THEN ? ELSE unit_of_measure END,
        purchase_price = CASE WHEN purchase_price = 0 THEN ? ELSE purchase_price END,
        max_stock_level = CASE WHEN max_stock_level = 500 THEN ? ELSE max_stock_level END,
        supplier_id = COALESCE(supplier_id, ?),
        storage_location = CASE WHEN storage_location = 'Dispensary Shelf A' THEN ? ELSE storage_location END,
        classification = ?,
        prescription_required = ?
       WHERE code = ?`,
      [
        meta.medicineName,
        meta.brandName,
        catRow?.id ?? null,
        meta.category,
        meta.barcode,
        meta.manufacturer,
        meta.unitOfMeasure,
        meta.purchasePrice,
        meta.maxStock,
        primarySup?.id ?? null,
        meta.storage,
        meta.classification,
        meta.rxReq,
        mCode,
      ]
    );
  }
  await execute(
    `UPDATE prescriptions SET
      prescription_number = COALESCE(prescription_number, 'RX-26-' || substr('000000' || id, -6, 6)),
      expiry_date = COALESCE(expiry_date, date(created_at, '+30 days'))
     WHERE prescription_number IS NULL`
  ).catch(async () => {
    // MySQL-compatible fallback
    const missingRx = await query<{ id: number }>('SELECT id FROM prescriptions WHERE prescription_number IS NULL');
    for (const r of missingRx) {
      await execute('UPDATE prescriptions SET prescription_number = ? WHERE id = ?', [
        `RX-26-${String(r.id).padStart(6, '0')}`,
        r.id,
      ]);
    }
  });

  await syncLegacyInventoryToThreeTier(allowDemoSeed);
}

async function syncLegacyInventoryToThreeTier(allowDemoSeed: boolean) {
  // 1. Ensure multi-store locations exist
  const locSeeds: Array<[string, string, string, string]> = [
    ['main_store', 'Main Central Store', 'warehouse', 'Central Warehouse'],
    ['dispensary', 'Pharmacy Dispensary', 'pharmacy', 'Pharmacy'],
    ['lab', 'Clinical Laboratory', 'clinical_dept', 'Laboratory'],
    ['ward', 'Inpatient Ward', 'clinical_dept', 'Inpatient Ward'],
    ['nursing', 'Nursing & Triage Station', 'clinical_dept', 'Nursing / OPD'],
    ['dental', 'Dental Unit', 'clinical_dept', 'Dental'],
    ['emg', 'Emergency & Trauma Bay', 'clinical_dept', 'Emergency'],
  ];
  for (const [code, name, lType, dept] of locSeeds) {
    const exists = await queryOne('SELECT id FROM inventory_locations WHERE code = ?', [code]);
    if (!exists) {
      await execute(
        'INSERT INTO inventory_locations (code, name, location_type, department_name, active) VALUES (?, ?, ?, ?, 1)',
        [code, name, lType, dept]
      );
    }
  }

  // 2. Ensure every medicines row has a paired store_items row (prevents orphan medicines)
  const orphanMeds = await query<{
    id: number;
    code: string;
    medicine_name: string | null;
    generic_name: string;
    strength: string;
    form: string;
    unit_of_measure: string | null;
    reorder_level: number;
    purchase_price: number;
    unit_price: number;
    stock_qty: number;
    batch_number: string | null;
    expiry_date: string | null;
  }>(
    `SELECT m.* FROM medicines m
     LEFT JOIN store_items si ON si.medicine_id = m.id
     WHERE si.id IS NULL`
  );
  for (const m of orphanMeds) {
    const itemName = m.medicine_name
      ? `${m.medicine_name} (${m.generic_name} ${m.strength || ''})`.trim()
      : `${m.generic_name} ${m.strength || ''}`.trim();
    const existingByCode = await queryOne<{ id: number }>('SELECT id FROM store_items WHERE code = ?', [m.code]);
    let sId = existingByCode?.id;
    if (sId) {
      await execute('UPDATE store_items SET medicine_id = COALESCE(medicine_id, ?) WHERE id = ?', [m.id, sId]);
    } else {
      const ins = await execute(
        'INSERT INTO store_items (code, name, category, unit, medicine_id, reorder_level, unit_cost, selling_price, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
        [
          m.code,
          itemName,
          'medicine',
          m.unit_of_measure || m.form || 'Unit',
          m.id,
          Number(m.reorder_level || 20),
          Number(m.purchase_price || Number(m.unit_price || 0) * 0.55),
          Number(m.unit_price || 0),
        ]
      );
      sId = ins.insertId;
    }
    if (sId && Number(m.stock_qty || 0) > 0) {
      const hasBatches = await queryOne('SELECT id FROM stock_batches WHERE item_id = ? LIMIT 1', [sId]);
      if (!hasBatches) {
        await execute(
          `INSERT INTO stock_batches (item_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
           VALUES (?, 'dispensary', ?, ?, ?, ?, ?, ?, 'active')`,
          [
            sId,
            m.batch_number || `INIT-${m.code}`,
            m.expiry_date || '2028-12-31',
            Number(m.stock_qty),
            Number(m.stock_qty),
            Number(m.purchase_price || Number(m.unit_price || 0) * 0.55),
            Number(m.unit_price || 0),
          ]
        );
      }
    }
  }

  // 3. Backfill Tier 1 (inventory_item_masters) & Tier 2 (inventory_brand_skus + inventory_uom_conversions) for all store_items
  const allStoreItems = await query<{
    id: number;
    code: string;
    name: string;
    category: string;
    unit: string;
    medicine_id: number | null;
    reorder_level: number;
    unit_cost: number;
    selling_price: number;
    active: number;
    generic_name: string | null;
    brand_name: string | null;
    manufacturer: string | null;
    barcode: string | null;
    strength: string | null;
    form: string | null;
    classification: string | null;
    med_unit_price: number | null;
    med_purchase_price: number | null;
  }>(
    `SELECT si.*, m.generic_name, m.brand_name, m.manufacturer, m.barcode, m.strength, m.form,
            m.classification, m.unit_price AS med_unit_price, m.purchase_price AS med_purchase_price
     FROM store_items si
     LEFT JOIN medicines m ON m.id = si.medicine_id
     ORDER BY si.id ASC`
  );

  for (const si of allStoreItems) {
    const existingBrand = await queryOne<{ id: number; master_id: number }>(
      'SELECT id, master_id FROM inventory_brand_skus WHERE store_item_id = ? OR sku_code = ?',
      [si.id, si.code]
    );
    let brandId = existingBrand?.id;
    let masterId = existingBrand?.master_id;

    if (!brandId) {
      const isMed = si.category === 'medicine' || Boolean(si.medicine_id);
      const genName = isMed
        ? `${si.generic_name || si.name}${si.strength ? ` ${si.strength}` : ''}`.trim()
        : si.name;
      const formSpec = isMed ? si.form || si.unit || 'Tablet' : si.unit || 'Unit';
      const itemType = isMed ? 'medicine' : 'non_medicine';
      const subCat = isMed
        ? si.classification === 'otc'
          ? 'otc'
          : si.classification === 'controlled'
            ? 'controlled'
            : 'prescription'
        : si.category === 'reagent'
          ? 'reagent'
          : 'consumable';

      const matchedMaster = await queryOne<{ id: number }>(
        'SELECT id FROM inventory_item_masters WHERE LOWER(generic_name) = LOWER(?) AND item_type = ? AND LOWER(dosage_form_or_spec) = LOWER(?) LIMIT 1',
        [genName, itemType, formSpec]
      );
      if (matchedMaster) {
        masterId = matchedMaster.id;
      } else {
        const masterCode = `MST-${si.code}`.slice(0, 32);
        const dupMaster = await queryOne<{ id: number }>('SELECT id FROM inventory_item_masters WHERE master_code = ?', [masterCode]);
        if (dupMaster) {
          masterId = dupMaster.id;
        } else {
          const mRes = await execute(
            `INSERT INTO inventory_item_masters (master_code, generic_name, item_type, sub_category, dosage_form_or_spec, strength, base_uom, reorder_level, requires_expiry, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              masterCode,
              genName,
              itemType,
              subCat,
              formSpec,
              si.strength || null,
              si.unit || formSpec,
              Number(si.reorder_level || 20),
              isMed || si.category === 'reagent' ? 1 : 0,
              si.active ?? 1,
            ]
          );
          masterId = mRes.insertId;
        }
      }

      const brandLabel = si.brand_name || (isMed ? si.name : 'Standard / Clinic Brand');
      const defCost = Number(si.med_purchase_price || si.unit_cost || 0);
      const defSell = Number(si.med_unit_price || si.selling_price || 0);

      const bIns = await execute(
        `INSERT INTO inventory_brand_skus (master_id, sku_code, brand_name, manufacturer, barcode, store_item_id, medicine_id, default_unit_cost, default_selling_price, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          masterId,
          si.code,
          brandLabel,
          si.manufacturer || null,
          si.barcode || null,
          si.id,
          si.medicine_id || null,
          defCost,
          defSell,
          si.active ?? 1,
        ]
      );
      brandId = bIns.insertId;
    }

    // Ensure UoM conversions exist for this brand
    const uomCount = await queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM inventory_uom_conversions WHERE brand_sku_id = ?', [brandId]);
    if (Number(uomCount?.cnt || 0) === 0) {
      const baseUnit = si.unit || 'Unit';
      await execute(
        'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, 1, 0, 1)',
        [brandId, baseUnit]
      );
      if (['Tablet', 'Capsule'].includes(baseUnit)) {
        await execute(
          'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, 10, 0, 0)',
          [brandId, 'Strip (10s)']
        );
        await execute(
          'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, 100, 1, 0)',
          [brandId, 'Box (100s)']
        );
      } else if (baseUnit === 'Box') {
        await execute(
          'INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, ?, 10, 1, 0)',
          [brandId, 'Carton (10 Boxes)']
        );
      }
    }

    // Backfill stock_batches brand_sku_id, unit_selling_price, and initial_qty
    const defSell = Number(si.med_unit_price || si.selling_price || 0);
    await execute(
      `UPDATE stock_batches
       SET brand_sku_id = COALESCE(brand_sku_id, ?),
           unit_selling_price = CASE WHEN COALESCE(unit_selling_price, 0) = 0 THEN ? ELSE unit_selling_price END,
           initial_qty = CASE WHEN COALESCE(initial_qty, 0) = 0 THEN qty_on_hand ELSE initial_qty END
       WHERE item_id = ?`,
      [brandId, defSell, si.id]
    );
  }

  // 4. Demo multi-brand Amoxicillin & non-expiry consumable + sample departmental consumption (idempotent)
  if (allowDemoSeed) {
    const amox2Exists = await queryOne<{ id: number }>('SELECT id FROM medicines WHERE code = ?', ['MED-AMOX-TRM']);
    if (!amox2Exists) {
      const amoxMaster = await queryOne<{ id: number }>(
        "SELECT id FROM inventory_item_masters WHERE LOWER(generic_name) LIKE 'amoxicillin 500mg%' LIMIT 1"
      );
      const abxCat = await queryOne<{ id: number }>("SELECT id FROM medicine_categories WHERE name = 'Antibiotics'");
      const sup2 = await queryOne<{ id: number }>("SELECT id FROM suppliers WHERE code = 'SUP-002'");
      const expFar = new Date(Date.now() + 260 * 86400000).toISOString().slice(0, 10);
      const expMid = new Date(Date.now() + 140 * 86400000).toISOString().slice(0, 10);

      const m2 = await execute(
        `INSERT INTO medicines (
          code, medicine_name, generic_name, brand_name, category_id, category, strength, form,
          barcode, manufacturer, unit_of_measure, purchase_price, unit_price, stock_qty,
          reorder_level, max_stock_level, supplier_id, storage_location, classification,
          prescription_required, active, status, batch_number, expiry_date
        ) VALUES ('MED-AMOX-TRM', 'Trimox 500mg', 'Amoxicillin', 'Trimox', ?, 'Antibiotics', '500mg', 'Capsule',
                  '890100100199', 'Teva Pharmaceuticals', 'Capsule', 5.40, 10.50, 45, 25, 500, ?, 'Shelf A-2', 'prescription_only', 1, 1, 'active', 'BCH-TRM-801', ?)`,
        [abxCat?.id ?? null, sup2?.id ?? null, expFar]
      );
      const si2 = await execute(
        "INSERT INTO store_items (code, name, category, unit, medicine_id, reorder_level, unit_cost, selling_price, active) VALUES ('MED-AMOX-TRM', 'Trimox 500mg (Amoxicillin)', 'medicine', 'Capsule', ?, 25, 5.40, 10.50, 1)",
        [m2.insertId]
      );
      let mId = amoxMaster?.id;
      if (!mId) {
        const mIns = await execute(
          "INSERT INTO inventory_item_masters (master_code, generic_name, item_type, sub_category, dosage_form_or_spec, strength, base_uom, reorder_level, requires_expiry, active) VALUES ('MST-AMOX-500', 'Amoxicillin 500mg', 'medicine', 'prescription', 'Capsule', '500mg', 'Capsule', 25, 1, 1)"
        );
        mId = mIns.insertId;
      }
      const b2 = await execute(
        `INSERT INTO inventory_brand_skus (master_id, sku_code, brand_name, manufacturer, barcode, store_item_id, medicine_id, default_unit_cost, default_selling_price, active)
         VALUES (?, 'MED-AMOX-TRM', 'Trimox', 'Teva Pharmaceuticals', '890100100199', ?, ?, 5.40, 10.50, 1)`,
        [mId, si2.insertId, m2.insertId]
      );
      await execute(
        "INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, 'Capsule', 1, 0, 1), (?, 'Strip (10s)', 10, 0, 0), (?, 'Box (100s)', 100, 1, 0)",
        [b2.insertId, b2.insertId, b2.insertId]
      );
      await execute(
        `INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
         VALUES (?, ?, 'dispensary', 'BCH-TRM-801', ?, 45, 45, 5.40, 10.50, 'active')`,
        [si2.insertId, b2.insertId, expFar]
      );
      await execute(
        `INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
         VALUES (?, ?, 'main_store', 'BCH-TRM-MS2', ?, 200, 200, 5.10, 10.50, 'active')`,
        [si2.insertId, b2.insertId, expFar]
      );

      // Also add a newer higher-priced batch of Amoxil 500mg so batch-level independent pricing is immediately testable
      const amox1Si = await queryOne<{ id: number }>('SELECT id FROM store_items WHERE code = ?', ['MED-AMOX']);
      const amox1Br = await queryOne<{ id: number }>('SELECT id FROM inventory_brand_skus WHERE sku_code = ?', ['MED-AMOX']);
      if (amox1Si && amox1Br) {
        await execute(
          `INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
           VALUES (?, ?, 'dispensary', 'BCH-AMX-NEW', ?, 60, 60, 7.60, 14.00, 'active')`,
          [amox1Si.id, amox1Br.id, expMid]
        );
      }
    }

    const cottonExists = await queryOne<{ id: number }>('SELECT id FROM store_items WHERE code = ?', ['CON-COTTON']);
    if (!cottonExists) {
      const mRes = await execute(
        "INSERT INTO inventory_item_masters (master_code, generic_name, item_type, sub_category, dosage_form_or_spec, base_uom, reorder_level, requires_expiry, active) VALUES ('MST-CON-COTTON', 'Absorbent Surgical Cotton Roll (500g)', 'non_medicine', 'consumable', '500g Roll', 'Roll', 15, 0, 1)"
      );
      const siRes = await execute(
        "INSERT INTO store_items (code, name, category, unit, reorder_level, unit_cost, selling_price, active) VALUES ('CON-COTTON', 'Absorbent Surgical Cotton Roll (500g)', 'consumable', 'Roll', 15, 3.20, 0, 1)"
      );
      const bRes = await execute(
        "INSERT INTO inventory_brand_skus (master_id, sku_code, brand_name, manufacturer, store_item_id, default_unit_cost, default_selling_price, active) VALUES (?, 'CON-COTTON', 'MediSoft Care', 'MediSoft Medical Supplies', ?, 3.20, 0, 1)",
        [mRes.insertId, siRes.insertId]
      );
      await execute(
        "INSERT INTO inventory_uom_conversions (brand_sku_id, uom_name, conversion_to_base, is_purchase_default, is_dispense_default) VALUES (?, 'Roll', 1, 0, 1), (?, 'Bale (12 Rolls)', 12, 1, 0)",
        [bRes.insertId, bRes.insertId]
      );
      await execute(
        `INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
         VALUES (?, ?, 'main_store', 'LOT-CTN-401', NULL, 48, 48, 3.20, 0, 'active')`,
        [siRes.insertId, bRes.insertId]
      );
      const nursingBatch = await execute(
        `INSERT INTO stock_batches (item_id, brand_sku_id, location, batch_number, expiry_date, initial_qty, qty_on_hand, unit_cost, unit_selling_price, status)
         VALUES (?, ?, 'nursing', 'LOT-CTN-401', NULL, 12, 9, 3.20, 0, 'active')`,
        [siRes.insertId, bRes.insertId]
      );
      const nurUser = await queryOne<{ id: number }>("SELECT id FROM users WHERE email = 'nur@clinic360.local'");
      if (nurUser) {
        await execute(
          `INSERT INTO department_consumptions (consumption_number, location_code, item_id, batch_id, quantity, unit_cost, total_cost, consumed_by, department_note)
           VALUES ('CON-26-000010', 'nursing', ?, ?, 3, 3.20, 9.60, ?, 'OPD dressing & triage wound care station')`,
          [siRes.insertId, nursingBatch.insertId, nurUser.id]
        );
      }
    }

    // Backfill prescription_items.master_id where missing
    await execute(
      `UPDATE prescription_items
       SET master_id = (SELECT master_id FROM inventory_brand_skus WHERE medicine_id = prescription_items.medicine_id LIMIT 1)
       WHERE master_id IS NULL`
    );
  }
}

async function seedInitialData() {
  const existingBranch = await queryOne<{ id: number }>('SELECT id FROM branches LIMIT 1');
  if (existingBranch) {
    await ensureExtraPermissionsAndSeeds();
    return;
  }

  await execute('INSERT INTO branches (code, name, address, phone) VALUES (?, ?, ?, ?)', [
    'MAIN', 'Clinic360 Central Medical Center', '420 Bole Medhanialem Ave, Suite 100', '+1 (555) 234-8900'
  ]);

  const departments = [
    ['OPD', 'Outpatient Department'],
    ['TRIAGE', 'Triage & Nursing'],
    ['LAB', 'Clinical Laboratory'],
    ['IMG', 'Diagnostic Imaging'],
    ['PHA', 'Dispensary Pharmacy'],
    ['FIN', 'Cashier & Finance'],
    ['ADM', 'Administration'],
  ];
  for (const [code, name] of departments) {
    await execute('INSERT INTO departments (branch_id, code, name) VALUES (1, ?, ?)', [code, name]);
  }

  const roles = [
    ['ADM', 'System Administrator', 'Users, roles, settings, master data, backups. No clinical or financial entry by default'],
    ['MGR', 'Medical Director / Manager', 'Read all dashboards and reports, approve high-value actions'],
    ['REC', 'Receptionist', 'Patient registration, appointments, queue'],
    ['CSH', 'Cashier', 'Collect payments, issue receipts, refunds (with approval), shift closing'],
    ['NUR', 'Triage / OPD Nurse', 'Vitals, triage, OPD nursing notes, injections and dressings'],
    ['DOC', 'Doctor', 'Consultation, orders, prescriptions, admission, discharge'],
    ['WRD', 'Ward Nurse', 'Inpatient nursing care, medication administration, bed management'],
    ['LAB', 'Laboratory Technician', 'Sample handling, test results, lab stock requests'],
    ['IMG', 'Imaging Technician', 'X-ray, ultrasound and other scans, image reports'],
    ['PHA', 'Pharmacist', 'Dispense, drug stock in dispensary, drug returns'],
    ['STO', 'Store Keeper', 'Main store, receiving, issuing, stock counts, purchase requests'],
    ['ACC', 'Accountant / Finance', 'Ledgers, expenses, receivables, payables, financial reports, approvals'],
    ['HRO', 'HR Officer', 'Staff records, attendance, leave, payroll, contracts'],
    ['AUD', 'Auditor', 'Read-only access to finance, stock and the audit log'],
  ];
  const roleIdByCode: Record<string, number> = {};
  for (const [code, name, description] of roles) {
    const res = await execute('INSERT INTO roles (code, name, description) VALUES (?, ?, ?)', [code, name, description]);
    roleIdByCode[code] = res.insertId;
  }

  const permissions = [
    ['patient.create', 'Registration', 'Create patient record'],
    ['patient.read', 'Registration', 'View patient demographics'],
    ['patient.clinical.read', 'Clinical', 'View clinical allergies, blood group, and medical notes'],
    ['patient.update', 'Registration', 'Edit patient record'],
    ['patient.merge', 'Registration', 'Merge duplicate patient records'],
    ['queue.manage', 'Queue', 'Issue queue tickets and update queue status'],
    ['appointment.create', 'Appointments', 'Book appointments'],
    ['appointment.read', 'Appointments', 'View appointment schedules'],
    ['appointment.update', 'Appointments', 'Reschedule, cancel, check-in appointments'],
    ['vitals.create', 'Triage', 'Record patient vitals and triage category'],
    ['vitals.read', 'Triage', 'View patient vitals'],
    ['visit.create', 'OPD', 'Start OPD visit'],
    ['visit.read', 'OPD', 'View OPD visits and consultation notes'],
    ['visit.update', 'OPD', 'Edit open consultation notes and diagnosis'],
    ['visit.close', 'OPD', 'Close and lock visit'],
    ['visit.reopen', 'OPD', 'Approve reopening a closed visit'],
    ['order.lab.create', 'OPD', 'Order laboratory tests'],
    ['prescription.create', 'OPD', 'Prescribe medications'],
    ['lab.order.read', 'Laboratory', 'View lab worklist'],
    ['lab.sample.collect', 'Laboratory', 'Collect lab sample'],
    ['lab.result.enter', 'Laboratory', 'Enter lab test results'],
    ['lab.result.verify', 'Laboratory', 'Verify and release lab results'],
    ['pharmacy.prescription.read', 'Pharmacy', 'View prescription queue'],
    ['pharmacy.dispense', 'Pharmacy', 'Dispense paid prescriptions'],
    ['billing.invoice.create', 'Cashier', 'Create patient invoices'],
    ['billing.invoice.read', 'Cashier', 'View invoices and payment status'],
    ['billing.payment.create', 'Cashier', 'Collect payments and issue receipts'],
    ['billing.shift.manage', 'Cashier', 'Open and close own cashier shift'],
    ['billing.approval.request', 'Cashier', 'Request discount, waiver, or void/refund'],
    ['billing.approval.decide', 'Finance', 'Approve or reject discount, refund, or void requests'],
    ['finance.report.view', 'Finance', 'View financial reconciliation and revenue reports'],
    ['admin.user.manage', 'Administration', 'Create, update, and deactivate user accounts'],
    ['admin.role.manage', 'Administration', 'View and manage role permission matrix'],
    ['audit.read', 'Audit', 'View tamper-evident audit logs'],
  ];
  const permIdByCode: Record<string, number> = {};
  for (const [code, module, description] of permissions) {
    const res = await execute('INSERT INTO permissions (code, module, description) VALUES (?, ?, ?)', [code, module, description]);
    permIdByCode[code] = res.insertId;
  }

  const roleMatrix: Record<string, string[]> = {
    ADM: ['patient.read', 'patient.merge', 'admin.user.manage', 'admin.role.manage', 'audit.read'],
    MGR: [
      'patient.read', 'patient.clinical.read', 'appointment.read', 'vitals.read', 'visit.read', 'visit.reopen',
      'lab.order.read', 'pharmacy.prescription.read', 'billing.invoice.read', 'billing.approval.decide',
      'finance.report.view', 'admin.role.manage', 'audit.read'
    ],
    REC: [
      'patient.create', 'patient.read', 'patient.update', 'queue.manage',
      'appointment.create', 'appointment.read', 'appointment.update', 'visit.create'
    ],
    CSH: [
      'patient.read', 'billing.invoice.create', 'billing.invoice.read', 'billing.payment.create',
      'billing.shift.manage', 'billing.approval.request'
    ],
    NUR: [
      'patient.read', 'patient.clinical.read', 'queue.manage', 'appointment.read', 'appointment.update',
      'vitals.create', 'vitals.read', 'visit.read', 'visit.create', 'lab.order.read'
    ],
    DOC: [
      'patient.read', 'patient.clinical.read', 'patient.update', 'appointment.read', 'appointment.update',
      'vitals.create', 'vitals.read', 'visit.create', 'visit.read', 'visit.update', 'visit.close',
      'order.lab.create', 'prescription.create', 'lab.order.read', 'pharmacy.prescription.read'
    ],
    WRD: ['patient.read', 'patient.clinical.read', 'vitals.create', 'vitals.read', 'visit.read', 'lab.order.read'],
    LAB: ['patient.read', 'lab.order.read', 'lab.sample.collect', 'lab.result.enter', 'lab.result.verify', 'visit.read'],
    IMG: ['patient.read', 'visit.read'],
    PHA: ['patient.read', 'patient.clinical.read', 'pharmacy.prescription.read', 'pharmacy.dispense', 'visit.read'],
    STO: ['pharmacy.prescription.read'],
    ACC: ['billing.invoice.read', 'billing.approval.decide', 'finance.report.view'],
    HRO: [],
    AUD: [
      'patient.read', 'appointment.read', 'vitals.read', 'visit.read', 'lab.order.read',
      'pharmacy.prescription.read', 'billing.invoice.read', 'finance.report.view', 'audit.read'
    ],
  };

  for (const [roleCode, permCodes] of Object.entries(roleMatrix)) {
    const rId = roleIdByCode[roleCode];
    for (const pCode of permCodes) {
      const pId = permIdByCode[pCode];
      if (rId && pId) {
        const scope = roleCode === 'CSH' ? 'own' : 'all';
        await execute('INSERT INTO role_permissions (role_id, permission_id, scope) VALUES (?, ?, ?)', [rId, pId, scope]);
      }
    }
  }

  await execute('INSERT INTO sequences (seq_key, prefix, current_value) VALUES (?, ?, ?)', ['MRN', 'C360-', 100]);
  await execute('INSERT INTO sequences (seq_key, prefix, current_value) VALUES (?, ?, ?)', ['VISIT', 'VIS-26-', 100]);
  await execute('INSERT INTO sequences (seq_key, prefix, current_value) VALUES (?, ?, ?)', ['INV', 'INV-26-', 100]);
  await execute('INSERT INTO sequences (seq_key, prefix, current_value) VALUES (?, ?, ?)', ['RCP', 'RCP-26-', 100]);
  await execute('INSERT INTO sequences (seq_key, prefix, current_value) VALUES (?, ?, ?)', ['TICKET', 'Q-', 10]);
  await execute('INSERT INTO sequences (seq_key, prefix, current_value) VALUES (?, ?, ?)', ['ADM', 'ADM-26-', 10]);

  const allowDemoSeed = process.env.NODE_ENV !== 'production' || process.env.SEED_DEMO === 'true';
  const demoPasswordHash = await bcrypt.hash(allowDemoSeed ? 'Clinic360!' : crypto.randomBytes(24).toString('hex'), 10);

  const demoUsers: Array<{ name: string; email: string; role: string; specialty?: string }> = allowDemoSeed
    ? [
        { name: 'Dr. Elena Vance', email: 'doc@clinic360.local', role: 'DOC', specialty: 'Internal Medicine' },
        { name: 'Dr. Samuel Bekele', email: 'doc2@clinic360.local', role: 'DOC', specialty: 'Pediatrics & Family Care' },
        { name: 'Maya Lin', email: 'rec@clinic360.local', role: 'REC' },
        { name: 'Clara Ortiz, RN', email: 'nur@clinic360.local', role: 'NUR' },
        { name: 'David Kim', email: 'csh@clinic360.local', role: 'CSH' },
        { name: 'Tariq Hassan', email: 'lab@clinic360.local', role: 'LAB' },
        { name: 'Nadia Patel, PharmD', email: 'pha@clinic360.local', role: 'PHA' },
        { name: 'Arthur Pendelton', email: 'acc@clinic360.local', role: 'ACC' },
        { name: 'Dr. Marcus Thorne', email: 'mgr@clinic360.local', role: 'MGR', specialty: 'Medical Director' },
        { name: 'Hannah Brooks', email: 'adm@clinic360.local', role: 'ADM' },
        { name: 'Victor Alvarez', email: 'aud@clinic360.local', role: 'AUD' },
      ]
    : [
        {
          name: process.env.BOOTSTRAP_ADMIN_NAME || 'System Administrator',
          email: (process.env.BOOTSTRAP_ADMIN_EMAIL || 'admin@clinic360.local').toLowerCase(),
          role: 'ADM',
        },
      ];

  const userIds: Record<string, number> = {};
  for (const u of demoUsers) {
    const res = await execute(
      'INSERT INTO users (branch_id, full_name, email, password_hash, specialty, must_change_password) VALUES (1, ?, ?, ?, ?, ?)',
      [u.name, u.email, demoPasswordHash, u.specialty ?? null, allowDemoSeed ? 0 : 1]
    );
    userIds[u.email] = res.insertId;
    await execute('INSERT INTO user_roles (user_id, role_id, branch_id) VALUES (?, ?, 1)', [
      res.insertId,
      roleIdByCode[u.role],
    ]);
  }
  if (!allowDemoSeed) {
    await ensureExtraPermissionsAndSeeds();
    return;
  }

  const services = [
    ['REG-CARD', 'New Patient Registration Card', 'registration', 15.00],
    ['OPD-CONS', 'General Outpatient Consultation', 'consultation', 45.00],
    ['OPD-SPEC', 'Specialist Consultation', 'consultation', 75.00],
    ['OPD-FU', 'Follow-up Consultation', 'consultation', 25.00],
    ['NUR-INJ', 'Intramuscular Injection & Dressing', 'procedure', 18.00],
    ['NUR-NEB', 'Nebulization Therapy', 'procedure', 22.00],
    ['IMG-XRAY', 'Chest X-Ray (PA & Lateral)', 'imaging', 65.00],
    ['IMG-US', 'Abdominal Ultrasound', 'imaging', 90.00],
  ];
  for (const [code, name, cat, price] of services) {
    await execute('INSERT INTO services (code, name, category, unit_price) VALUES (?, ?, ?, ?)', [code, name, cat, price]);
  }

  const labTests = [
    ['LAB-CBC', 'Complete Blood Count (CBC)', 'Whole Blood (EDTA)', '10^9/L', '4.0 - 11.0 WBC', 32.00, 45],
    ['LAB-BMP', 'Basic Metabolic Panel (BMP)', 'Serum', 'mmol/L', '3.9 - 5.5 Glucose', 44.00, 60],
    ['LAB-HBA1C', 'Hemoglobin A1c', 'Whole Blood', '%', '4.0 - 5.6', 38.00, 90],
    ['LAB-UA', 'Urinalysis Complete', 'Urine', 'Qualitative', 'Negative Nitrite/Leuk', 18.00, 30],
    ['LAB-LFT', 'Liver Function Panel (LFT)', 'Serum', 'U/L', '7 - 56 ALT', 52.00, 75],
  ];
  for (const [code, name, sample, unit, ref, price, tat] of labTests) {
    await execute(
      'INSERT INTO lab_tests (code, name, sample_type, unit, reference_range, price, turnaround_mins) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [code, name, sample, unit, ref, price, tat]
    );
  }

  const medicines = [
    ['MED-AMOX', 'Amoxicillin', '500mg', 'Capsule', 12.50, 240, 40, 'BCH-2604A', '2027-08-30'],
    ['MED-PARA', 'Paracetamol (Acetaminophen)', '500mg', 'Tablet', 4.50, 520, 100, 'BCH-2602C', '2027-11-15'],
    ['MED-METF', 'Metformin HCl', '850mg', 'Tablet', 16.00, 185, 50, 'BCH-2601K', '2027-05-20'],
    ['MED-LISI', 'Lisinopril', '10mg', 'Tablet', 19.00, 140, 30, 'BCH-2603M', '2027-09-12'],
    ['MED-AZIT', 'Azithromycin', '250mg', 'Tablet', 22.00, 34, 40, 'BCH-2511R', '2027-01-30'],
    ['MED-SALB', 'Salbutamol Inhaler', '100mcg', 'Inhaler', 28.00, 48, 15, 'BCH-2605P', '2028-02-28'],
  ];
  for (const [code, gen, str, form, price, stock, reorder, batch, exp] of medicines) {
    await execute(
      'INSERT INTO medicines (code, generic_name, strength, form, unit_price, stock_qty, reorder_level, batch_number, expiry_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [code, gen, str, form, price, stock, reorder, batch, exp]
    );
  }

  const patients = [
    ['C360-000096', 'Amira', 'Kassahun', 'Female', '1989-04-12', '+1-555-0142', 'amira.k@example.com', '142 Oakwood Ln', 'Dawit Kassahun', '+1-555-0199', 'O+', 'Penicillin (rash)', 'self-pay', null, null],
    ['C360-000097', 'Marcus', 'Sterling', 'Male', '1974-09-28', '+1-555-0188', 'm.sterling@example.com', '88 Maple Terrace', 'Claire Sterling', '+1-555-0189', 'A+', 'None known', 'insurance', 'Aetna Health Plan', 'AET-884920'],
    ['C360-000098', 'Sofia', 'Mendoza', 'Female', '1995-02-05', '+1-555-0163', 'sofia.m@example.com', '310 Pine Street', 'Carlos Mendoza', '+1-555-0164', 'B+', 'Sulfa drugs', 'self-pay', null, null],
    ['C360-000099', 'Liam', 'OConnor', 'Male', '2018-11-14', '+1-555-0171', null, '54 Cedar Court', 'Fiona OConnor', '+1-555-0172', 'O-', 'None known', 'credit', 'Global Care NGO', 'GC-2026-14'],
    ['C360-000100', 'Evelyn', 'Chen', 'Female', '1963-07-19', '+1-555-0155', 'echen@example.com', '719 Birch Blvd', 'Alan Chen', '+1-555-0156', 'AB+', 'Aspirin (bronchospasm)', 'insurance', 'BlueCross Shield', 'BC-992104'],
  ];
  const patientIds: number[] = [];
  for (const p of patients) {
    const res = await execute(
      `INSERT INTO patients (mrn, first_name, last_name, sex, date_of_birth, phone, email, address, next_of_kin_name, next_of_kin_phone, blood_group, allergies, patient_type, payer_name, insurance_number, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [...p, userIds['rec@clinic360.local']]
    );
    patientIds.push(res.insertId);
  }

  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

  const appts = [
    [patientIds[0], userIds['doc@clinic360.local'], today, '09:00', '09:30', 'consultation', 'Persistent cough and low-grade fever', 'checked_in'],
    [patientIds[1], userIds['doc@clinic360.local'], today, '09:30', '10:00', 'follow-up', 'Hypertension & HbA1c lab review', 'checked_in'],
    [patientIds[2], userIds['doc@clinic360.local'], today, '10:30', '11:00', 'consultation', 'Acute migraine episodes', 'scheduled'],
    [patientIds[3], userIds['doc2@clinic360.local'], today, '11:00', '11:30', 'checkup', 'Pediatric annual wellness & asthma check', 'scheduled'],
    [patientIds[4], userIds['doc@clinic360.local'], tomorrow, '09:00', '09:30', 'follow-up', 'Post-discharge cardiology follow-up', 'scheduled'],
  ];
  for (const a of appts) {
    await execute(
      `INSERT INTO appointments (patient_id, doctor_id, appointment_date, start_time, end_time, visit_type, reason, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [...a, userIds['rec@clinic360.local']]
    );
  }

  const shiftRes = await execute(
    'INSERT INTO cashier_shifts (cashier_id, opening_float, expected_cash, status) VALUES (?, 200.00, 245.00, ?)',
    [userIds['csh@clinic360.local'], 'open']
  );

  const v1 = await execute(
    `INSERT INTO visits (visit_number, patient_id, doctor_id, visit_type, specialty, workflow_stage, triage_priority, chief_complaint, history_notes, exam_notes, diagnosis_code, diagnosis_text, treatment_plan, status, created_by)
     VALUES (?, ?, ?, 'scheduled', 'Internal Medicine', 'awaiting_diagnostics', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'VIS-26-000099', patientIds[0], userIds['doc@clinic360.local'], 'urgent',
      'Productive cough x 4 days, mild dyspnea',
      'Non-smoker, fever 38.4C at home. Allergic to Penicillin.',
      'Scattered rhonchi right lower zone, alert and oriented.',
      'J20.9', 'Acute Bronchitis', 'Order CBC, Chest X-Ray, dispense Azithromycin (avoid beta-lactams due to Penicillin allergy).',
      'in_consultation', userIds['nur@clinic360.local']
    ]
  );

  await execute(
    `INSERT INTO vitals (visit_id, patient_id, bp_systolic, bp_diastolic, temperature, pulse, respiratory_rate, spo2, weight_kg, height_cm, bmi, early_warning_flag, notes, recorded_by)
     VALUES (?, ?, 128, 82, 38.6, 98, 22, 91, 64.0, 165.0, 23.5, 1, 'SpO2 91% on room air - flagged for urgent review', ?)`,
    [v1.insertId, patientIds[0], userIds['nur@clinic360.local']]
  );

  const v2 = await execute(
    `INSERT INTO visits (visit_number, patient_id, doctor_id, visit_type, specialty, workflow_stage, triage_priority, chief_complaint, status, created_by)
     VALUES (?, ?, ?, 'scheduled', 'Internal Medicine', 'ready_for_doctor', ?, ?, ?, ?)`,
    ['VIS-26-000100', patientIds[1], userIds['doc@clinic360.local'], 'routine', 'BP check and metabolic lab follow-up', 'triage', userIds['rec@clinic360.local']]
  );

  await execute(
    `INSERT INTO vitals (visit_id, patient_id, bp_systolic, bp_diastolic, temperature, pulse, respiratory_rate, spo2, weight_kg, height_cm, bmi, blood_glucose, early_warning_flag, recorded_by)
     VALUES (?, ?, 138, 88, 36.7, 74, 16, 98, 84.5, 178.0, 26.7, 118.0, 0, ?)`,
    [v2.insertId, patientIds[1], userIds['nur@clinic360.local']]
  );

  await execute(
    'INSERT INTO queue_tickets (ticket_number, department, patient_id, visit_id, priority, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['Q-000008', 'OPD', patientIds[0], v1.insertId, 'urgent', 'in_service', userIds['rec@clinic360.local']]
  );
  await execute(
    'INSERT INTO queue_tickets (ticket_number, department, patient_id, visit_id, priority, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['Q-000009', 'OPD', patientIds[1], v2.insertId, 'routine', 'waiting', userIds['rec@clinic360.local']]
  );
  await execute(
    'INSERT INTO queue_tickets (ticket_number, department, patient_id, priority, status, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    ['Q-000010', 'LAB', patientIds[0], 'urgent', 'waiting', userIds['rec@clinic360.local']]
  );

  const inv1 = await execute(
    `INSERT INTO invoices (invoice_number, patient_id, visit_id, payer_type, subtotal, discount_amount, total_amount, paid_amount, status, created_by)
     VALUES (?, ?, ?, 'self-pay', 45.00, 0.00, 45.00, 45.00, 'paid', ?)`,
    ['INV-26-000099', patientIds[0], v1.insertId, userIds['csh@clinic360.local']]
  );
  await execute('UPDATE visits SET consultation_invoice_id = ? WHERE id = ?', [inv1.insertId, v1.insertId]);
  await execute(
    'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, 45.00, 45.00)',
    [inv1.insertId, 'OPD-CONS', 'General Outpatient Consultation', 'consultation']
  );

  const pay1 = await execute(
    `INSERT INTO payments (invoice_id, patient_id, shift_id, amount, payment_method, reference_number, created_by)
     VALUES (?, ?, ?, 45.00, 'cash', 'CSH-9901', ?)`,
    [inv1.insertId, patientIds[0], shiftRes.insertId, userIds['csh@clinic360.local']]
  );
  await execute(
    `INSERT INTO receipts (receipt_number, payment_id, invoice_id, patient_id, amount, payment_method, issued_by)
     VALUES (?, ?, ?, ?, 45.00, 'cash', ?)`,
    ['RCP-26-000099', pay1.insertId, inv1.insertId, patientIds[0], userIds['csh@clinic360.local']]
  );

  const inv2 = await execute(
    `INSERT INTO invoices (invoice_number, patient_id, visit_id, payer_type, subtotal, discount_amount, total_amount, paid_amount, status, created_by)
     VALUES (?, ?, ?, 'self-pay', 54.00, 0.00, 54.00, 0.00, 'unpaid', ?)`,
    ['INV-26-000100', patientIds[0], v1.insertId, userIds['doc@clinic360.local']]
  );
  await execute(
    'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, 32.00, 32.00)',
    [inv2.insertId, 'LAB-CBC', 'Complete Blood Count (CBC)', 'lab']
  );
  await execute(
    'INSERT INTO invoice_items (invoice_id, service_code, description, category, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, 1, 22.00, 22.00)',
    [inv2.insertId, 'MED-AZIT', 'Azithromycin 250mg Tablet', 'pharmacy']
  );

  const cbcRow = await queryOne<{ id: number }>('SELECT id FROM lab_tests WHERE code = ?', ['LAB-CBC']);
  const azitRow = await queryOne<{ id: number }>('SELECT id FROM medicines WHERE code = ?', ['MED-AZIT']);
  if (cbcRow) {
    await execute(
      'INSERT INTO lab_orders (visit_id, patient_id, test_id, invoice_id, ordered_by, status) VALUES (?, ?, ?, ?, ?, ?)',
      [v1.insertId, patientIds[0], cbcRow.id, inv2.insertId, userIds['doc@clinic360.local'], 'ordered']
    );
  }
  if (azitRow) {
    const rx = await execute(
      'INSERT INTO prescriptions (visit_id, patient_id, doctor_id, invoice_id, status, notes) VALUES (?, ?, ?, ?, ?, ?)',
      [v1.insertId, patientIds[0], userIds['doc@clinic360.local'], inv2.insertId, 'pending', 'Patient allergic to Penicillin; macrolide selected']
    );
    await execute(
      'INSERT INTO prescription_items (prescription_id, medicine_id, dosage, frequency, duration_days, quantity, instructions) VALUES (?, ?, ?, ?, 5, 1, ?)',
      [rx.insertId, azitRow.id, '500mg day 1 then 250mg', 'Once daily', 'Take with or without food']
    );
  }

  await execute(
    `INSERT INTO approval_requests (request_type, entity_type, entity_id, requested_amount, reason, status, requested_by)
     VALUES ('discount', 'invoice', ?, 10.00, 'Senior citizen courtesy waiver requested at desk', 'pending', ?)`,
    [inv2.insertId, userIds['csh@clinic360.local']]
  );

  const genesisOccurredAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const genesisAfterJson = JSON.stringify({ roles: 14, users: demoUsers.length });
  const genesisPayload = JSON.stringify({
    occurredAt: genesisOccurredAt,
    userId: userIds['adm@clinic360.local'],
    userName: 'Hannah Brooks',
    roleAtTime: 'ADM',
    action: 'system.bootstrap',
    entityType: 'system',
    entityId: 'clinic360',
    patientId: null,
    beforeJson: null,
    afterJson: genesisAfterJson,
    reason: 'Initial Clinic360 database seed',
    ipAddress: '127.0.0.1',
    userAgent: '',
    branchId: 1,
    prevHash: 'GENESIS',
  });
  const rowHash = crypto.createHash('sha256').update(genesisPayload).digest('hex');
  await execute(
    `INSERT INTO audit_logs (occurred_at, user_id, user_name, role_at_time, action, entity_type, entity_id, after_json, reason, ip_address, user_agent, branch_id, prev_hash, row_hash)
     VALUES (?, ?, 'Hannah Brooks', 'ADM', 'system.bootstrap', 'system', 'clinic360', ?, 'Initial Clinic360 database seed', '127.0.0.1', '', 1, 'GENESIS', ?)`,
    [genesisOccurredAt, userIds['adm@clinic360.local'], genesisAfterJson, rowHash]
  );

  await ensureExtraPermissionsAndSeeds();
}

async function initMysqlSchema(pool: mysql.Pool) {
  const schemaPath = path.resolve(process.cwd(), 'server', 'schema.mysql.sql');
  if (!fs.existsSync(schemaPath)) return;
  const raw = fs.readFileSync(schemaPath, 'utf8');
  const cleaned = raw
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  const statements = cleaned
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const [rows] = (await pool.query("SHOW TABLES LIKE 'branches'")) as unknown as [Array<Record<string, unknown>>, unknown];
  if (rows.length === 0) {
    for (const stmt of statements) {
      await pool.query(stmt);
    }
    return;
  }
  // Ensure any new tables exist on pre-existing MySQL schemas
  for (const stmt of statements) {
    if (/^CREATE TABLE IF NOT EXISTS/i.test(stmt)) {
      await pool.query(stmt);
    }
  }
}

export function getDbConfigSummary() {
  return {
    dialect: activeDialect,
    dbClientMode: process.env.DB_CLIENT || 'auto',
    mysqlConfigured: Boolean(
      process.env.MYSQL_URL ||
        (process.env.MYSQL_HOST && process.env.MYSQL_USER && process.env.MYSQL_DATABASE && process.env.MYSQL_PASSWORD !== 'change_me')
    ),
    mysqlHost: process.env.MYSQL_HOST || '127.0.0.1',
    mysqlPort: Number(process.env.MYSQL_PORT || 3306),
    mysqlDatabase: process.env.MYSQL_DATABASE || 'clinic360',
    sslEnabled: process.env.MYSQL_SSL === 'true',
  };
}

export async function initDatabase(): Promise<{ dialect: DbDialect }> {
  const mode = (process.env.DB_CLIENT || 'auto').toLowerCase();
  const mysqlUrl = process.env.MYSQL_URL?.trim();
  const host = process.env.MYSQL_HOST;
  const user = process.env.MYSQL_USER;
  const password = process.env.MYSQL_PASSWORD;
  const database = process.env.MYSQL_DATABASE;
  const port = Number(process.env.MYSQL_PORT || 3306);
  const useSsl = process.env.MYSQL_SSL === 'true';

  const shouldTryMysql =
    mode !== 'sqlite' &&
    (Boolean(mysqlUrl) ||
      (Boolean(host && user && database) && (mode === 'mysql' || password !== 'change_me')));

  if (shouldTryMysql) {
    try {
      mysqlPool = mysqlUrl
        ? mysql.createPool({
            uri: mysqlUrl,
            waitForConnections: true,
            connectionLimit: 10,
            dateStrings: true,
            ssl: useSsl ? { rejectUnauthorized: false } : undefined,
          })
        : mysql.createPool({
            host,
            port,
            user,
            password,
            database,
            waitForConnections: true,
            connectionLimit: 10,
            dateStrings: true,
            ssl: useSsl ? { rejectUnauthorized: false } : undefined,
          });
      await mysqlPool.query('SELECT 1');
      activeDialect = 'mysql';
      await initMysqlSchema(mysqlPool);
      console.log(`[Clinic360] Connected to MySQL 8 (${mysqlUrl ? 'MYSQL_URL' : `${host}:${port}/${database}`})`);
      await seedInitialData();
      return { dialect: 'mysql' };
    } catch (err) {
      if (mode === 'mysql') {
        throw err;
      }
      console.warn('[Clinic360] MySQL connection unavailable, falling back to embedded SQLite:', (err as Error).message);
      mysqlPool = null;
    }
  }

  const dbPath = process.env.SQLITE_PATH
    ? path.resolve(process.env.SQLITE_PATH)
    : path.resolve(process.cwd(), 'clinic360.db');
  sqliteDb = new Database(dbPath);
  activeDialect = 'sqlite';
  await initSqliteSchema(sqliteDb);
  await seedInitialData();
  console.log(`[Clinic360] Database ready (${activeDialect} at ${dbPath})`);
  return { dialect: 'sqlite' };
}
