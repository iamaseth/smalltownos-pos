# BackStreet Riverside — Cambodia Tax Reporting Module
**Status:** Implementation specification; not yet implemented in the live Lovable POS  
**Date:** 2 December 2026  
**Target application:** SmalltownOS POS — Lovable project `d80fe793-ea84-405a-800a-aba630890128`  
**Reference repository:** `iamaseth/smalltownos-pos` (FloCafe reference/source library, not the live Lovable application)

## Product objective

Add a **Reports → Cambodia Tax & Accounting** area to the actual SmalltownOS POS. It must turn operational POS, payment, purchasing, expense, payroll and inventory records into an accurate monthly accountant package and guide the user through the appropriate Cambodia GDT reporting workflow.

Do not confuse this reference repository with the live Lovable POS. This file is a handover/specification for implementation in the Lovable application. Do not claim the live POS has changed until the feature is built and tested there.

## Critical design rules

1. **Backend/database is authoritative.** Never calculate tax or accounting totals only in the browser.
2. **No guessed tax rules.** Do not hard-code VAT, specific tax, withholding, salary-tax rates, thresholds, tax exemptions or deadlines until confirmed against current GDT guidance and the restaurant's actual taxpayer registration.
3. **Tax profile first.** Setup must record TIN, legal entity, business activity, address, taxpayer classification, VAT registration status, tax registration effective dates, reporting currency, branches and accountant-approved tax obligations.
4. **Configurable and versioned rules.** Keep rates, categories, effective dates, inclusivity/exclusivity and rounding in an admin-managed configuration with audit history. Changes must not rewrite historical finalized transactions.
5. **Source traceability.** Every report number must drill down to source bills, refunds, payments, invoices, expense records, payroll or stock adjustments.
6. **Reconciliation before filing.** Show unresolved differences and missing documents; never silently balance or discard them.
7. **Role security.** Cashier may enter permitted operational records; manager/owner may review reports; tax setup and period locking are owner/admin-only. Accountant export access must be explicitly granted.
8. **Not an e-filing system.** Generate accountant-ready data and declaration guidance. Do not submit returns to GDT or represent a report as an official filed declaration.

## Navigation and user journey

Add a Reports section with:
- Daily Operations
- Sales & VAT Summary
- Payment Reconciliation
- Purchases & Input Tax
- Expenses
- Payroll & Tax on Salary
- Withholding Tax
- Inventory & Cost of Goods
- Monthly Tax Package
- Tax Setup & Reporting Guide (owner-only)

Monthly workflow:
1. Select reporting month and branch.
2. Run pre-close checks.
3. Resolve missing records, unclassified products and payment differences.
4. Review each report and source drill-down.
5. Mark reviewed sections complete.
6. Lock the month (owner-only); reopening requires reason and audit entry.
7. Export accountant package (XLSX + CSV + PDF summary if supported).
8. Record accountant confirmation and filed-return reference/date manually.

## Reports and data requirements

### 1. Daily sales ledger
- Business date follows the existing BackStreet business-day boundary: 08:00 to 07:59.
- Gross sales, item/order discounts, refunds, voids, net sales, service/packaging/delivery charges, tax components and net collected.
- Sales by category and product: food, beer, wine, spirits, cocktails, soft drinks and other configured categories.
- Distinguish paid, unpaid/open, cancelled, voided and refunded transactions.
- Preserve bill-level and line-level source IDs.

### 2. Sales tax / VAT summary
- Sales grouped by configured tax category and rate, including taxable base, tax amount and gross total.
- Separate taxable, exempt, zero-rated and unclassified categories only where the accountant confirms those classifications apply.
- Show inclusive/exclusive pricing treatment and tax calculation basis.
- Unclassified products must appear in a prominent exception list; never silently assign a rate.
- Separate refunds/credit adjustments and show their attribution policy.
- Provide a reconciliation to finalized POS sales.

### 3. Payment reconciliation
- Cash, ABA/KHQR, card and each configured payment method.
- POS tender totals, refunds, expected deposits, actual bank/QR/card settlement amounts, settlement date/reference and variance.
- Distinguish payment method from bank deposit.
- Unmatched settlement and cash variance list with notes and responsible user.

### 4. Purchases and input-tax records
- Supplier, invoice number/date, product, quantity, purchase unit, unit cost, total, VAT shown on invoice, supplier TIN if available, attachment and payment status.
- Keep supplier invoice tax separate from POS sales tax.
- Flag missing/duplicate invoices and invoices without sufficient tax details.
- Do not assume all purchases qualify for input VAT credit.

### 5. Expenses
- Expense category, vendor/payee, date, amount, currency, payment method, receipt/invoice, tax fields where present, approval and recorder.
- Link petty cash/register purchases and supplier purchase orders where possible.
- Flag missing receipt, missing supplier details and cash drawer movements that lack an expense record.

### 6. Payroll and Tax on Salary
- Employee, salary period, gross salary, allowances/benefits, deductions and relevant employee tax profile fields.
- Calculate only after current rules, employee residency and required inputs are approved by accountant.
- Export payroll detail separately with access restrictions.

### 7. Withholding tax
- Record payment to payee, payment nature, gross amount, date, supplier/recipient tax details, withholding category/rate as approved, withheld amount, certificate/payment reference and supporting document.
- Do not infer a withholding obligation from vendor type alone.

