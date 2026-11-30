PROJECT: Complete Pharmacy Module Enhancement for Clinic Management System
1. Project Objective

Enhance the existing Pharmacy Module of the Clinic Management System into a fully functional, integrated pharmacy management solution.

The pharmacy module must support two types of sales:

Prescription-Based Sales: Patients who visit the clinic, receive prescriptions from doctors, and purchase prescribed medications from the pharmacy.
Walk-In Sales: Customers who visit the pharmacy directly without a clinic prescription and purchase available medicines.

The system must ensure that pharmacy operations, cashier transactions, inventory management, prescription management, reporting, and financial records work together seamlessly.

IMPORTANT: Do not build a separate or disconnected pharmacy application. Integrate all functionality into the existing Clinic Management System, respecting its current architecture, database structure, authentication, user roles, design system, and existing workflows.

Before implementation, inspect the existing codebase, database models, APIs, and related modules. Reuse existing functionality wherever possible and avoid duplicating existing features.

2. Pharmacy Dashboard

Create a comprehensive pharmacy dashboard displaying real-time pharmacy activities and statistics.

Dashboard statistics

Display the following cards:

Total sales today.
Total sales this week.
Total sales this month.
Total revenue today.
Total revenue this month.
Number of prescription sales.
Number of walk-in sales.
Number of pending prescriptions.
Number of partially fulfilled prescriptions.
Number of completed prescriptions.
Number of refunded transactions.
Total medicines sold today.
Low-stock medicines.
Out-of-stock medicines.
Expiring medicines.
Total inventory value.
Dashboard charts

Include interactive charts showing:

Daily sales trends.
Weekly sales comparison.
Monthly revenue statistics.
Prescription sales versus walk-in sales.
Most frequently sold medicines.
Best-performing medicine categories.
Payment method statistics.
Profit and cost analysis, where cost data is available.

Allow users to filter statistics by:

Today.
Yesterday.
This week.
Last week.
This month.
Last month.
Custom date range.

All statistics must be calculated using actual database transactions, not static or dummy values.

3. Prescription Management

The pharmacist must be able to access prescriptions created by doctors in the consultation module.

Display a prescription management table with:

Prescription number.
Patient ID.
Patient name.
Patient phone number.
Prescribing doctor.
Department.
Prescription date.
Prescribed medicines.
Total prescribed quantity.
Fulfilled quantity.
Remaining quantity.
Prescription status.
Actions.
Prescription statuses

Implement the following statuses:

Pending.
Processing.
Partially Dispensed.
Fully Dispensed.
Cancelled.
Expired, where applicable.
Prescription details

When the pharmacist opens a prescription, display:

Patient information.
Prescribing doctor's full name.
Doctor's department.
Prescription date and time.
Diagnosis, if available.
Doctor's instructions.
Medicine name.
Generic name.
Strength.
Dosage.
Route of administration.
Frequency.
Duration.
Quantity prescribed.
Quantity already dispensed.
Remaining quantity.
Special instructions.

The pharmacist must be able to review all prescription details before dispensing.

4. Partial Prescription Fulfillment (VERY IMPORTANT)

Implement a feature that allows pharmacists to select only some medicines from a prescription instead of requiring the patient to purchase all prescribed medicines.

For example:

A doctor prescribes:

Medicine	Prescribed Quantity
Paracetamol 500mg	20
Amoxicillin 500mg	15
Omeprazole 20mg	10
Cetirizine 10mg	10

The patient may only want to purchase Paracetamol and Omeprazole.

The pharmacist must be able to:

Select individual medicines using checkboxes.
Select or deselect all medicines.
Enter the quantity the patient wants to purchase.
Dispense less than the prescribed quantity.
Leave some medicines completely unpurchased.
Leave some quantities pending for a future purchase.
View the remaining quantity for each medicine.
View the total price of selected medicines.
See the selected items subtotal.
See applicable discounts and taxes.
See the final payment amount.
Important business rules
Only selected medicines should be sent to the cashier.
Unselected medicines must not be included in the payment.
Unselected medicines must remain available for future dispensing.
Dispensed quantities must never exceed the remaining prescribed quantities.
Each medicine must have its own dispensing history.
The system must update the prescription status automatically.

