-- Clinic360 MySQL 8.0+ Relational Database Schema
-- Charset: utf8mb4, Engine: InnoDB, Money: DECIMAL(12,2)

CREATE TABLE IF NOT EXISTS branches (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(20) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  address VARCHAR(255),
  phone VARCHAR(40),
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS departments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  code VARCHAR(20) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(40) NOT NULL DEFAULT 'clinical',
  head_name VARCHAR(140) NULL,
  description VARCHAR(255) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (branch_id) REFERENCES branches(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS roles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(10) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  description VARCHAR(255),
  system_role TINYINT(1) NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS permissions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(80) NOT NULL UNIQUE,
  module VARCHAR(60) NOT NULL,
  description VARCHAR(255)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id INT NOT NULL,
  permission_id INT NOT NULL,
  scope ENUM('own','department','branch','all') NOT NULL DEFAULT 'all',
  PRIMARY KEY (role_id, permission_id),
  FOREIGN KEY (role_id) REFERENCES roles(id),
  FOREIGN KEY (permission_id) REFERENCES permissions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  department_id INT NULL,
  employee_id INT NULL,
  username VARCHAR(80) NULL UNIQUE,
  full_name VARCHAR(140) NOT NULL,
  email VARCHAR(160) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  specialty VARCHAR(120) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  status ENUM('active','inactive','locked') NOT NULL DEFAULT 'active',
  exception_approved TINYINT(1) NOT NULL DEFAULT 0,
  must_change_password TINYINT(1) NOT NULL DEFAULT 0,
  two_fa_enabled TINYINT(1) NOT NULL DEFAULT 0,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  last_login_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_users_employee_id (employee_id),
  FOREIGN KEY (branch_id) REFERENCES branches(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS user_roles (
  user_id INT NOT NULL,
  role_id INT NOT NULL,
  branch_id INT NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, role_id, branch_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (role_id) REFERENCES roles(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sequences (
  seq_key VARCHAR(40) PRIMARY KEY,
  prefix VARCHAR(20) NOT NULL,
  current_value INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS patients (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  mrn VARCHAR(32) NOT NULL UNIQUE,
  first_name VARCHAR(80) NOT NULL,
  last_name VARCHAR(80) NOT NULL,
  sex ENUM('Male','Female','Other') NOT NULL,
  date_of_birth DATE NOT NULL,
  phone VARCHAR(40) NOT NULL,
  email VARCHAR(160) NULL,
  address VARCHAR(255) NULL,
  next_of_kin_name VARCHAR(140) NULL,
  next_of_kin_phone VARCHAR(40) NULL,
  blood_group VARCHAR(8) NULL,
  allergies TEXT NULL,
  chronic_conditions TEXT NULL,
  patient_type ENUM('self-pay','insurance','credit','exempt') NOT NULL DEFAULT 'self-pay',
  payer_name VARCHAR(140) NULL,
  insurance_number VARCHAR(80) NULL,
  national_id VARCHAR(80) NULL,
  dob_estimated TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('active','merged','inactive') NOT NULL DEFAULT 'active',
  merged_into_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  updated_by INT NULL,
  INDEX idx_patients_name (last_name, first_name),
  INDEX idx_patients_phone (phone),
  INDEX idx_patients_mrn (mrn)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS queue_tickets (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  ticket_number VARCHAR(24) NOT NULL,
  department ENUM('OPD','TRIAGE','LAB','IMG','PHA','CSH') NOT NULL DEFAULT 'OPD',
  patient_id INT NOT NULL,
  visit_id INT NULL,
  priority ENUM('emergency','urgent','routine') NOT NULL DEFAULT 'routine',
  status ENUM('waiting','called','in_service','completed','skipped') NOT NULL DEFAULT 'waiting',
  notes VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INT NULL,
  called_at DATETIME NULL,
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS appointments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  patient_id INT NOT NULL,
  doctor_id INT NOT NULL,
  department_id INT NULL,
  appointment_date DATE NOT NULL,
  start_time VARCHAR(10) NOT NULL,
  end_time VARCHAR(10) NOT NULL,
  visit_type ENUM('consultation','follow-up','procedure','checkup') NOT NULL DEFAULT 'consultation',
  reason VARCHAR(255) NULL,
  status ENUM('scheduled','checked_in','completed','cancelled','no_show') NOT NULL DEFAULT 'scheduled',
  notes TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_appt_doc_date (doctor_id, appointment_date),
  FOREIGN KEY (patient_id) REFERENCES patients(id),
  FOREIGN KEY (doctor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS visits (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  visit_number VARCHAR(32) NOT NULL UNIQUE,
  patient_id INT NOT NULL,
  doctor_id INT NULL,
  appointment_id INT NULL,
  clinic_room_id INT NULL,
  visit_type VARCHAR(30) NOT NULL DEFAULT 'walk_in',
  specialty VARCHAR(80) NULL,
  consultation_invoice_id INT NULL,
  workflow_stage ENUM('awaiting_payment','paid_awaiting_vitals','ready_for_doctor','in_consultation','awaiting_diagnostics','results_ready','awaiting_pharmacy','completed') NOT NULL DEFAULT 'paid_awaiting_vitals',
  triage_priority ENUM('emergency','urgent','routine') NOT NULL DEFAULT 'routine',
  chief_complaint TEXT NULL,
  history_notes TEXT NULL,
  exam_notes TEXT NULL,
  diagnosis_code VARCHAR(20) NULL,
  diagnosis_text TEXT NULL,
  treatment_plan TEXT NULL,
  clinical_goals TEXT NULL,
  follow_up_date DATE NULL,
  note_status ENUM('draft','signed') NOT NULL DEFAULT 'draft',
  signed_by INT NULL,
  signed_at DATETIME NULL,
  status ENUM('triage','in_consultation','awaiting_results','closed') NOT NULL DEFAULT 'triage',
  closed_at DATETIME NULL,
  closed_by INT NULL,
  reopen_reason VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS vitals (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NULL,
  admission_id INT NULL,
  patient_id INT NOT NULL,
  bp_systolic INT NULL,
  bp_diastolic INT NULL,
  temperature DECIMAL(4,1) NULL,
  pulse INT NULL,
  respiratory_rate INT NULL,
  spo2 INT NULL,
  weight_kg DECIMAL(5,2) NULL,
  height_cm DECIMAL(5,1) NULL,
  bmi DECIMAL(4,1) NULL,
  blood_glucose DECIMAL(5,1) NULL,
  early_warning_flag TINYINT(1) NOT NULL DEFAULT 0,
  notes VARCHAR(255) NULL,
  corrected_of_id INT NULL,
  correction_reason VARCHAR(255) NULL,
  recorded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  recorded_by INT NOT NULL,
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS services (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  category ENUM('consultation','registration','lab','imaging','procedure','pharmacy','bed') NOT NULL,
  unit_price DECIMAL(12,2) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS lab_tests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  sample_type VARCHAR(60) NOT NULL,
  unit VARCHAR(40) NULL,
  reference_range VARCHAR(120) NULL,
  price DECIMAL(12,2) NOT NULL,
  turnaround_mins INT NOT NULL DEFAULT 60,
  analyte_template_json TEXT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS imaging_catalog (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  modality ENUM('X-Ray','Ultrasound','ECG','CT','Echo') NOT NULL,
  body_region VARCHAR(80) NOT NULL,
  price DECIMAL(12,2) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS medicines (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  medicine_name VARCHAR(160) NULL,
  generic_name VARCHAR(160) NOT NULL,
  brand_name VARCHAR(160) NULL,
  category_id INT NULL,
  category VARCHAR(80) NOT NULL DEFAULT 'General',
  barcode VARCHAR(80) NULL,
  manufacturer VARCHAR(140) NULL,
  strength VARCHAR(60) NOT NULL,
  form VARCHAR(40) NOT NULL,
  unit_of_measure VARCHAR(40) NOT NULL DEFAULT 'Tablet',
  purchase_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  unit_price DECIMAL(12,2) NOT NULL,
  stock_qty INT NOT NULL DEFAULT 0,
  reorder_level INT NOT NULL DEFAULT 20,
  max_stock_level INT NOT NULL DEFAULT 500,
  batch_number VARCHAR(60) NOT NULL,
  expiry_date DATE NOT NULL,
  supplier_id INT NULL,
  storage_location VARCHAR(80) NOT NULL DEFAULT 'Dispensary Shelf A',
  classification ENUM('otc','prescription_only','controlled') NOT NULL DEFAULT 'prescription_only',
  prescription_required TINYINT(1) NOT NULL DEFAULT 1,
  active TINYINT(1) NOT NULL DEFAULT 1,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  updated_at DATETIME NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS cashier_shifts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  cashier_id INT NOT NULL,
  opening_float DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  expected_cash DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  counted_cash DECIMAL(12,2) NULL,
  variance DECIMAL(12,2) NULL,
  status ENUM('open','closed','reconciled') NOT NULL DEFAULT 'open',
  opened_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME NULL,
  reconciled_by INT NULL,
  notes VARCHAR(255) NULL,
  FOREIGN KEY (cashier_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS invoices (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  invoice_number VARCHAR(32) NOT NULL UNIQUE,
  patient_id INT NULL,
  visit_id INT NULL,
  customer_name VARCHAR(140) NULL,
  customer_phone VARCHAR(40) NULL,
  source_type VARCHAR(40) NULL,
  payer_type ENUM('self-pay','insurance','credit','exempt') NOT NULL DEFAULT 'self-pay',
  payer_name VARCHAR(140) NULL,
  subtotal DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  status VARCHAR(30) NOT NULL DEFAULT 'unpaid',
  notes VARCHAR(255) NULL,
  admission_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS invoice_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  invoice_id INT NOT NULL,
  service_code VARCHAR(32) NULL,
  description VARCHAR(200) NOT NULL,
  category VARCHAR(40) NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  unit_price DECIMAL(12,2) NOT NULL,
  line_total DECIMAL(12,2) NOT NULL,
  FOREIGN KEY (invoice_id) REFERENCES invoices(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  branch_id INT NOT NULL DEFAULT 1,
  invoice_id INT NOT NULL,
  patient_id INT NULL,
  shift_id INT NULL,
  amount DECIMAL(12,2) NOT NULL,
  payment_method ENUM('cash','card','mobile_money','bank_transfer') NOT NULL DEFAULT 'cash',
  reference_number VARCHAR(80) NULL,
  status ENUM('completed','refunded') NOT NULL DEFAULT 'completed',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by INT NOT NULL,
  FOREIGN KEY (invoice_id) REFERENCES invoices(id),
  FOREIGN KEY (shift_id) REFERENCES cashier_shifts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS receipts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  receipt_number VARCHAR(32) NOT NULL UNIQUE,
  payment_id INT NOT NULL,
  invoice_id INT NOT NULL,
  patient_id INT NULL,
  amount DECIMAL(12,2) NOT NULL,
  payment_method VARCHAR(40) NOT NULL,
  reprint_count INT NOT NULL DEFAULT 0,
  issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  issued_by INT NOT NULL,
  FOREIGN KEY (payment_id) REFERENCES payments(id),
  FOREIGN KEY (invoice_id) REFERENCES invoices(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS approval_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  request_type VARCHAR(40) NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_id INT NOT NULL,
  requested_amount DECIMAL(12,2) NULL,
  reason VARCHAR(255) NOT NULL,
  status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  requested_by INT NOT NULL,
  decided_by INT NULL,
  decision_note VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at DATETIME NULL,
  FOREIGN KEY (requested_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS lab_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NULL,
  admission_id INT NULL,
  patient_id INT NOT NULL,
  test_id INT NOT NULL,
  invoice_id INT NULL,
  ordered_by INT NOT NULL,
  urgency ENUM('routine','urgent','STAT') NOT NULL DEFAULT 'routine',
  sample_barcode VARCHAR(40) NULL,
  collected_by INT NULL,
  collected_at DATETIME NULL,
  result_value VARCHAR(160) NULL,
  previous_result_value VARCHAR(160) NULL,
  abnormal_flag ENUM('normal','high','low','critical') NULL,
  result_notes VARCHAR(255) NULL,
  panel_results_json TEXT NULL,
  rejection_reason VARCHAR(255) NULL,
  amend_reason VARCHAR(255) NULL,
  status ENUM('ordered','collected','resulted','verified','rejected','amended','cancelled') NOT NULL DEFAULT 'ordered',
  entered_by INT NULL,
  verified_by INT NULL,
  critical_ack_by INT NULL,
  critical_ack_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  verified_at DATETIME NULL,
  FOREIGN KEY (visit_id) REFERENCES visits(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id),
  FOREIGN KEY (test_id) REFERENCES lab_tests(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS imaging_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NULL,
  admission_id INT NULL,
  patient_id INT NOT NULL,
  catalog_id INT NOT NULL,
  invoice_id INT NULL,
  ordered_by INT NOT NULL,
  urgency ENUM('routine','urgent','STAT') NOT NULL DEFAULT 'routine',
  clinical_question VARCHAR(255) NULL,
  pregnancy_checked TINYINT(1) NOT NULL DEFAULT 0,
  exam_notes VARCHAR(255) NULL,
  findings TEXT NULL,
  impression TEXT NULL,
  addendum TEXT NULL,
  repeat_reason VARCHAR(255) NULL,
  status ENUM('ordered','scheduled','performed','reported_draft','reported_final','cancelled') NOT NULL DEFAULT 'ordered',
  performed_by INT NULL,
  reported_by INT NULL,
  finalised_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (visit_id) REFERENCES visits(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id),
  FOREIGN KEY (catalog_id) REFERENCES imaging_catalog(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS prescriptions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  prescription_number VARCHAR(32) NULL,
  prescription_type ENUM('OUTPATIENT','INPATIENT','DISCHARGE') NOT NULL DEFAULT 'OUTPATIENT',
  visit_id INT NULL,
  admission_id INT NULL,
  bed_id INT NULL,
  patient_id INT NOT NULL,
  doctor_id INT NOT NULL,
  invoice_id INT NULL,
  status ENUM('awaiting_stock_check','pending_payment','paid_ready_to_dispense','pending','partial','dispensed','cancelled','discontinued') NOT NULL DEFAULT 'awaiting_stock_check',
  allergy_override_reason VARCHAR(255) NULL,
  notes VARCHAR(255) NULL,
  expiry_date DATE NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL,
  dispensed_at DATETIME NULL,
  dispensed_by INT NULL,
  cancelled_at DATETIME NULL,
  cancelled_by INT NULL,
  cancel_reason VARCHAR(255) NULL,
  discontinued_at DATETIME NULL,
  discontinued_by INT NULL,
  discontinue_reason VARCHAR(255) NULL,
  FOREIGN KEY (visit_id) REFERENCES visits(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS prescription_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  prescription_id INT NOT NULL,
  medicine_id INT NOT NULL,
  dosage VARCHAR(80) NOT NULL,
  route VARCHAR(40) NULL,
  frequency VARCHAR(80) NOT NULL,
  duration_days INT NOT NULL DEFAULT 5,
  quantity INT NOT NULL,
  selected_qty INT NULL,
  pending_billed_qty INT NOT NULL DEFAULT 0,
  dispensed_qty INT NOT NULL DEFAULT 0,
  external_qty INT NOT NULL DEFAULT 0,
  unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  instructions VARCHAR(255) NULL,
  item_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  start_at DATETIME NULL,
  prn_condition VARCHAR(140) NULL,
  stop_review_at DATETIME NULL,
  discontinued_at DATETIME NULL,
  discontinue_reason VARCHAR(255) NULL,
  FOREIGN KEY (prescription_id) REFERENCES prescriptions(id),
  FOREIGN KEY (medicine_id) REFERENCES medicines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS wards (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(20) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  department VARCHAR(60) NOT NULL,
  daily_tariff DECIMAL(12,2) NOT NULL DEFAULT 80.00
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS beds (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ward_id INT NOT NULL,
  room_number VARCHAR(30) NULL,
  bed_number VARCHAR(20) NOT NULL,
  status ENUM('vacant','reserved','occupied','cleaning','out_of_service') NOT NULL DEFAULT 'vacant',
  FOREIGN KEY (ward_id) REFERENCES wards(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS admissions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  admission_number VARCHAR(32) NOT NULL UNIQUE,
  patient_id INT NOT NULL,
  visit_id INT NULL,
  admitting_doctor_id INT NOT NULL,
  attending_doctor_id INT NULL,
  ward_id INT NOT NULL,
  bed_id INT NULL,
  admission_diagnosis VARCHAR(255) NOT NULL,
  acuity_level ENUM('stable','guarded','critical') NOT NULL DEFAULT 'stable',
  deposit_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  bed_days_billed INT NOT NULL DEFAULT 0,
  last_bed_billed_at DATETIME NULL,
  discharge_summary TEXT NULL,
  discharge_condition VARCHAR(80) NULL,
  discharge_instructions TEXT NULL,
  discharge_medications_note TEXT NULL,
  follow_up_date DATE NULL,
  discharge_signed_by INT NULL,
  discharge_signed_at DATETIME NULL,
  discharge_cleared TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('ordered','admitted','discharge_ordered','cleared','discharged') NOT NULL DEFAULT 'ordered',
  admitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  discharged_at DATETIME NULL,
  estimated_total DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  deposit_required DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  estimate_note VARCHAR(255) NULL,
  estimate_set_by INT NULL,
  deposit_rule_id INT NULL,
  deposit_waiver_reason VARCHAR(255) NULL,
  bill_status VARCHAR(20) NOT NULL DEFAULT 'open',
  bill_submitted_by INT NULL,
  bill_submitted_at DATETIME NULL,
  bill_finalized_by INT NULL,
  bill_finalized_at DATETIME NULL,
  bill_total DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  bill_balance_due DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  bill_refund_due DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  bill_refunded_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  bill_refunded_by INT NULL,
  bill_refunded_at DATETIME NULL,
  INDEX idx_admissions_patient_status (patient_id, status),
  FOREIGN KEY (patient_id) REFERENCES patients(id),
  FOREIGN KEY (ward_id) REFERENCES wards(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS medication_administrations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  admission_id INT NOT NULL,
  medication_order_id INT NULL,
  patient_id INT NOT NULL,
  medicine_name VARCHAR(160) NOT NULL,
  dose VARCHAR(80) NOT NULL,
  scheduled_time VARCHAR(40) NOT NULL,
  status ENUM('due','given','withheld','missed') NOT NULL DEFAULT 'due',
  reason_not_given VARCHAR(255) NULL,
  administered_by_name VARCHAR(140) NULL,
  administered_at DATETIME NULL,
  FOREIGN KEY (admission_id) REFERENCES admissions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS inventory_locations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(40) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  location_type VARCHAR(30) NOT NULL DEFAULT 'clinical_dept',
  department_name VARCHAR(120) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS inventory_item_masters (
  id INT AUTO_INCREMENT PRIMARY KEY,
  master_code VARCHAR(32) NOT NULL UNIQUE,
  generic_name VARCHAR(160) NOT NULL,
  item_type ENUM('medicine','non_medicine') NOT NULL DEFAULT 'medicine',
  sub_category VARCHAR(40) NOT NULL DEFAULT 'prescription',
  dosage_form_or_spec VARCHAR(80) NOT NULL DEFAULT 'Unit',
  strength VARCHAR(60) NULL,
  base_uom VARCHAR(40) NOT NULL DEFAULT 'Unit',
  reorder_level INT NOT NULL DEFAULT 25,
  requires_expiry TINYINT(1) NOT NULL DEFAULT 1,
  notes VARCHAR(255) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS store_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  category ENUM('medicine','consumable','reagent') NOT NULL DEFAULT 'medicine',
  unit VARCHAR(40) NOT NULL DEFAULT 'unit',
  medicine_id INT NULL,
  reorder_level INT NOT NULL DEFAULT 25,
  unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  selling_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  active TINYINT(1) NOT NULL DEFAULT 1,
  FOREIGN KEY (medicine_id) REFERENCES medicines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS inventory_brand_skus (
  id INT AUTO_INCREMENT PRIMARY KEY,
  master_id INT NOT NULL,
  sku_code VARCHAR(40) NOT NULL UNIQUE,
  brand_name VARCHAR(140) NOT NULL,
  manufacturer VARCHAR(140) NULL,
  barcode VARCHAR(60) NULL,
  store_item_id INT NULL,
  medicine_id INT NULL,
  default_unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  default_selling_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_inv_brands_master (master_id, store_item_id, medicine_id),
  FOREIGN KEY (master_id) REFERENCES inventory_item_masters(id),
  FOREIGN KEY (store_item_id) REFERENCES store_items(id),
  FOREIGN KEY (medicine_id) REFERENCES medicines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS inventory_uom_conversions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  brand_sku_id INT NOT NULL,
  uom_name VARCHAR(60) NOT NULL,
  conversion_to_base INT NOT NULL DEFAULT 1,
  is_purchase_default TINYINT(1) NOT NULL DEFAULT 0,
  is_dispense_default TINYINT(1) NOT NULL DEFAULT 0,
  FOREIGN KEY (brand_sku_id) REFERENCES inventory_brand_skus(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock_batches (
  id INT AUTO_INCREMENT PRIMARY KEY,
  item_id INT NOT NULL,
  brand_sku_id INT NULL,
  location VARCHAR(40) NOT NULL DEFAULT 'main_store',
  batch_number VARCHAR(60) NOT NULL,
  expiry_date DATE NULL,
  initial_qty INT NOT NULL DEFAULT 0,
  qty_on_hand INT NOT NULL DEFAULT 0,
  unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  unit_selling_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  received_uom VARCHAR(60) NULL,
  uom_qty DECIMAL(12,2) NULL,
  status ENUM('active','blocked_expired','depleted') NOT NULL DEFAULT 'active',
  block_reason VARCHAR(255) NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_batches_fefo (item_id, location, status, expiry_date),
  INDEX idx_batches_brand (brand_sku_id, location, status),
  FOREIGN KEY (item_id) REFERENCES store_items(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS goods_receipts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  grn_number VARCHAR(32) NOT NULL UNIQUE,
  supplier_name VARCHAR(160) NOT NULL,
  invoice_ref VARCHAR(80) NULL,
  total_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  notes VARCHAR(255) NULL,
  received_by INT NOT NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  delivery_date DATE NULL,
  received_date DATE NULL,
  department_name VARCHAR(120) NULL,
  attachment_ref VARCHAR(255) NULL,
  approval_status VARCHAR(20) NOT NULL DEFAULT 'approved',
  approved_by INT NULL,
  approved_at DATETIME NULL,
  rejected_reason VARCHAR(255) NULL,
  destination_location VARCHAR(40) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS grn_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  grn_id INT NOT NULL,
  item_id INT NOT NULL,
  brand_sku_id INT NULL,
  batch_number VARCHAR(60) NOT NULL,
  expiry_date DATE NULL,
  quantity INT NOT NULL,
  unit_cost DECIMAL(12,2) NOT NULL,
  unit_selling_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  received_uom VARCHAR(60) NULL,
  uom_qty DECIMAL(12,2) NULL,
  FOREIGN KEY (grn_id) REFERENCES goods_receipts(id),
  FOREIGN KEY (item_id) REFERENCES store_items(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock_requisitions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  req_number VARCHAR(32) NOT NULL UNIQUE,
  from_location VARCHAR(40) NOT NULL DEFAULT 'main_store',
  to_location VARCHAR(40) NOT NULL DEFAULT 'dispensary',
  status ENUM('pending','issued','rejected','cancelled') NOT NULL DEFAULT 'pending',
  notes VARCHAR(255) NULL,
  requested_by INT NOT NULL,
  issued_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  issued_at DATETIME NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock_requisition_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  requisition_id INT NOT NULL,
  item_id INT NOT NULL,
  brand_sku_id INT NULL,
  requested_qty INT NOT NULL,
  issued_qty INT NOT NULL DEFAULT 0,
  FOREIGN KEY (requisition_id) REFERENCES stock_requisitions(id),
  FOREIGN KEY (item_id) REFERENCES store_items(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock_adjustments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  batch_id INT NOT NULL,
  item_id INT NOT NULL,
  location VARCHAR(40) NOT NULL,
  system_qty INT NOT NULL,
  counted_qty INT NOT NULL,
  unit_cost DECIMAL(12,4) NOT NULL DEFAULT 0,
  reason VARCHAR(255) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  requested_by INT NOT NULL,
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_by INT NULL,
  decided_at DATETIME NULL,
  decision_note VARCHAR(255) NULL,
  journal_entry_id INT NULL,
  count_id INT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS ipd_deposit_rules (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(140) NOT NULL,
  rule_type VARCHAR(10) NOT NULL DEFAULT 'percent',
  value DECIMAL(12,2) NOT NULL,
  description VARCHAR(255) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT NULL,
  updated_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock_counts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  count_number VARCHAR(32) NOT NULL UNIQUE,
  location VARCHAR(40) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'submitted',
  note VARCHAR(255) NULL,
  line_count INT NOT NULL DEFAULT 0,
  variance_count INT NOT NULL DEFAULT 0,
  variance_value DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  counted_by INT NOT NULL,
  counted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_by INT NULL,
  decided_at DATETIME NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock_count_lines (
  id INT AUTO_INCREMENT PRIMARY KEY,
  count_id INT NOT NULL,
  batch_id INT NOT NULL,
  item_id INT NOT NULL,
  system_qty INT NOT NULL,
  counted_qty INT NOT NULL,
  unit_cost DECIMAL(12,4) NOT NULL DEFAULT 0,
  adjustment_id INT NULL,
  INDEX idx_count_lines_count (count_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS department_consumptions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  consumption_number VARCHAR(32) NOT NULL UNIQUE,
  location_code VARCHAR(40) NOT NULL,
  item_id INT NOT NULL,
  batch_id INT NULL,
  quantity INT NOT NULL,
  unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  consumed_by INT NOT NULL,
  department_note VARCHAR(255) NULL,
  consumed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (item_id) REFERENCES store_items(id),
  FOREIGN KEY (batch_id) REFERENCES stock_batches(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS patient_deposits (
  id INT AUTO_INCREMENT PRIMARY KEY,
  deposit_number VARCHAR(32) NOT NULL UNIQUE,
  patient_id INT NOT NULL,
  admission_id INT NULL,
  shift_id INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  remaining_amount DECIMAL(12,2) NOT NULL,
  payment_method ENUM('cash','card','mobile_money','bank_transfer') NOT NULL DEFAULT 'cash',
  reference_number VARCHAR(80) NULL,
  status ENUM('active','applied','refunded') NOT NULL DEFAULT 'active',
  collected_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_deposits_patient (patient_id, status),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS notifications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  target_role VARCHAR(10) NOT NULL,
  target_user_id INT NULL,
  title VARCHAR(140) NOT NULL,
  message VARCHAR(255) NOT NULL,
  severity ENUM('info','warning','critical') NOT NULL DEFAULT 'info',
  entity_type VARCHAR(40) NULL,
  entity_id INT NULL,
  is_read TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_notif_role_read (target_role, is_read),
  INDEX idx_notif_user_read (target_user_id, is_read)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  occurred_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  user_id INT NULL,
  user_name VARCHAR(140) NOT NULL,
  role_at_time VARCHAR(80) NOT NULL,
  action VARCHAR(100) NOT NULL,
  entity_type VARCHAR(60) NOT NULL,
  entity_id VARCHAR(60) NULL,
  patient_id INT NULL,
  before_json TEXT NULL,
  after_json TEXT NULL,
  reason VARCHAR(255) NULL,
  ip_address VARCHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  branch_id INT NOT NULL DEFAULT 1,
  prev_hash VARCHAR(64) NOT NULL,
  row_hash VARCHAR(64) NOT NULL,
  INDEX idx_audit_action (action),
  INDEX idx_audit_patient (patient_id),
  INDEX idx_audit_occurred (occurred_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_visits_patient_status ON visits(patient_id, status);
CREATE INDEX idx_invoices_patient_status ON invoices(patient_id, status);
CREATE INDEX idx_lab_orders_visit_status ON lab_orders(visit_id, status);
CREATE INDEX idx_imaging_orders_visit_status ON imaging_orders(visit_id, status);
CREATE INDEX idx_prescriptions_visit_status ON prescriptions(visit_id, status);
CREATE INDEX idx_payments_invoice_shift ON payments(invoice_id, shift_id);

-- Priority 2: Scheduling Blocks, Nursing Procedures, Imaging Attachments
CREATE TABLE IF NOT EXISTS doctor_blocks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  doctor_id INT NOT NULL,
  block_date DATE NOT NULL,
  start_time VARCHAR(10) NOT NULL,
  end_time VARCHAR(10) NOT NULL,
  block_type ENUM('leave','off_duty','surgery','unavailable') NOT NULL DEFAULT 'unavailable',
  reason VARCHAR(255) NULL,
  source_leave_id INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_doc_blocks_date (doctor_id, block_date),
  FOREIGN KEY (doctor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS nursing_procedures (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NOT NULL,
  patient_id INT NOT NULL,
  service_id INT NOT NULL,
  service_code VARCHAR(32) NOT NULL,
  service_name VARCHAR(160) NOT NULL,
  invoice_id INT NULL,
  ordered_by INT NOT NULL,
  performed_by INT NULL,
  notes VARCHAR(255) NULL,
  status ENUM('ordered','completed') NOT NULL DEFAULT 'ordered',
  performed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (visit_id) REFERENCES visits(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS imaging_attachments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  imaging_order_id INT NOT NULL,
  file_name VARCHAR(160) NOT NULL,
  mime_type VARCHAR(80) NOT NULL,
  data_url MEDIUMTEXT NOT NULL,
  caption VARCHAR(255) NULL,
  uploaded_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (imaging_order_id) REFERENCES imaging_orders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Priority 2: Accounting Double-Entry Ledger, AR Claims, Supplier AP & Expense Vouchers
CREATE TABLE IF NOT EXISTS chart_of_accounts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(20) NOT NULL UNIQUE,
  name VARCHAR(140) NOT NULL,
  account_type ENUM('asset','liability','equity','revenue','expense') NOT NULL,
  normal_balance ENUM('debit','credit') NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS journal_entries (
  id INT AUTO_INCREMENT PRIMARY KEY,
  entry_number VARCHAR(32) NOT NULL UNIQUE,
  entry_date DATE NOT NULL,
  source_type VARCHAR(40) NOT NULL,
  source_id INT NULL,
  description VARCHAR(255) NOT NULL,
  total_debit DECIMAL(12,2) NOT NULL,
  total_credit DECIMAL(12,2) NOT NULL,
  reversal_of_id INT NULL,
  posted_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_je_date_source (entry_date, source_type),
  INDEX idx_je_source_id (source_type, source_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS journal_lines (
  id INT AUTO_INCREMENT PRIMARY KEY,
  entry_id INT NOT NULL,
  account_id INT NOT NULL,
  debit DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  credit DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  memo VARCHAR(255) NULL,
  FOREIGN KEY (entry_id) REFERENCES journal_entries(id),
  FOREIGN KEY (account_id) REFERENCES chart_of_accounts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS supplier_bills (
  id INT AUTO_INCREMENT PRIMARY KEY,
  bill_number VARCHAR(32) NOT NULL UNIQUE,
  grn_id INT NULL,
  supplier_name VARCHAR(160) NOT NULL,
  invoice_ref VARCHAR(80) NULL,
  bill_date DATE NOT NULL,
  due_date DATE NOT NULL,
  total_amount DECIMAL(12,2) NOT NULL,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  status ENUM('open','partial','paid') NOT NULL DEFAULT 'open',
  notes VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS expense_vouchers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  voucher_number VARCHAR(32) NOT NULL UNIQUE,
  expense_date DATE NOT NULL,
  category VARCHAR(80) NOT NULL,
  account_id INT NOT NULL,
  payee_name VARCHAR(160) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  payment_method ENUM('cash','bank_transfer','card','mobile_money') NOT NULL DEFAULT 'bank_transfer',
  description VARCHAR(255) NOT NULL,
  status ENUM('pending','approved','paid','rejected') NOT NULL DEFAULT 'pending',
  requested_by INT NOT NULL,
  approved_by INT NULL,
  paid_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (account_id) REFERENCES chart_of_accounts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS insurance_claims (
  id INT AUTO_INCREMENT PRIMARY KEY,
  claim_number VARCHAR(32) NOT NULL UNIQUE,
  payer_name VARCHAR(140) NOT NULL,
  invoice_id INT NOT NULL,
  patient_id INT NOT NULL,
  billed_amount DECIMAL(12,2) NOT NULL,
  settled_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  status ENUM('submitted','approved','partial','settled','paid','disputed') NOT NULL DEFAULT 'submitted',
  submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  settled_at DATETIME NULL,
  notes VARCHAR(255) NULL,
  FOREIGN KEY (invoice_id) REFERENCES invoices(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Priority 3: HR & Payroll
CREATE TABLE IF NOT EXISTS staff_contracts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL UNIQUE,
  employee_code VARCHAR(32) NOT NULL UNIQUE,
  department_name VARCHAR(100) NOT NULL,
  contract_type ENUM('full_time','part_time','locum') NOT NULL DEFAULT 'full_time',
  base_salary DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  housing_allowance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  licence_number VARCHAR(80) NULL,
  licence_expiry DATE NULL,
  contract_start DATE NOT NULL,
  contract_end DATE NULL,
  status ENUM('active','expired','terminated') NOT NULL DEFAULT 'active',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS leave_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  employee_id INT NULL,
  leave_type VARCHAR(40) NOT NULL DEFAULT 'annual',
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  days_count INT NOT NULL DEFAULT 1,
  reason VARCHAR(255) NOT NULL,
  status ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
  decided_by INT NULL,
  decided_at DATETIME NULL,
  decision_note VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS payroll_runs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  run_number VARCHAR(32) NOT NULL UNIQUE,
  pay_month VARCHAR(10) NOT NULL,
  total_gross DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_deductions DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_net DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  status ENUM('draft','verified','approved','posted','partially_paid','paid','rejected') NOT NULL DEFAULT 'draft',
  journal_entry_id INT NULL,
  payment_journal_entry_id INT NULL,
  created_by INT NOT NULL,
  verified_by INT NULL,
  verified_at DATETIME NULL,
  approved_by INT NULL,
  approved_at DATETIME NULL,
  posted_at DATETIME NULL,
  paid_by INT NULL,
  paid_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS payroll_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  payroll_run_id INT NOT NULL,
  user_id INT NULL,
  employee_id INT NULL,
  staff_name VARCHAR(140) NOT NULL,
  role_code VARCHAR(16) NOT NULL,
  base_salary DECIMAL(12,2) NOT NULL,
  allowances DECIMAL(12,2) NOT NULL,
  taxable_allowances DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  overtime_pay DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  bonus_earnings DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  pension_employee DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  pension_employer DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paye_tax DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  other_deductions DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  tax_deduction DECIMAL(12,2) NOT NULL,
  net_pay DECIMAL(12,2) NOT NULL,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  payment_status VARCHAR(24) NOT NULL DEFAULT 'unpaid',
  payment_method VARCHAR(32) NULL,
  payment_ref VARCHAR(80) NULL,
  paid_at DATETIME NULL,
  FOREIGN KEY (payroll_run_id) REFERENCES payroll_runs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS system_settings (
  setting_key VARCHAR(80) PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti VARCHAR(80) PRIMARY KEY,
  expires_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS auth_2fa_challenges (
  id VARCHAR(64) PRIMARY KEY,
  user_id INT NOT NULL,
  email VARCHAR(160) NOT NULL,
  code VARCHAR(12) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  token_hash VARCHAR(128) NOT NULL UNIQUE,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS break_glass_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  patient_id INT NOT NULL,
  reason VARCHAR(255) NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_by INT NULL,
  reviewed_at DATETIME NULL,
  review_outcome VARCHAR(20) NULL,
  review_note VARCHAR(255) NULL,
  INDEX idx_bg_user_pat (user_id, patient_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS patient_payer_history (
  id INT AUTO_INCREMENT PRIMARY KEY,
  patient_id INT NOT NULL,
  from_type VARCHAR(30) NOT NULL,
  to_type VARCHAR(30) NOT NULL,
  payer_name VARCHAR(140) NULL,
  reason VARCHAR(255) NOT NULL,
  valid_to DATE NULL,
  changed_by INT NOT NULL,
  approved_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS payment_gate_bypasses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NOT NULL,
  patient_id INT NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_id INT NOT NULL,
  set_by INT NOT NULL,
  reason VARCHAR(255) NOT NULL,
  follow_up_status ENUM('pending_billing','credit','waived','paid') NOT NULL DEFAULT 'pending_billing',
  resolved_by INT NULL,
  resolution_note VARCHAR(255) NULL,
  resolved_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS credit_notes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  credit_note_number VARCHAR(32) NOT NULL UNIQUE,
  original_payment_id INT NULL,
  receipt_id INT NULL,
  invoice_id INT NOT NULL,
  patient_id INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  payment_method VARCHAR(40) NOT NULL,
  shift_id INT NULL,
  journal_entry_id INT NULL,
  reason VARCHAR(255) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (invoice_id) REFERENCES invoices(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS accounting_periods (
  id INT AUTO_INCREMENT PRIMARY KEY,
  period_code VARCHAR(20) NOT NULL UNIQUE,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status ENUM('open','closed') NOT NULL DEFAULT 'open',
  closed_by INT NULL,
  closed_at DATETIME NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock_movements (
  id INT AUTO_INCREMENT PRIMARY KEY,
  item_id INT NOT NULL,
  batch_id INT NULL,
  location VARCHAR(30) NOT NULL,
  movement_type ENUM('grn','issue','dispense','expiry_writeoff','adjustment','return') NOT NULL,
  quantity_change INT NOT NULL,
  unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  reference_type VARCHAR(40) NULL,
  reference_id INT NULL,
  journal_entry_id INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (item_id) REFERENCES store_items(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS medication_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  admission_id INT NOT NULL,
  patient_id INT NOT NULL,
  medicine_id INT NULL,
  medicine_name VARCHAR(160) NOT NULL,
  dose VARCHAR(80) NOT NULL,
  route VARCHAR(40) NOT NULL DEFAULT 'Oral',
  frequency VARCHAR(40) NOT NULL DEFAULT 'BID',
  prn TINYINT(1) NOT NULL DEFAULT 0,
  prn_condition VARCHAR(140) NULL,
  start_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  stop_at DATETIME NULL,
  stop_review_at DATETIME NULL,
  prescription_id INT NULL,
  ordered_by INT NOT NULL,
  status ENUM('active','stopped','completed') NOT NULL DEFAULT 'active',
  discontinue_reason VARCHAR(255) NULL,
  discontinued_by INT NULL,
  discontinued_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (admission_id) REFERENCES admissions(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS ward_rounds (
  id INT AUTO_INCREMENT PRIMARY KEY,
  admission_id INT NOT NULL,
  patient_id INT NOT NULL,
  doctor_id INT NOT NULL,
  bed_id INT NULL,
  round_type VARCHAR(40) NOT NULL DEFAULT 'daily_round',
  condition_status VARCHAR(60) NULL,
  clinical_goals TEXT NULL,
  discharge_readiness VARCHAR(60) NULL,
  transfer_recommendation VARCHAR(140) NULL,
  note_status ENUM('draft','signed') NOT NULL DEFAULT 'signed',
  signed_by INT NULL,
  signed_at DATETIME NULL,
  subjective TEXT NULL,
  objective TEXT NULL,
  assessment TEXT NOT NULL,
  plan TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (admission_id) REFERENCES admissions(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS nursing_notes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  admission_id INT NOT NULL,
  patient_id INT NOT NULL,
  nurse_id INT NOT NULL,
  note_type VARCHAR(40) NOT NULL DEFAULT 'Shift Note',
  note TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (admission_id) REFERENCES admissions(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS tax_brackets (
  id INT AUTO_INCREMENT PRIMARY KEY,
  lower_bound DECIMAL(12,2) NOT NULL,
  upper_bound DECIMAL(12,2) NULL,
  rate DECIMAL(6,4) NOT NULL,
  deduction DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  active TINYINT(1) NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE INDEX idx_invoices_patient ON invoices(patient_id, status);
CREATE INDEX idx_visits_patient ON visits(patient_id, workflow_stage);
CREATE INDEX idx_audit_user ON audit_logs(user_id);
CREATE INDEX idx_queue_dept_status ON queue_tickets(department, status);

CREATE TABLE IF NOT EXISTS hr_employees (
  id INT AUTO_INCREMENT PRIMARY KEY,
  employee_number VARCHAR(32) NOT NULL UNIQUE,
  user_id INT NULL UNIQUE,
  full_name VARCHAR(160) NOT NULL,
  gender VARCHAR(20) NOT NULL DEFAULT 'unspecified',
  phone VARCHAR(40) NULL,
  email VARCHAR(160) NULL,
  address VARCHAR(255) NULL,
  emergency_contact_name VARCHAR(140) NULL,
  emergency_contact_phone VARCHAR(40) NULL,
  department_name VARCHAR(100) NOT NULL,
  job_position VARCHAR(120) NOT NULL DEFAULT 'Staff',
  employment_type VARCHAR(30) NOT NULL DEFAULT 'full_time',
  hire_date DATE NOT NULL,
  contract_start DATE NOT NULL,
  contract_end DATE NULL,
  basic_salary DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  housing_allowance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  licence_number VARCHAR(80) NULL,
  licence_expiry DATE NULL,
  status ENUM('active','inactive','resigned','terminated') NOT NULL DEFAULT 'active',
  terminated_at DATE NULL,
  termination_reason VARCHAR(255) NULL,
  access_review_required TINYINT(1) NOT NULL DEFAULT 0,
  access_reviewed_at DATETIME NULL,
  access_reviewed_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS hr_employee_documents (
  id INT AUTO_INCREMENT PRIMARY KEY,
  employee_id INT NOT NULL,
  doc_type VARCHAR(40) NOT NULL DEFAULT 'contract',
  title VARCHAR(160) NOT NULL,
  file_ref VARCHAR(255) NULL,
  expiry_date DATE NULL,
  notes VARCHAR(255) NULL,
  uploaded_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS hr_attendance (
  id INT AUTO_INCREMENT PRIMARY KEY,
  employee_id INT NOT NULL,
  user_id INT NULL,
  attendance_date DATE NOT NULL,
  check_in VARCHAR(10) NULL,
  check_out VARCHAR(10) NULL,
  hours_worked DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  status ENUM('present','late','early_departure','absent','on_leave') NOT NULL DEFAULT 'present',
  late_minutes INT NOT NULL DEFAULT 0,
  early_leave_minutes INT NOT NULL DEFAULT 0,
  notes VARCHAR(255) NULL,
  recorded_by INT NOT NULL,
  updated_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_hr_att_emp_date (employee_id, attendance_date),
  FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS hr_leave_types (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  annual_allowance_days INT NOT NULL DEFAULT 0,
  paid TINYINT(1) NOT NULL DEFAULT 1,
  description VARCHAR(255) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS hr_overtime (
  id INT AUTO_INCREMENT PRIMARY KEY,
  employee_id INT NOT NULL,
  user_id INT NULL,
  overtime_date DATE NOT NULL,
  hours DECIMAL(6,2) NOT NULL,
  day_type ENUM('regular','weekend','holiday') NOT NULL DEFAULT 'regular',
  rate_multiplier DECIMAL(4,2) NOT NULL DEFAULT 1.50,
  hourly_rate_snapshot DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  computed_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  reason VARCHAR(255) NOT NULL,
  status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  decided_by INT NULL,
  decided_at DATETIME NULL,
  decision_note VARCHAR(255) NULL,
  payroll_run_id INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS hr_adjustments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  employee_id INT NOT NULL,
  user_id INT NULL,
  adjustment_type ENUM('earning','deduction') NOT NULL,
  category VARCHAR(60) NOT NULL,
  description VARCHAR(255) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  effective_month VARCHAR(10) NOT NULL,
  effective_date DATE NOT NULL,
  recurring TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('active','applied','cancelled') NOT NULL DEFAULT 'active',
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (employee_id) REFERENCES hr_employees(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS hr_monthly_submissions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  pay_month VARCHAR(10) NOT NULL UNIQUE,
  status ENUM('submitted','locked') NOT NULL DEFAULT 'submitted',
  total_employees INT NOT NULL DEFAULT 0,
  total_attendance_hours DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  total_overtime_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_extra_earnings DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_extra_deductions DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  notes VARCHAR(255) NULL,
  submitted_by INT NOT NULL,
  submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS payroll_components (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  component_type ENUM('earning','deduction') NOT NULL,
  calc_method ENUM('fixed','percentage','manual') NOT NULL DEFAULT 'fixed',
  default_value DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  account_code VARCHAR(20) NOT NULL DEFAULT '5100',
  is_recurring TINYINT(1) NOT NULL DEFAULT 1,
  is_taxable TINYINT(1) NOT NULL DEFAULT 1,
  is_pensionable TINYINT(1) NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS finance_cash_bank_accounts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  account_name VARCHAR(140) NOT NULL,
  account_type ENUM('cash','bank') NOT NULL DEFAULT 'bank',
  account_number VARCHAR(60) NULL,
  bank_name VARCHAR(140) NULL,
  coa_code VARCHAR(20) NOT NULL,
  opening_balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  current_balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS finance_cash_bank_transfers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  transfer_number VARCHAR(32) NOT NULL UNIQUE,
  transfer_date DATE NOT NULL,
  from_account_id INT NOT NULL,
  to_account_id INT NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  reference_no VARCHAR(80) NULL,
  notes VARCHAR(255) NULL,
  journal_entry_id INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (from_account_id) REFERENCES finance_cash_bank_accounts(id),
  FOREIGN KEY (to_account_id) REFERENCES finance_cash_bank_accounts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS finance_payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  payment_number VARCHAR(32) NOT NULL UNIQUE,
  payment_date DATE NOT NULL,
  payment_category VARCHAR(40) NOT NULL,
  payee_name VARCHAR(160) NOT NULL,
  cash_bank_account_id INT NOT NULL,
  payment_method VARCHAR(30) NOT NULL DEFAULT 'bank_transfer',
  amount DECIMAL(12,2) NOT NULL,
  reference_no VARCHAR(80) NULL,
  attachment_ref VARCHAR(255) NULL,
  linked_type VARCHAR(40) NULL,
  linked_id INT NULL,
  notes VARCHAR(255) NULL,
  journal_entry_id INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (cash_bank_account_id) REFERENCES finance_cash_bank_accounts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS finance_receipts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  receipt_number VARCHAR(32) NOT NULL UNIQUE,
  receipt_date DATE NOT NULL,
  income_category VARCHAR(40) NOT NULL,
  payer_name VARCHAR(160) NOT NULL,
  cash_bank_account_id INT NOT NULL,
  payment_method VARCHAR(30) NOT NULL DEFAULT 'bank_transfer',
  amount DECIMAL(12,2) NOT NULL,
  reference_no VARCHAR(80) NULL,
  attachment_ref VARCHAR(255) NULL,
  notes VARCHAR(255) NULL,
  journal_entry_id INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (cash_bank_account_id) REFERENCES finance_cash_bank_accounts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS specialties (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  department_id INT NULL,
  description VARCHAR(255) NULL,
  consultation_fee DECIMAL(12,2) NOT NULL DEFAULT 45.00,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (department_id) REFERENCES departments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS clinic_rooms (
  id INT AUTO_INCREMENT PRIMARY KEY,
  room_code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  department_id INT NULL,
  specialty_id INT NULL,
  room_type ENUM('consultation','examination','triage','procedure','ward','diagnostic') NOT NULL DEFAULT 'consultation',
  capacity INT NOT NULL DEFAULT 1,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (department_id) REFERENCES departments(id),
  FOREIGN KEY (specialty_id) REFERENCES specialties(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS user_departments (
  user_id INT NOT NULL,
  department_id INT NOT NULL,
  is_primary TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, department_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (department_id) REFERENCES departments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS user_clinic_units (
  user_id INT NOT NULL,
  clinic_room_id INT NOT NULL,
  PRIMARY KEY (user_id, clinic_room_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (clinic_room_id) REFERENCES clinic_rooms(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS doctor_assignments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NOT NULL,
  patient_id INT NOT NULL,
  doctor_id INT NOT NULL,
  assigned_by INT NULL,
  specialty VARCHAR(120) NULL,
  clinic_room_id INT NULL,
  status ENUM('active','reassigned','completed') NOT NULL DEFAULT 'active',
  notes VARCHAR(255) NULL,
  assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_doc_assign_visit (visit_id),
  INDEX idx_doc_assign_doctor (doctor_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS user_sessions (
  jti VARCHAR(64) PRIMARY KEY,
  user_id INT NOT NULL,
  ip_address VARCHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  revoked_by INT NULL,
  INDEX idx_sessions_user (user_id, revoked_at),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS medicine_categories (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL UNIQUE,
  description VARCHAR(255) NULL,
  requires_prescription_default TINYINT(1) NOT NULL DEFAULT 1,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS suppliers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  contact_person VARCHAR(120) NULL,
  phone VARCHAR(40) NULL,
  email VARCHAR(160) NULL,
  address VARCHAR(255) NULL,
  payment_terms VARCHAR(60) NULL DEFAULT 'Net 30',
  license_number VARCHAR(80) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_purchase_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  po_number VARCHAR(32) NOT NULL UNIQUE,
  supplier_id INT NULL,
  supplier_name VARCHAR(160) NOT NULL,
  order_date DATE NOT NULL,
  expected_date DATE NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'ordered',
  total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  invoice_ref VARCHAR(80) NULL,
  notes VARCHAR(255) NULL,
  created_by INT NOT NULL,
  approved_by INT NULL,
  received_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_purchase_order_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  po_id INT NOT NULL,
  medicine_id INT NOT NULL,
  store_item_id INT NULL,
  ordered_qty INT NOT NULL,
  received_qty INT NOT NULL DEFAULT 0,
  unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  batch_number VARCHAR(60) NULL,
  expiry_date DATE NULL,
  line_total DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  FOREIGN KEY (po_id) REFERENCES pharmacy_purchase_orders(id),
  FOREIGN KEY (medicine_id) REFERENCES medicines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_sales (
  id INT AUTO_INCREMENT PRIMARY KEY,
  sale_number VARCHAR(32) NOT NULL UNIQUE,
  sale_type ENUM('prescription','walk_in') NOT NULL DEFAULT 'prescription',
  prescription_id INT NULL,
  visit_id INT NULL,
  patient_id INT NULL,
  customer_name VARCHAR(140) NULL,
  customer_phone VARCHAR(40) NULL,
  customer_gender VARCHAR(20) NULL,
  customer_age INT NULL,
  customer_type VARCHAR(30) NULL DEFAULT 'walk_in',
  invoice_id INT NULL UNIQUE,
  payment_status VARCHAR(30) NOT NULL DEFAULT 'pending_payment',
  dispense_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  subtotal DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  payment_method VARCHAR(40) NULL,
  receipt_number VARCHAR(40) NULL,
  allergy_override_reason VARCHAR(255) NULL,
  notes VARCHAR(255) NULL,
  created_by INT NOT NULL,
  cashier_id INT NULL,
  dispensed_by INT NULL,
  paid_at DATETIME NULL,
  dispensed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_phm_sales_type_status (sale_type, payment_status, created_at),
  INDEX idx_phm_sales_rx (prescription_id),
  FOREIGN KEY (prescription_id) REFERENCES prescriptions(id),
  FOREIGN KEY (patient_id) REFERENCES patients(id),
  FOREIGN KEY (invoice_id) REFERENCES invoices(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_sale_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  sale_id INT NOT NULL,
  prescription_item_id INT NULL,
  medicine_id INT NOT NULL,
  brand_sku_id INT NULL,
  stock_batch_id INT NULL,
  brand_name VARCHAR(140) NULL,
  medicine_name VARCHAR(160) NOT NULL,
  generic_name VARCHAR(160) NOT NULL,
  code VARCHAR(32) NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  purchase_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  line_total DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  dispensed_qty INT NOT NULL DEFAULT 0,
  returned_qty INT NOT NULL DEFAULT 0,
  batch_number VARCHAR(60) NULL,
  expiry_date DATE NULL,
  notes VARCHAR(255) NULL,
  INDEX idx_phm_sale_items_med (medicine_id),
  FOREIGN KEY (sale_id) REFERENCES pharmacy_sales(id),
  FOREIGN KEY (medicine_id) REFERENCES medicines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_dispense_records (
  id INT AUTO_INCREMENT PRIMARY KEY,
  dispense_number VARCHAR(32) NOT NULL UNIQUE,
  sale_id INT NULL,
  prescription_id INT NULL,
  patient_id INT NULL,
  customer_name VARCHAR(140) NULL,
  prescribing_doctor_id INT NULL,
  prescribing_doctor_name VARCHAR(140) NULL,
  prescribing_doctor_department VARCHAR(120) NULL,
  prescribing_doctor_license VARCHAR(80) NULL,
  dispensed_by INT NOT NULL,
  dispensed_by_name VARCHAR(140) NOT NULL,
  dispensed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  total_cogs DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  notes VARCHAR(255) NULL,
  INDEX idx_phm_dispense_rx (prescription_id, dispensed_at),
  FOREIGN KEY (sale_id) REFERENCES pharmacy_sales(id),
  FOREIGN KEY (prescription_id) REFERENCES prescriptions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_dispense_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  dispense_record_id INT NOT NULL,
  sale_item_id INT NULL,
  prescription_item_id INT NULL,
  medicine_id INT NOT NULL,
  brand_sku_id INT NULL,
  stock_batch_id INT NULL,
  brand_name VARCHAR(140) NULL,
  medicine_name VARCHAR(160) NOT NULL,
  generic_name VARCHAR(160) NOT NULL,
  prescribed_qty INT NOT NULL DEFAULT 0,
  previously_dispensed_qty INT NOT NULL DEFAULT 0,
  dispensed_now_qty INT NOT NULL,
  remaining_qty INT NOT NULL DEFAULT 0,
  batch_number VARCHAR(60) NULL,
  expiry_date DATE NULL,
  unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  FOREIGN KEY (dispense_record_id) REFERENCES pharmacy_dispense_records(id),
  FOREIGN KEY (medicine_id) REFERENCES medicines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_returns (
  id INT AUTO_INCREMENT PRIMARY KEY,
  return_number VARCHAR(32) NOT NULL UNIQUE,
  sale_id INT NOT NULL,
  invoice_id INT NULL,
  patient_id INT NULL,
  customer_name VARCHAR(140) NULL,
  reason VARCHAR(255) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'pending_approval',
  total_refund_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  restock_approved TINYINT(1) NOT NULL DEFAULT 0,
  inspection_notes VARCHAR(255) NULL,
  credit_note_id INT NULL,
  requested_by INT NOT NULL,
  approved_by INT NULL,
  processed_by INT NULL,
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at DATETIME NULL,
  refunded_at DATETIME NULL,
  INDEX idx_phm_returns_sale (sale_id, status),
  FOREIGN KEY (sale_id) REFERENCES pharmacy_sales(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS pharmacy_return_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  return_id INT NOT NULL,
  sale_item_id INT NOT NULL,
  medicine_id INT NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  refund_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  condition_status ENUM('good','expired','damaged','contaminated') NOT NULL DEFAULT 'good',
  restocked_qty INT NOT NULL DEFAULT 0,
  batch_number VARCHAR(60) NULL,
  expiry_date DATE NULL,
  FOREIGN KEY (return_id) REFERENCES pharmacy_returns(id),
  FOREIGN KEY (sale_item_id) REFERENCES pharmacy_sale_items(id),
  FOREIGN KEY (medicine_id) REFERENCES medicines(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS clinical_diagnoses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NULL,
  admission_id INT NULL,
  patient_id INT NOT NULL,
  icd_code VARCHAR(32) NULL,
  description VARCHAR(255) NOT NULL,
  diagnosis_type ENUM('primary','secondary') NOT NULL DEFAULT 'primary',
  clinical_status ENUM('active','resolved') NOT NULL DEFAULT 'active',
  recorded_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_clinical_diag_visit (visit_id, admission_id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS clinical_note_addenda (
  id INT AUTO_INCREMENT PRIMARY KEY,
  entity_type VARCHAR(30) NOT NULL,
  entity_id INT NOT NULL,
  visit_id INT NULL,
  admission_id INT NULL,
  patient_id INT NOT NULL,
  addendum_text TEXT NOT NULL,
  reason VARCHAR(255) NOT NULL,
  author_id INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_clinical_addenda_entity (entity_type, entity_id),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS clinical_referrals (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NULL,
  admission_id INT NULL,
  patient_id INT NOT NULL,
  ordered_by INT NOT NULL,
  referral_type ENUM('specialist','procedure') NOT NULL DEFAULT 'specialist',
  target_specialty VARCHAR(120) NOT NULL,
  target_doctor_id INT NULL,
  urgency ENUM('routine','urgent','STAT') NOT NULL DEFAULT 'routine',
  reason VARCHAR(255) NOT NULL,
  clinical_summary TEXT NULL,
  status ENUM('pending','accepted','completed','cancelled') NOT NULL DEFAULT 'pending',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_clinical_referrals_pat (patient_id, status),
  FOREIGN KEY (patient_id) REFERENCES patients(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
