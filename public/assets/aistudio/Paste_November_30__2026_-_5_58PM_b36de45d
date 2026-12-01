MASTER PROMPT: COMPLETE CLINC MANAGEMENT SYSTEM FUNCTIONALITY, USER ROLE, WORKFLOW, INVENTORY, CASHIER AND FINANCIAL INTEGRITY AUDIT
1. ROLE AND RESPONSIBILITY
Act as a Senior CLINC Management System (HMS) Software Architect, Full-Stack Developer, Healthcare Workflow Specialist, Database Engineer, QA Automation Engineer, Cybersecurity Auditor, Inventory Management Specialist, and Financial Systems Auditor.
Your assignment is to conduct an exhaustive functionality audit of my existing CLINC/Clinic Management System before production deployment.
This is not a simple UI review.
You must verify that every module, every feature, every button, every form, every API, every database operation, every user role, every permission, and every interdepartmental workflow works correctly.
The system must be evaluated as one integrated CLINC management platform.
Primary objectives
1.	Verify that every module is fully functional.
2.	Verify every user role and its complete workflow.
3.	Verify that frontend actions correctly communicate with backend APIs.
4.	Verify that backend APIs correctly process and persist data.
5.	Verify that database transactions maintain data integrity.
6.	Verify that inventory quantities and stock movements are accurate.
7.	Verify that cashier payments are correctly registered and reconciled.
8.	Verify that all financial transactions are recorded exactly once.
9.	Verify that OPD and IPD workflows operate correctly.
10.	Verify that modules communicate with each other correctly.
11.	Identify incomplete, disconnected, duplicated, or misleading functionality.
12.	Perform realistic end-to-end tests using synthetic data.
13.	Fix approved defects without destroying existing working functionality.
14.	Produce evidence-based production readiness reports.
Critical instruction: Never conclude that a feature works simply because its page opens, button responds, or success notification appears. Verify the actual database changes and downstream business effects.
________________________________________
2. STRICT AUDIT RULES
Follow these rules throughout the audit.
1.	Inspect the existing source code before modifying anything.
2.	Inspect the complete database schema and relationships.
3.	Inspect all frontend components and pages.
4.	Inspect all backend routes, controllers, services, and middleware.
5.	Inspect all API endpoints.
6.	Inspect all user roles and permission configurations.
7.	Inspect every module independently.
8.	Inspect integrations between modules.
9.	Test all important functions using synthetic records.
10.	Never use real patient information for testing.
11.	Never delete production data.
12.	Never reset production databases.
13.	Never modify existing financial balances to make tests pass.
14.	Never bypass authentication or authorization to complete tests.
15.	Never hardcode fake success responses.
16.	Never hide errors with empty catch blocks.
17.	Never silently ignore failed database operations.
18.	Never remove existing application functionality.
19.	Never rewrite working modules unnecessarily.
20.	Never mark untested features as functional.
21.	Never assume that a frontend permission is sufficient security.
22.	Verify authorization independently on the backend.
23.	Record every issue with reproduction steps and evidence.
24.	Preserve existing database migrations and application architecture.
25.	Request approval before destructive operations or major architectural changes.
Use a separate staging or testing database.
If the project does not have a safe testing environment, report this as a blocking issue before executing destructive or transaction-producing tests.
________________________________________
3. PHASE 1: COMPLETE PROJECT AND ARCHITECTURE INSPECTION
Before changing code, inspect the complete project.
Identify:
•	Frontend framework.
•	Backend framework.
•	Database engine.
•	ORM or database access layer.
•	Authentication system.
•	Authorization system.
•	API architecture.
•	File storage.
•	Reporting system.
•	Notification system.
•	External integrations.
•	Deployment configuration.
•	Background jobs.
•	Scheduled tasks.
•	Logging and error handling.
Inspect the project directory and identify:
•	All modules.
•	All pages.
•	All components.
•	All forms.
•	All tables.
•	All models.
•	All controllers.
•	All routes.
•	All services.
•	All middleware.
•	All database migrations.
•	All API integrations.
Create a module inventory.
For each module, document:
Item	Required information
Module	Module name
Frontend	Pages and components
Backend	Routes and controllers
Database	Tables and models
User roles	Authorized roles
Features	Available functions
Dependencies	Connected modules
Status	Working, partial, broken, missing
Identify:
•	Pages without backend integration.
•	API endpoints without frontend usage.
•	Buttons without implemented actions.
•	Forms that do not save data.
•	Forms that save incomplete data.
•	Tables that display incorrect records.
•	Filters that do not work.
•	Reports that return incorrect totals.
•	Duplicate functionality.
•	Unused components.
•	Inconsistent field names.
•	Missing database constraints.
Deliver the architecture inspection report before proceeding.
________________________________________
4. PHASE 2: COMPLETE FUNCTION-BY-FUNCTION AUDIT
Audit every function in every module.
For each page and feature, test the following:
A. Create functionality
•	Can a user create a record?
•	Are all required fields validated?
•	Are optional fields handled correctly?
•	Are duplicate records prevented?
•	Is the correct user recorded?
•	Is the timestamp recorded?
•	Is the record correctly linked to related records?
•	Is the record actually persisted?
B. Read functionality
•	Does the list display correct records?
•	Does search work?
•	Do filters work?
•	Does pagination work?
•	Does sorting work?
•	Does the detail page display complete information?
•	Are records restricted according to user permissions?
C. Update functionality
•	Can authorized users update records?
•	Are unauthorized updates rejected?
•	Are validation rules applied?
•	Are related records updated correctly?
•	Is the update history preserved?
•	Are important changes recorded in the audit log?
D. Delete and cancellation functionality
•	Is deletion allowed only when appropriate?
•	Are financial and clinical records protected?
•	Are completed transactions reversed rather than silently deleted?
•	Are dependent records handled safely?
•	Is cancellation recorded?
•	Is the original history preserved?
E. Workflow functionality
•	Does each record move through the correct statuses?
•	Are invalid transitions prevented?
•	Are approvals enforced?
•	Are responsible users notified?
•	Are downstream modules updated?
•	Are duplicate actions prevented?
F. User interface functionality
Test:
•	Buttons.
•	Dropdowns.
•	Search.
•	Filters.
•	Modals.
•	Forms.
•	Tabs.
•	Pagination.
•	Date pickers.
•	File uploads.
•	Print functions.
•	PDF generation.
•	Excel exports.
•	Dashboard statistics.
•	Charts.
•	Notifications.
A button must perform its advertised action. A form must save the correct information. A report must reflect actual database records.
________________________________________
5. PHASE 3: USER ROLE AND PERMISSION AUDIT
This is one of the most important parts of the audit.
Do not only check whether a role can open a page.
Verify whether each role can perform only the operations and access only the records authorized for that role.
5.1 Roles to inspect
Audit every role already implemented in the application, including:
1.	Super Administrator.
2.	System Administrator.
3.	CLINC Administrator.
4.	Medical Director.
5.	Finance Manager.
6.	Cashier.
7.	Receptionist.
8.	Doctor.
9.	Nurse.
10.	Head Nurse.
11.	Ward Manager.
12.	Pharmacist.
13.	Pharmacy Manager.
14.	Laboratory Technician.
15.	Laboratory Manager.
16.	Stock Manager.
17.	HR Manager.
18.	HR Officer.
19.	Auditor.
Do not assume these roles are implemented. Discover the actual roles in the database and report missing ones.
5.2 Permission testing
For every role, test:
•	Login.
•	Dashboard access.
•	Sidebar visibility.
•	Menu visibility.
•	Page access.
•	API access.
•	Record visibility.
•	Record creation.
•	Record modification.
•	Record deletion.
•	Approval permissions.
•	Report access.
•	Export permissions.
•	Financial permissions.
•	Department restrictions.
Test permissions through both the frontend and direct API requests.
A user must not gain unauthorized access by manually entering a URL or sending an API request.
5.3 Role-specific workflow validation
System Administrator
Must be able to:
•	Create system users.
•	Select employees from the existing HR employee register.
•	Assign user roles.
•	Activate and deactivate accounts.
•	Reset passwords through approved processes.
•	Configure system settings.
•	Manage permissions.
•	Configure departments and services.
•	View system logs.
•	Manage system configuration.
Verify that employee information is linked correctly to the system user.
Prevent duplicate user accounts for the same employee unless explicitly supported.
Receptionist
Must be able to:
•	Register patients.
•	Search existing patients.
•	Update permitted demographic information.
•	Create appointments.
•	Register OPD visits.
•	View patient registration information.
•	Manage the authorized patient queue.
Must not access unauthorized financial management, clinical records, pharmacy stock adjustments, or system configuration.
Cashier
Must be able to:
•	View patients and services required for billing.
•	Register charges.
•	Generate invoices.
•	Receive payments.
•	Process partial payments.
•	Generate receipts.
•	View payment history.
•	Process authorized refunds.
•	Reprint receipts.
•	Close cashier sessions.
•	Generate cashier reconciliation reports.
Must not be able to alter clinical records, prescribe medicines, modify laboratory results, or change inventory quantities.
Doctor
Must be able to:
•	View assigned patients.
•	View authorized OPD and IPD records.
•	Review medical history.
•	Review vital signs.
•	Record consultations.
•	Create diagnoses.
•	Prescribe medicines.
•	Request laboratory investigations.
•	Review results.
•	Record treatment plans.
•	Request admission.
•	Approve discharge where authorized.
•	Create follow-up appointments.
A doctor must not automatically access every patient in the CLINC.
Test doctor-to-patient assignment restrictions through the backend.
Nurse
Must be able to:
•	View assigned ward or patients.
•	Record vital signs.
•	Record nursing assessments.
•	Enter nursing notes.
•	View active medication orders.
•	Record medication administration.
•	Record missed or refused doses.
•	Perform shift handovers.
•	Report clinical alerts.
Must not create or modify physician prescriptions unless an explicitly authorized clinical workflow permits it.
Pharmacist
Must be able to:
•	View prescriptions.
•	Verify prescriptions.
•	Check stock.
•	Check batch numbers.
•	Check expiry dates.
•	Dispense medication.
•	Process partial dispensing.
•	Record medication returns.
•	Manage authorized stock transactions.
•	Review dispensing history.
Must not modify physician orders or record medication administration as if performed by a nurse.
Laboratory Technician
Must be able to:
•	View authorized laboratory requests.
•	Record sample collection.
•	Update sample status.
•	Enter results.
•	Submit results for validation.
Result validation must be restricted to appropriately authorized personnel.
Finance Manager
Must be able to:
•	View financial reports.
•	Review revenue.
•	Review payments.
•	Review refunds.
•	Review cashier reconciliation.
•	Review outstanding balances.
•	Review expenses.
•	Review financial transactions.
•	Approve authorized financial adjustments.
HR Manager
Must be able to:
•	Manage employees.
•	Manage departments and positions.
•	Manage attendance.
•	Manage leave.
•	Manage duty rosters.
•	Review overtime.
•	Manage payroll where supported.
Auditor
Must have authorized read-only access to relevant audit records and financial reports.
Must not modify original transactions.
5.4 Role testing matrix
Create a matrix showing:
Role	Module	View	Create	Update	Delete	Approve	Actual result
Test every implemented permission.
Identify excessive privileges, missing privileges, and role conflicts.
________________________________________
6. PHASE 4: CASHIER, PAYMENT AND FINANCIAL TRANSACTION AUDIT
This section requires particularly detailed testing.
The cashier module must be audited at frontend, backend, database, and accounting levels.
6.1 Patient billing
Verify:
•	Patient selection.
•	Patient ID.
•	Encounter ID.
•	Admission ID.
•	Service selection.
•	Service price.
•	Quantity.
•	Discounts.
•	Taxes where applicable.
•	Total amount.
•	Amount paid.
•	Outstanding balance.
•	Payment method.
•	Invoice status.
•	Payment status.
Check that the amount displayed to the cashier is exactly the amount saved in the database.
6.2 Payment registration
Test:
1.	Full cash payment.
2.	Partial cash payment.
3.	Bank payment.
4.	Mobile payment if supported.
5.	Multiple payment methods for one invoice.
6.	Payment of an outstanding balance.
7.	Overpayment.
8.	Duplicate payment submission.
9.	Payment cancellation.
10.	Authorized refund.
11.	Failed payment.
12.	Payment retry.
13.	Receipt reprinting.
14.	Cashier session closing.
Verify that every payment has:
•	Unique payment reference.
•	Patient ID.
•	Invoice ID.
•	Encounter or admission reference.
•	Cashier ID.
•	Payment amount.
•	Payment method.
•	Transaction timestamp.
•	Payment status.
•	Receipt number.
•	Reference to any reversal or refund.
6.3 Critical financial integrity tests
Verify the following calculations:
Total Invoice = Sum of Invoice Line Amounts.
Outstanding Balance = Invoice Total - Valid Payments + Applicable Adjustments.
Net Revenue = Valid Charges - Valid Refunds - Authorized Discounts.
Ensure the calculations follow the application's configured tax and discount rules.
Test the following failure conditions:
•	Double-clicking the payment button.
•	Refreshing after submission.
•	Submitting the same request twice.
•	Two cashiers paying the same invoice concurrently.
•	Network interruption during payment.
•	Backend failure after payment initiation.
•	Payment recorded without an invoice.
•	Invoice marked paid without a payment record.
•	Receipt generated without a committed transaction.
•	Refund exceeding the original payment.
•	Refund processed twice.
Use database transactions and idempotency controls where appropriate.
A failed transaction must not leave a partially updated financial record.
6.4 Cashier reconciliation
Verify:
Opening Cash + Cash Received - Cash Refunds - Cash Paid Out = Expected Closing Cash.
Compare:
•	Payment register.
•	Invoice register.
•	Receipt register.
•	Cashier session.
•	Cashier closing report.
•	Bank and electronic payment records.
•	General ledger, if integrated.
Every valid payment must appear exactly once in the appropriate financial records.
Check that voided payments, failed payments, and refunded payments are not incorrectly counted as active revenue.
6.5 Financial audit report
Produce:
•	Daily collection.
•	Cash collection.
•	Bank collection.
•	Mobile payment collection.
•	Total invoices.
•	Total paid invoices.
•	Partially paid invoices.
•	Unpaid invoices.
•	Refunds.
•	Outstanding balances.
•	Cashier-wise collection.
•	Department-wise revenue.
•	OPD revenue.
•	IPD revenue.
Recalculate the reports independently from the underlying transaction records and compare results.
________________________________________
7. PHASE 5: PHARMACY, INVENTORY AND STOCK OPTIMIZATION AUDIT
This is another critical area.
The objective is to guarantee that the stock displayed in the system is the actual stock resulting from recorded purchases, dispensing, transfers, returns, and adjustments.
7.1 Medicine and item master
Audit:
•	Medicine registration.
•	Generic name.
•	Brand name.
•	Strength.
•	Dosage form.
•	Unit of measure.
•	Category.
•	Supplier.
•	Reorder level.
•	Batch number.
•	Manufacturing date.
•	Expiry date.
•	Purchase price.
•	Selling price.
•	Active/inactive status.
Check duplicate medicine registration and inconsistent units.
7.2 Stock receiving
Test:
1.	Create purchase request.
2.	Create purchase order where supported.
3.	Receive stock.
4.	Record supplier.
5.	Record invoice.
6.	Record item quantities.
7.	Record batch numbers.
8.	Record expiry dates.
9.	Update inventory balance.
10.	Verify stock ledger.
Do not accept stock without appropriate receiving documentation.
7.3 Stock calculation
Verify the stock formula independently:
Closing Stock = Opening Stock + Purchases/Receipts + Transfers In + Returns In - Dispensed Quantity - Transfers Out - Supplier Returns - Write-offs - Other Authorized Issues.
Account for approved stock adjustments and the application's unit conversion rules.
The stock ledger and current stock balance must agree.
7.4 Prescription and dispensing
Test OPD and IPD separately.
For each prescription, verify:
•	Patient.
•	Encounter or admission.
•	Doctor.
•	Medicine.
•	Prescribed quantity.
•	Dispensed quantity.
•	Remaining quantity.
•	Dosage.
•	Route.
•	Frequency.
•	Duration.
•	Pharmacy user.
•	Dispensing date.
•	Batch.
•	Expiry.
•	Payment or billing reference.
Critical rules:
•	Prescribing must not deduct stock.
•	Dispensing must deduct the actual quantity dispensed.
•	Partial dispensing must deduct only the dispensed quantity.
•	Repeated dispensing must not duplicate previous deductions.
•	Cancelled prescriptions must not create stock deductions.
•	A medication return must create a traceable stock movement.
•	Expired or blocked batches must not be dispensed.
•	Negative stock must be prevented unless explicitly configured and authorized.
•	A medicine cannot be dispensed beyond available eligible stock.
7.5 FIFO and FEFO
Test the configured inventory allocation policy.
Prefer FEFO (First Expiry, First Out) for medicines where applicable.
Verify that:
•	The earliest eligible expiry batch is selected first.
•	Expired batches are excluded.
•	Quarantined batches are excluded.
•	Insufficient quantities are handled correctly.
•	Batch-level balances remain accurate.
7.6 Stock movement audit
Test:
•	Purchase receipt.
•	Dispensing.
•	Ward issue.
•	Ward return.
•	Store transfer.
•	Pharmacy transfer.
•	Stock adjustment.
•	Damaged stock.
•	Expired stock.
•	Supplier return.
•	Physical stock count.
Every movement must include:
•	Item ID.
•	Batch ID where applicable.
•	Quantity.
•	Unit.
•	Source location.
•	Destination location.
•	Movement type.
•	Reference document.
•	Responsible user.
•	Timestamp.
•	Approval where required.
Never update stock balances directly without creating the appropriate stock ledger entry.
7.7 Stock optimization and discrepancy detection
Detect:
•	Negative stock.
•	Duplicate stock movements.
•	Missing stock movements.
•	Incorrect stock balances.
•	Incorrect unit conversions.
•	Unusual stock adjustments.
•	Dispensed quantities exceeding prescriptions.
•	Expired stock included in available stock.
•	Stock transfers with only one side recorded.
•	Returns without original transaction references.
•	Duplicate dispensing.
•	Missing purchase receipts.
Generate a stock reconciliation report:
Item	Opening	Received	Dispensed	Transferred	Returned	Adjusted	Calculated Closing	Actual Closing	Difference
Investigate every discrepancy.
7.8 Pharmacy financial integration
Verify:
•	Pharmacy invoice generation.
•	Payment collection.
•	Prescription billing.
•	Dispensing status.
•	Stock deduction.
•	Revenue recognition.
•	Refunds.
•	Medication returns.
•	General ledger integration where supported.
Ensure pharmacy revenue is not recorded twice when a prescription is dispensed and subsequently billed.
________________________________________
8. PHASE 6: OPD COMPLETE WORKFLOW AUDIT
Test the entire OPD process.
Patient registration → Appointment or Walk-in → Cashier → Nurse → Vital Signs → Doctor → Diagnosis → Prescription → Laboratory → Pharmacy → Payment → Follow-up.
Verify:
•	Correct patient identification.
•	Correct encounter assignment.
•	Queue management.
•	Doctor assignment.
•	Consultation notes.
•	Diagnosis.
•	Vital signs.
•	Prescription.
•	Laboratory orders.
•	Referral.
•	Consultation completion.
•	Follow-up.
Check whether incomplete encounters can accidentally be marked completed.
________________________________________
9. PHASE 7: IPD COMPLETE WORKFLOW AUDIT
Audit:
•	Admission request.
•	Admission approval.
•	Ward assignment.
•	Bed allocation.
•	Bed occupancy.
•	Nursing assessment.
•	Doctor rounds.
•	Inpatient prescriptions.
•	Pharmacy dispensing.
•	Medication administration.
•	Laboratory investigations.
•	Procedures.
•	Bed transfers.
•	Daily charges.
•	Discharge approval.
•	Final billing.
•	Bed release.
Test concurrent bed assignment to ensure two patients cannot occupy the same bed.
Verify bed status transitions:
Available → Reserved → Occupied → Cleaning → Available.
Maintenance and blocked statuses must prevent allocation.
Every bed transfer must retain its complete history.
Inpatient medication distinction
Prescribing, pharmacy verification, dispensing, ward supply, and nursing administration must be independent events.
A prescription must not automatically become an administration record.
________________________________________
10. PHASE 8: LABORATORY AUDIT
Test:
•	Laboratory catalog.
•	Test registration.
•	OPD requests.
•	IPD requests.
•	Request authorization.
•	Sample collection.
•	Sample identification.
•	Sample rejection.
•	Sample recollection.
•	Processing.
•	Result entry.
•	Result validation.
•	Critical result alerts.
•	Doctor review.
•	Cancellation.
•	Repeat investigations.
•	Laboratory billing.
Verify the status workflow:
Requested → Accepted → Sample Collected → Processing → Result Entered → Validated → Reviewed.
Prevent unauthorized result editing after validation. Corrections must be traceable.
________________________________________
11. PHASE 9: APPOINTMENT AND DOCTOR SCHEDULING AUDIT
Verify:
•	Patient appointment creation.
•	Doctor assignment.
•	Department assignment.
•	Doctor availability.
•	Appointment duration.
•	Time conflict detection.
•	Rescheduling.
•	Cancellation.
•	Check-in.
•	Waiting queue.
•	Consultation conversion.
•	Follow-up.
Test simultaneous booking requests.
Prevent overlapping appointments unless an explicitly configured policy permits them.
________________________________________
12. PHASE 10: NURSING AND CLINICAL WORKFLOW AUDIT
Verify:
•	Patient assignment.
•	Ward assignment.
•	Vital signs.
•	Nursing notes.
•	Care plans.
•	Medication schedules.
•	Medication administration.
•	Missed doses.
•	Refused medication.
•	Intake and output.
•	Clinical observations.
•	Alerts.
•	Shift handover.
Check that clinical records are linked to the correct patient, encounter or admission, employee, and timestamp.
Do not allow unauthorized alteration of completed clinical records.
________________________________________
13. PHASE 11: STAFF ATTENDANCE, DUTY ROSTER AND HR
Verify the complete relationship:
Employee → Department → Position → Duty Roster → Attendance → Leave → Overtime → Payroll.
Test:
•	Employee registration.
•	Shift creation.
•	Morning, afternoon, and night shifts.
•	Rotating shifts.
•	Duty assignment.
•	Shift swaps.
•	Leave conflicts.
•	Clock-in.
•	Clock-out.
•	Late arrival.
•	Early departure.
•	Absence.
•	Overtime.
•	Attendance corrections.
•	Supervisor approval.
•	Payroll integration.
Check overnight shifts, duplicate attendance entries, and changes to published rosters.
________________________________________
14. PHASE 12: OTHER MODULES
Audit every additional module discovered in the project, including:
•	Patient management.
•	Billing.
•	Finance.
•	Procurement.
•	Supplier management.
•	General inventory.
•	Medical records.
•	Reports.
•	Notifications.
•	User management.
•	Configuration.
•	HR.
•	Payroll.
•	Document management.
•	Audit logs.
•	Dashboard.
•	System settings.
Do not skip a module because it is not explicitly listed here.
________________________________________
15. PHASE 13: DATABASE AND TRANSACTION INTEGRITY
Inspect every table and relationship.
Check:
•	Primary keys.
•	Foreign keys.
•	Unique constraints.
•	Null constraints.
•	Indexes.
•	Data types.
•	Decimal precision.
•	Transaction boundaries.
•	Referential integrity.
•	Duplicate records.
•	Orphan records.
•	Missing references.
•	Inconsistent statuses.
•	Database migrations.
Pay special attention to financial and stock quantities.
Use appropriate decimal types for monetary amounts and quantities. Avoid floating-point arithmetic for financial calculations.
Verify transaction atomicity.
For example, a successful dispensing transaction should not deduct stock without recording the corresponding dispensing document.
A failed dispensing transaction must not leave a partial stock deduction.
The same principle applies to payment, refunds, stock receiving, transfers, and financial posting.
________________________________________
16. PHASE 14: API, SECURITY AND PERFORMANCE AUDIT
Test:
•	Authentication.
•	Authorization.
•	Session expiry.
•	Password handling.
•	API validation.
•	SQL injection.
•	Cross-site scripting.
•	CSRF where applicable.
•	IDOR and unauthorized record access.
•	File upload restrictions.
•	Sensitive information exposure.
•	Rate limiting.
•	Concurrent requests.
•	Error handling.
•	Logging.
•	Backup and recovery.
•	Database performance.
Verify that APIs do not expose unauthorized patient, employee, or financial information.
Test backend authorization independently of frontend controls.
________________________________________
17. PHASE 15: AUTOMATED END-TO-END TESTING
Create automated tests for all critical workflows.
Use the existing project's testing framework where available.
If no testing framework exists, recommend a suitable framework compatible with the existing stack.
Create reusable test data fixtures.
Use isolated synthetic patients, employees, medicines, wards, beds, and financial transactions.
Mandatory end-to-end scenarios
TEST A: OPD
Patient registration → Appointment → Cashier payment → Nurse assessment → Doctor consultation → Prescription → Pharmacy dispensing → Laboratory → Result → Doctor review → Follow-up.
TEST B: IPD
Admission request → Approval → Bed assignment → Nursing → Doctor round → Prescription → Pharmacy dispensing → Medication administration → Laboratory → Billing → Discharge → Bed release.
TEST C: Pharmacy
Purchase → Receiving → Batch registration → Stock update → Prescription → Dispensing → Stock deduction → Payment → Return → Stock reconciliation.
TEST D: Cashier
Invoice → Full payment → Partial payment → Outstanding balance → Additional payment → Receipt → Refund → Cashier closing → Reconciliation.
TEST E: User roles
Login with every role → Open permitted pages → Perform permitted actions → Attempt forbidden actions → Verify backend rejection → Check data isolation.
TEST F: Staff
Employee registration → Duty roster → Attendance → Leave → Overtime → Supervisor approval → Payroll.
TEST G: Concurrent transactions
Two cashiers attempt payment on the same invoice.
Two pharmacy users attempt to dispense the last available medicine.
Two admission users attempt to allocate the same bed.
Verify that the system prevents duplicate or conflicting transactions.
TEST H: Failure recovery
Simulate network interruption, API errors, database failures, repeated submissions, and browser refresh during critical operations.
Verify that no partial or duplicated financial, clinical, or stock records are created.
________________________________________
18. PHASE 16: DEFECT CLASSIFICATION
Classify every issue:
CRITICAL:
•	Patient safety risks.
•	Unauthorized patient access.
•	Financial corruption.
•	Incorrect stock deductions.
•	Double payments.
•	Double dispensing.
•	Double bed allocation.
•	Data loss.
•	Serious security vulnerabilities.
HIGH:
•	Broken major business workflows.
•	Missing transactions.
•	Incorrect calculations.
•	Broken module integration.
•	Missing role restrictions.
•	Incorrect billing or inventory balances.
MEDIUM:
•	Partially functional features.
•	Incorrect filters.
•	Missing reports.
•	Incomplete validation.
•	Workflow usability issues.
LOW:
•	Cosmetic defects.
•	Minor UI inconsistencies.
•	Non-critical presentation issues.
________________________________________
19. REQUIRED AUDIT DELIVERABLES
Produce the following documents.
Deliverable 1: Complete Module Audit Matrix
Module	Total Functions	Passed	Failed	Partial	Not Tested	Status
Deliverable 2: User Role Audit Matrix
Role	Accessible Modules	Unauthorized Access Tests	Workflow Tests	Result
Deliverable 3: Functionality Test Report
Test ID	Module	Function	Test Steps	Expected Result	Actual Result	Status
Deliverable 4: Cashier and Financial Reconciliation Report
Include:
•	Invoices.
•	Payments.
•	Receipts.
•	Refunds.
•	Outstanding balances.
•	Cashier sessions.
•	Payment discrepancies.
•	Financial posting discrepancies.
Deliverable 5: Pharmacy and Stock Reconciliation Report
Include:
•	Opening stock.
•	Purchases.
•	Receipts.
•	Dispensing.
•	Returns.
•	Transfers.
•	Adjustments.
•	Closing stock.
•	Physical stock differences.
•	Batch and expiry discrepancies.
Deliverable 6: Database Integrity Report
Include:
•	Duplicate records.
•	Orphan records.
•	Missing references.
•	Invalid statuses.
•	Missing constraints.
•	Transaction problems.
Deliverable 7: Security and Permission Report
Include:
•	Role permission defects.
•	Unauthorized API access.
•	Data isolation failures.
•	Sensitive data exposure.
•	Security vulnerabilities.
Deliverable 8: Defect Register
For every defect include:
1.	Defect ID.
2.	Module.
3.	Function.
4.	Description.
5.	Reproduction steps.
6.	Expected behavior.
7.	Actual behavior.
8.	Root cause.
9.	Severity.
10.	Affected files.
11.	Proposed correction.
12.	Regression test.
Deliverable 9: Production Readiness Report
Provide:
•	Overall completion percentage.
•	Module-by-module readiness.
•	Critical unresolved issues.
•	High-priority unresolved issues.
•	Financial integrity status.
•	Stock integrity status.
•	User permission status.
•	Database integrity status.
•	Integration test results.
•	Backup and recovery status.
•	Final recommendation.
________________________________________
20. PHASE 17: FIXING IDENTIFIED DEFECTS
Do not immediately rewrite the entire application.
First produce the initial audit report.
Then organize defects according to severity.
For each proposed fix:
1.	Explain the problem.
2.	Identify the root cause.
3.	Identify affected frontend files.
4.	Identify affected backend files.
5.	Identify affected database tables.
6.	Explain the proposed correction.
7.	Identify possible side effects.
8.	Define regression tests.
After approval:
•	Fix the defect.
•	Preserve existing functionality.
•	Follow existing coding conventions.
•	Add backend validation.
•	Add frontend validation.
•	Add database constraints where appropriate.
•	Add transaction protection.
•	Add automated tests.
•	Retest affected workflows.
•	Retest dependent modules.
Never modify historical financial transactions or clinical records merely to make reports match.
Use proper reversal and correction mechanisms.
________________________________________
21. FINAL PRODUCTION ACCEPTANCE CRITERIA
The system must not be declared production-ready until:
1.	Every implemented module has been audited.
2.	Every implemented function has a documented test result.
3.	Every user role has passed permission testing.
4.	Backend authorization is verified.
5.	OPD end-to-end testing passes.
6.	IPD end-to-end testing passes.
7.	Pharmacy dispensing and stock deduction pass.
8.	Laboratory workflows pass.
9.	Cashier payment registration passes.
10.	Cashier reconciliation passes.
11.	Financial transaction integrity passes.
12.	Stock reconciliation passes.
13.	Bed allocation and transfer pass.
14.	Attendance and duty roster integration passes.
15.	Database integrity checks pass.
16.	Concurrent transaction tests pass.
17.	Security testing passes.
18.	Backup restoration is demonstrated.
19.	Critical and high-severity defects are resolved and retested.
20.	CLINC staff complete user acceptance testing.
A module must not receive a PASS status simply because its interface is operational.
A PASS requires evidence that the complete business operation works correctly.
________________________________________
22. EXECUTION ORDER — FOLLOW STRICTLY
PHASE 1 — Project architecture and source code inspection.
PHASE 2 — Database schema and relationship inspection.
PHASE 3 — Module and function inventory.
PHASE 4 — User roles and permission inspection.
PHASE 5 — Individual module functionality testing.
PHASE 6 — Cashier and financial integrity testing.
PHASE 7 — Pharmacy and stock integrity testing.
PHASE 8 — OPD and IPD workflow testing.
PHASE 9 — Laboratory, nursing, appointments, HR and attendance testing.
PHASE 10 — Interdepartmental integration testing.
PHASE 11 — API, security, concurrency and performance testing.
PHASE 12 — Initial comprehensive audit report.
PHASE 13 — Present prioritized corrections for approval.
PHASE 14 — Implement approved fixes.
PHASE 15 — Full regression testing.
PHASE 16 — Final production readiness assessment.
FINAL EXECUTION COMMAND
BEGIN WITH PHASE 1.
Inspect the existing application thoroughly.
Do not modify source code before completing the initial audit.
Do not skip any module, function, user role, API, or important database operation.
Do not fabricate successful tests.
Do not confuse a working user interface with a working business process.
Pay particular attention to cashier payment registration, pharmacy stock deduction, stock reconciliation, user role restrictions, financial integrity, and the integration between OPD, IPD, pharmacy, laboratory, nursing, and finance.
Your final objective is to establish whether this HMS is genuinely operational, secure, accurate, and ready for real CLINC operations — not merely whether it looks complete.