For example:

If four medicines are prescribed and the patient purchases only two, the prescription status must become Partially Dispensed.

If all prescribed quantities are fulfilled, the prescription status becomes Fully Dispensed.

If the patient returns later, the pharmacist must be able to reopen the prescription and dispense the remaining medicines without creating a duplicate prescription.

5. Pharmacist-to-Cashier Payment Integration

Create a seamless workflow between the pharmacy and cashier modules.

Workflow
Pharmacist opens a prescription or creates a walk-in sale.
Pharmacist selects the medicines.
Pharmacist enters the quantities.
System calculates the prices automatically.
Pharmacist reviews the selected items.
Pharmacist clicks Send to Cashier.
System creates a pending pharmacy payment transaction.
The transaction appears in the cashier module.
Cashier opens the transaction and reviews the medicines.
Cashier receives payment.
Cashier selects the payment method.
Cashier confirms payment.
System generates a receipt.
System marks the transaction as paid.
The pharmacist can see the payment status.
Payment methods

Support:

Cash.
Card.
Bank transfer.
Mobile money.
Other payment methods configured by the clinic.
Payment statuses
Pending Payment.
Paid.
Partially Paid, if supported by the existing billing system.
Cancelled.
Refunded.
Important rules
The pharmacist must not independently mark a transaction as paid.
Only authorized cashier users should confirm payments.
A pharmacist must not dispense stock based on an unconfirmed payment unless an authorized exception workflow exists.
Prevent duplicate payment transactions.
Prevent duplicate cashier billing.
Every transaction must have a unique reference number.
The pharmacist must be able to identify whether a transaction is pending, paid, or cancelled.
Cancelled transactions must not reduce inventory.
Refunds and returns must follow an authorized workflow.
6. Walk-In Customer Sales (VERY IMPORTANT)

The pharmacy must support direct sales without requiring a doctor prescription or patient appointment.

Create a dedicated New Walk-In Sale feature.

Walk-in sales workflow
Pharmacist clicks New Walk-In Sale.
Pharmacist searches for medicines by:
Medicine name.
Generic name.
Brand name.
Barcode.
Medicine code.
Pharmacist selects the medicine.
Pharmacist enters the required quantity.
System retrieves the current selling price.
System checks available stock.
Pharmacist adds more medicines if necessary.
System calculates the total.
Pharmacist clicks Send to Cashier.
Cashier receives and processes the payment.
After successful payment, inventory is updated.
System generates a receipt.
Transaction is recorded in pharmacy sales reports.
Walk-in customer information

Allow the pharmacist to optionally record:

Customer name.
Phone number.
Gender.
Age.
Customer type.

Customer registration should not be mandatory for every walk-in sale.

Provide an option to select an existing clinic patient if the walk-in customer is already registered.

Walk-in sale requirements
No prescription should be required.
Allow multiple medicines in one transaction.
Allow quantity adjustments before submission.
Support discounts based on authorized permissions.
Check stock availability before sending to cashier.
Prevent selling quantities exceeding available stock.
Record every walk-in transaction.
Print a receipt after successful payment.

Regulatory requirement: Prescription-only medicines must not be sold through the walk-in workflow unless a valid prescription or legally permitted authorization is recorded. Support medicine classification and enforce dispensing restrictions according to applicable local regulations.

7. Medicine Inventory and Stock Management

Integrate the pharmacy module with the existing inventory system.

Medicine information

Every medicine should support:

Medicine ID.
Medicine name.
Generic name.
Brand name.
Medicine category.
Medicine code.
Barcode.
Manufacturer.
Strength.
Dosage form.
Unit of measurement.
Purchase price.
Selling price.
Available quantity.
Minimum stock level.
Maximum stock level.
Batch number.
Expiration date.
Supplier.
Storage location.
Medicine classification.
Prescription requirement.
Status.
Automatic stock deduction

This is one of the most important requirements.

Inventory must automatically decrease after a successful cashier payment and completed dispensing transaction.