### 8. Inventory / cost of goods
- Opening stock + purchases/receipts + transfers - sales usage - wastage/adjustments = closing stock.
- Support purchase units and pack conversions (e.g. one case contains 10 packets/bottles) and preserve base units.
- Report stock value and COGS separately from tax return calculations unless accountant confirms the mapping.

### 9. Monthly summary
- Revenue, discounts, refunds, sales by category, tax summary, payment reconciliation, purchases, expenses, payroll, inventory/COGS, exceptions and net operating result.
- Keep accounting profit and taxable income clearly separate. POS operational totals are not a substitute for a full tax computation.

## Tax declaration guide

Provide a mapping/reference panel, not automatic filing:
- Monthly VAT return — GDT Form 07 01 (verify current form/version and applicability).
- Tax on Salary — Form TOS 01 (verify current form/version and applicability).
- Withholding Tax — Form WT 03 (verify current form/version and applicability).
- Total Monthly Tax Return — Form TTR001; branch return TTRB001 where applicable (verify current form/version).
- Annual Tax on Income declaration and any other applicable returns — confirm with accountant.

The GDT official document/form library is the source of current forms: https://www.tax.gov.kh/gdtwebsiteweb/en/document-form
Official GDT monthly return examples identify TTR001 and TTRB001 and list tax types including salary tax, withholding tax, VAT and other possible taxes. This does not establish that every tax applies to this restaurant. Verify current instructions and filing dates at https://www.tax.gov.kh/en/ and with the accountant.

The guide should show for each confirmed obligation:
- Applicable? yes/no/pending accountant confirmation.
- Reporting period and due date (configurable; source and last-verified date required).
- POS report(s) supplying supporting figures.
- Additional records required outside POS.
- Official GDT form link.
- Accountant review status and filed reference.

## Pre-close validation checklist

Block period locking/export as a **tax-ready package** while critical items remain unresolved; allow an explicitly labelled draft export:
- Taxpayer profile incomplete or unverified.
- Products without accountant-approved tax category.
- Transactions with missing tax snapshots or inconsistent totals.
- Refunds/voids without traceable original transaction and reason.
- Payment totals not reconciled to POS collected totals.
- Missing supplier invoices/receipts where required.
- Expense or payroll records incomplete.
- Inventory unit conversions or stock adjustments unresolved.
- Duplicate invoice numbers or suspected duplicate expense records.
- Month already locked or reopened without reason.

Warnings must identify exact record, reason, owner and action needed. Preserve an audit log of resolutions.

## Setup wizard — required inputs before tax calculations are activated

Ask the owner/accountant to supply and verify:
1. GDT registration certificate / TIN and taxpayer classification (small, medium, large, general/other as shown by current GDT registration).
2. VAT registration certificate/status and effective date.
3. Registered business name, legal form, address, main activity and branch details.
4. Confirmed tax obligations for restaurant sales, beer/alcohol, food, services, payroll, rent and supplier payments.
5. Accountant-approved product/category mapping and tax-inclusive/exclusive price treatment.
6. Current rates, effective dates, rounding rules and filing deadlines, with source documents.
7. Accountant contact/reviewer and report format requirements.

If an input is missing, the system may still generate operational sales and reconciliation reports, but must label tax outputs **Not configured / Not approved for filing**.

## Suggested implementation phases

**Phase 1 — Data integrity and operational reports**
- Confirm source tables and existing reports.
- Build daily/monthly sales, refunds and payment reconciliation.
- Add export and source drill-down.
- Ensure the existing 08:00–07:59 business day is applied consistently.

**Phase 2 — Tax profile and classification**
- Build owner-only tax setup.
- Add product/category tax mapping and effective-dated rules.
- Add unclassified-product exception handling.
- Accountant signs off configuration before calculations are enabled.

**Phase 3 — Accountant package**
- Add purchase, expense, payroll and withholding reports.
- Build monthly close checklist, audit log and period lock.
- Export consistent XLSX/CSV package with declaration mapping.

**Phase 4 — Review and verification**
- Test with a closed historical month.
- Reconcile every output to POS source records and bank/payment statements.
- Have the Cambodian accountant compare the package with actual GDT declarations.
- Do not label the module tax-compliant until the accountant has signed off.

## Reference architecture note

The FloCafe reference repository contains a backend-authoritative tax engine, data-only country tax packs, immutable transaction tax snapshots, a tax-components report and an owner-only daily-sales export. See:
- `docs/architecture/taxation.md`
- `docs/reference/tax-packs.md`
- `docs/reference/daily-sales-export.md`

These are useful design references only. The live SmalltownOS POS is the Lovable project above; implement the approved feature there and preserve the accounting boundary with Emerald Ledger where relevant.

## Acceptance criteria

- Owner can configure the verified business tax profile without editing code.
- No unapproved tax rate or classification is silently applied.
- Reports reconcile to underlying finalized transactions and payment records.
- Each figure can be traced to source records.
- Monthly accountant package can be exported with clear draft/reviewed status.
- A month can be locked and safely reopened with a logged reason.
- User guidance distinguishes POS supporting reports from official GDT declarations.
- Khmer/English UI labels are supported.
- Tests cover business-day boundaries, refunds, discounts, split bills, mixed tax categories, unclassified items, payment variances, permissions and period locking.