Example:

Available stock: 100 Paracetamol tablets.

Customer purchases: 10 tablets.

After successful payment and dispensing:

New available stock = 90 tablets.

Apply this rule to both:

Prescription-based sales.
Walk-in sales.
Stock management rules
Do not reduce stock when a prescription is merely created.
Do not reduce stock when the pharmacist only selects medicines.
Do not reduce stock when an invoice is sent to the cashier.
Reduce stock only when payment and dispensing are successfully confirmed.
Never deduct stock twice for the same transaction.
Cancelled unpaid transactions must not affect stock.
Authorized refunds and physical returns must update inventory appropriately.
Every inventory movement must be recorded.
Use database transactions to prevent inconsistent stock updates.
Prevent concurrent sales from overselling available stock.
Batch and expiration management

Implement batch-level inventory management.

When dispensing medicines:

Identify the available batches.
Prefer the earliest-expiring eligible batch (FEFO).
Never dispense expired batches.
Record the batch number used.
Record the quantity deducted from each batch.
Alert pharmacists about near-expiry medicines.
8. Pharmacy Sales History

Create a complete sales management page.

Display:

Transaction number.
Sale date.
Patient/customer name.
Sale type (Prescription / Walk-In).
Prescription number, if applicable.
Prescribing doctor, if applicable.
Pharmacist.
Medicines sold.
Total quantity.
Subtotal.
Discount.
Tax.
Grand total.
Payment status.
Payment method.
Cashier.
Actions.
Available actions
View transaction details.
View payment details.
Print receipt.
Print prescription dispensing record.
View dispensing history.
View inventory deduction history.
Process authorized refunds.
Export records.

Provide advanced search and filters by date, transaction type, medicine, patient, doctor, pharmacist, cashier, and payment status.

9. Prescription and Pharmacy Document Printing

Implement professional printing functionality.

The pharmacist must be able to print prescription-related documents in:

A5 paper.
A4 paper.

Provide a print preview before printing.

Prescription printout requirements

The printed prescription/dispensing document must include:

Clinic information

Clinic name.
Clinic logo.
Clinic address.
Phone number.
Contact information.

Prescription information

Prescription number.
Prescription date.
Patient name.
Patient ID.
Patient age and gender, where available.
Patient phone number.
Prescribing doctor's full name.
Doctor's department.
Doctor's registration/license information, where available.

Medicine details

No.	Medicine	Strength	Dosage	Frequency	Duration	Prescribed Qty	Dispensed Qty

Also include:

Pharmacist's name.
Dispensing date.
Remaining quantities.
Pharmacist signature.
Doctor signature, where available.
Important instructions.
Prescription status.

Important: The prescribing doctor's full name must always be displayed on prescription printouts. Never replace the doctor information with the pharmacist's name.

Print options

Provide:

Print Original Prescription.
Print Dispensing Record.
Print Pharmacy Receipt.
Print A5.
Print A4.
Download PDF.

For partially fulfilled prescriptions, print only the dispensing information as completed while clearly displaying the remaining quantities and pending medicines.

Do not falsely present partially dispensed medicines as fully dispensed.

10. Daily Sales Report and Statistics

Create a dedicated Pharmacy Reports section.

Daily sales report

Display:

Report date.
Total prescription sales.
Total walk-in sales.
Total number of transactions.
Total medicines sold.
Total gross sales.
Total discounts.
Total taxes.
Total net sales.
Total cash payments.
Total card payments.
Total bank transfers.
Total mobile money payments.
Pending payments.
Refunded transactions.
Net collected revenue.
Sales breakdown

Provide a detailed table:

Medicine	Quantity Sold	Unit Price	Total Sales
Staff performance

Display:

Sales processed by each pharmacist.
Transactions handled by each cashier.
Number of prescriptions dispensed.
Number of walk-in sales.
Total revenue processed by each staff member.
Reports

Provide:

Daily sales report.
Weekly sales report.
Monthly sales report.
Annual sales report.
Custom date-range report.
Medicine sales report.
Prescription fulfillment report.
Walk-in sales report.
Inventory movement report.
Low-stock report.
Expiring medicines report.
Refund report.
Profitability report.

Allow reports to be:

Printed.
Exported to PDF.
Exported to Excel.
Filtered by date.
Filtered by medicine.
Filtered by pharmacist.
Filtered by cashier.

Make sure sales reports use actual completed transactions and distinguish sales value from collected payments and outstanding balances.

11. Medicine Management

Create a medicine management interface.

Features
Add new medicine.
Edit medicine.
View medicine details.
Activate/deactivate medicine.
Search medicines.
Manage medicine categories.
Manage generic and brand names.
Manage suppliers.
Manage purchase prices.
Manage selling prices.
Manage batch numbers.
Manage expiration dates.
Manage stock quantities.
Manage minimum stock levels.
Import medicines from Excel.
Export medicine lists.
Medicine categories

Examples:

Antibiotics.
Analgesics.
Antipyretics.
Antihistamines.
Antimalarials.
Antacids.
Vitamins.
Cardiovascular medicines.
Diabetes medicines.
Dermatological medicines.
Medical supplies.

Allow administrators to configure categories.

12. Purchase and Stock Receiving

Implement pharmacy procurement and stock receiving functionality if it does not already exist.

Features:

Create purchase orders.
Select suppliers.
Add medicines.
Enter purchase quantities.
Enter unit purchase prices.
Record batch numbers.
Record expiration dates.
Receive stock.
Record supplier invoices.
Track purchase history.
Record supplier payments where applicable.
Print purchase documents.

Stock must increase only after stock receiving is confirmed.

Every received batch must be traceable.

13. Returns and Refunds

Implement a controlled medicine return workflow.

Features:

Search original transaction.
Identify purchased medicines.
Select return quantities.
Record return reason.
Record the responsible staff member.
Send refund requests for approval.
Allow cashier/authorized staff to process refunds.
Record refund amount.
Record the returned medicine's condition.
Update inventory only when the medicine is physically verified and approved for restocking.

Do not automatically restock expired, damaged, contaminated, or otherwise unsuitable medicines.

Maintain a full audit trail.

14. Alerts and Notifications

Implement notifications for:

Low-stock medicines.
Out-of-stock medicines.
Expiring medicines.
Expired medicines.
Pending pharmacy payments.
Unfulfilled prescriptions.
Partially dispensed prescriptions.
Failed transactions.
Stock discrepancies.
Medicines awaiting receiving.
Pending refund approvals.

Notifications should be visible on the pharmacy dashboard.

15. User Roles and Permissions

Integrate pharmacy permissions into the existing role-based access control system.

Suggested roles:

Pharmacist
View prescriptions.
Dispense medicines.
Create walk-in sales.
Select prescription medicines.
Send payments to cashier.
View pharmacy sales.
Print pharmacy documents.
View inventory availability.
Senior Pharmacist
All pharmacist permissions.
Approve permitted dispensing exceptions.
Approve stock adjustments.
Review pharmacy reports.
Authorize specified returns.
Cashier
View pharmacy payment requests.
Review payment details.
Process payments.
Print receipts.
Process authorized refunds.
Pharmacy Manager
Manage medicines.
Manage pharmacy inventory.
View sales reports.
View performance statistics.
Manage suppliers and stock receiving.
Review transactions.
Approve authorized adjustments.
Administrator
Configure pharmacy settings.
Manage permissions.
Access all authorized pharmacy records.
View audit logs.

Make permissions configurable rather than hardcoding them.

16. Audit Logs and Security

Every important pharmacy action must be recorded.

Record:

User ID.
Username.
Action performed.
Date and time.
Related prescription number.
Related transaction number.
Medicine involved.
Previous value.
New value.
Reason for changes.

Audit the following operations:

Medicine creation and editing.
Price changes.
Prescription dispensing.
Partial dispensing.
Walk-in sales.
Payment confirmation.
Stock deduction.
Stock adjustment.
Returns.
Refunds.
Prescription cancellation.

Never allow users to silently modify completed financial or inventory transactions.

Protect patient information and restrict access according to user permissions.

17. Important Pharmacy Business Rules

The following rules must be strictly implemented.

A prescription may contain multiple medicines.
The pharmacist can dispense selected medicines only.
The pharmacist can dispense partial quantities.
Unselected medicines must remain pending.
The system must preserve prescription history.
A prescription must not be duplicated when a patient returns for remaining medicines.
Walk-in sales must work independently of doctor prescriptions.
Prescription-only medicines must follow prescription validation rules.
Every sale must be linked to a pharmacist.
Every payment must be linked to a cashier when processed.
Stock must be deducted exactly once after successful payment and dispensing.
Stock must never become negative.
Expired medicines must never be dispensed.
Every medicine must have a traceable batch number.
Cancelled transactions must not deduct inventory.
Refunds must have corresponding financial and inventory records.
All sales must appear in the appropriate reports.
All prescription dispensing actions must retain the original prescribing doctor information.
All monetary calculations must use consistent decimal precision and currency settings.
All operations involving payment and inventory must be transaction-safe.
18. Recommended Pharmacy Module Navigation

Organize the pharmacy module with the following navigation:

Pharmacy Dashboard
Prescription Management
Pending Prescriptions
Partial Dispensing
New Walk-In Sale
Pharmacy Sales
Pending Cashier Payments
Medicine Management
Inventory Management
Batch Management
Stock Receiving
Suppliers
Returns and Refunds
Expiring Medicines
Low-Stock Medicines
Pharmacy Reports
Daily Sales Report
Pharmacy Settings
Audit Logs

Avoid unnecessary duplicate menu items if existing pages already provide the same functionality.

19. UI/UX Design Requirements

Maintain the existing Clinic Management System design language.

The pharmacy module should be:

Modern.
Professional.
Responsive.
Easy to navigate.
Consistent with the existing system.
Suitable for desktop, tablet, and mobile.

Use:

Searchable medicine tables.
Clear status indicators.
Pagination.
Advanced filtering.
Confirmation dialogs.
Loading states.
Empty states.
Error messages.
Success notifications.
Print previews.
Interactive dashboard charts.
Prescription dispensing interface

Design a user-friendly interface with:

Patient information at the top.
Prescribing doctor information clearly visible.
Prescription details.
Selectable medicine rows.
Quantity input for each medicine.
Available stock indicators.
Remaining prescription quantity.
Selected items subtotal.
Send to Cashier button.

Make the interface easy for pharmacists to use during busy pharmacy operations.

20. Database and Backend Requirements

Inspect the current database before introducing new tables.

Reuse existing entities wherever possible.

Where needed, implement appropriate relationships for:

Medicines.
Medicine categories.
Medicine batches.
Suppliers.
Purchase orders.
Stock receiving.
Prescriptions.
Prescription items.
Dispensing transactions.
Dispensing transaction items.
Pharmacy sales.
Pharmacy sale items.
Cashier payment requests.
Payment records.
Refunds.
Stock movements.
Audit logs.
Data integrity
Use foreign keys.
Use appropriate database indexes.
Use database transactions.
Prevent duplicate payment records.
Prevent duplicate inventory deductions.
Validate all inputs on the backend.
Use atomic stock updates.
Preserve historical prescription and transaction data.
Do not delete completed transaction records.

Implement appropriate API endpoints and backend business logic following the project's existing architecture.

21. Integration With Existing Clinic Modules

The pharmacy must integrate properly with:

Patient Management.
Doctor Consultation.
Prescription Management.
Appointment Management, where applicable.
Laboratory and other clinical modules only where relevant.
Billing and Invoicing.
Cashier.
Inventory.
User and Role Management.
Notifications.
Reporting.
Integration workflow

Doctor creates prescription → Pharmacist reviews prescription → Pharmacist selects medicines → System calculates selected items → Pharmacist sends to cashier → Cashier confirms payment → Pharmacist dispenses medicines → Stock is deducted → Prescription status is updated → Receipt and dispensing records are generated → Sales reports are updated.

For walk-in customers:

Walk-in customer → Pharmacist selects medicines → System checks inventory → Pharmacist sends to cashier → Cashier confirms payment → Pharmacist dispenses medicines → Stock is deducted → Receipt is generated → Sales reports are updated.

22. Testing and Quality Assurance

Do not consider the pharmacy module complete until the following scenarios have been tested.

Test 1: Full prescription purchase
Doctor prescribes four medicines.
Pharmacist selects all four.
Pharmacist sends them to cashier.
Cashier confirms payment.
Pharmacist completes dispensing.
Verify that all four medicines are deducted from stock.
Verify that the prescription becomes Fully Dispensed.
Test 2: Partial prescription purchase
Doctor prescribes four medicines.
Pharmacist selects only two.
Cashier confirms payment.
Pharmacist completes dispensing.
Verify that only the two selected medicines are deducted from stock.
Verify that the remaining two medicines remain pending.
Verify that the prescription becomes Partially Dispensed.
Test 3: Partial quantity purchase
Doctor prescribes 20 tablets.
Customer purchases only 10.
Verify that stock decreases by 10.
Verify that 10 prescribed tablets remain available for future dispensing.
Test 4: Walk-in sale
Pharmacist creates a walk-in sale.
Adds three different medicines.
Sends transaction to cashier.
Cashier confirms payment.
Verify that all purchased quantities are deducted.
Verify that the transaction appears in daily sales reports.
Test 5: Unpaid transaction
Pharmacist sends medicines to cashier.
Cashier does not confirm payment.
Verify that stock is not deducted.
Verify that the transaction remains pending.
Test 6: Duplicate payment prevention
Attempt to process the same payment twice.
Verify that duplicate payments and stock deductions are prevented.
Test 7: Insufficient stock
Attempt to sell more medicine than available.
Verify that the transaction is blocked.
Test 8: Expired medicine
Attempt to dispense an expired batch.
Verify that the system prevents dispensing.
Test 9: Prescription printing
Print an A4 and A5 dispensing document.
Verify that the prescribing doctor's full name is displayed.
Verify that patient and medicine details are correct.
Test 10: Reports
Complete prescription sales and walk-in sales.
Verify that daily sales, revenue, quantities, and payment statistics are accurate.
Test 11: Refund and return
Process an authorized refund.
Verify the financial records.
Verify inventory is updated only for approved, physically returned stock.
Test 12: Concurrent sales
Two pharmacists attempt to sell the same remaining stock.
Verify that the system prevents overselling.
23. Final Implementation Instructions

IMPORTANT: Implement this as a complete working feature, not just a frontend design.

Follow these instructions:

Inspect the existing project structure.
Identify the current pharmacy, prescription, inventory, billing, and cashier implementations.
Identify existing database models and relationships.
Prepare a clear implementation plan.
Implement the required frontend interfaces.
Implement backend APIs and business logic.
Implement database migrations only where needed.
Connect all pharmacy workflows to the existing cashier and inventory systems.
Implement role-based permissions.
Implement reporting and statistics using actual database records.
Implement A4/A5 print layouts.
Test all critical business workflows.
Fix any errors introduced by the changes.
Ensure existing clinic functionality continues to work.
Final acceptance criteria

The pharmacy module must successfully support:

Prescription-based medicine sales.
Partial prescription fulfillment.
Selection and deselection of individual prescription medicines.
Partial medicine quantities.
Walk-in customer medicine sales.
Pharmacist-to-cashier payment integration.
Automatic stock deduction after successful payment and dispensing.
Batch and expiration tracking.
A4 and A5 prescription/dispensing printing.
Prescribing doctor information on printed documents.
Pharmacy receipts.
Daily sales reports.
Weekly and monthly statistics.
Medicine inventory management.
Stock alerts.
Returns and refunds.
Pharmacy performance reports.
Role-based permissions.
Complete audit trails.

MOST IMPORTANT: Every feature must work end-to-end with the existing Clinic Management System. Do not leave buttons non-functional, use fake statistics, create disconnected demo data, or implement frontend-only functionality. Ensure that database records, payment transactions, prescription fulfillment, inventory deductions, and reports remain consistent and accurate.