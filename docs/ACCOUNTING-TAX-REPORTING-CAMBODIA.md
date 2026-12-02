# Cambodia Bar & Restaurant Tax Reporting — BackStreet Riverside

**Date:** 2 December 2026  
**Project:** BackStreet Riverside POS / SmallTownOS  
**Status:** Planned research and reporting requirement — not implemented; tax details require verification before filing.

## Purpose

Prepare a consistent monthly reporting package for a bar and restaurant in Phnom Penh, Cambodia, using POS sales, payment reconciliation, purchasing, expenses, payroll and inventory records. The goal is to give the accountant clean source data and allow management to compare filed figures against actual POS activity.

## Official tax reporting to investigate

The General Department of Taxation (GDT) is the official authority. The following forms were identified in preliminary research and must be checked against the current GDT forms and the business's taxpayer classification before use:

- Monthly VAT return (reported as Form 07 01).
- Tax on Salary (reported as Form TOS 01).
- Withholding Tax (reported as Form WT 03).
- Total Monthly Tax Return (reported as TTR001).
- Annual Tax on Income declaration.

A restaurant tax-declaration sample dated 2018 was also identified as a possible illustration of bookkeeping structure. Treat it as historical only: do not reuse its rates, thresholds, forms or filing instructions without current confirmation.

**Verification required:** Confirm the current form names/numbers, filing deadlines, tax rates, taxable/exempt treatment, and applicable taxes with GDT or a qualified Cambodian tax accountant. Confirm whether BackStreet Riverside is registered as a small, medium or large self-assessment taxpayer and whether it is VAT-registered. The applicable requirements depend on registration and business circumstances.

## Proposed POS/accounting workbook

Create one Excel/Google Sheets reporting workbook with these tabs:

| Tab | Required information |
|---|---|
| Daily Sales | Business date, sales by category (food, beer, wine, spirits, cocktails), discounts, voids, refunds and net sales |
| VAT Sales | Taxable sales, applicable VAT, sales excluding VAT, tax category and source transaction totals |
| Payment Reconciliation | Cash, ABA/QR, card and other tenders; POS totals compared with actual deposits/statements |
| Purchases | Supplier, invoice number/date, product, quantity, unit, purchase price and VAT details where applicable |
| Expenses | Date, supplier/payee, category, amount, payment method, receipt/invoice attachment and tax treatment |
| Payroll | Employee, salary, allowances, deductions and applicable salary-tax details |
| Withholding Tax | Payee, payment type, gross amount, applicable withholding treatment, amount withheld and certificate/payment reference |
| Monthly Summary | Revenue, discounts/refunds, expenses, gross profit, net result and tax-reporting totals |
| Inventory | Opening stock, purchases/receipts, transfers, usage/sales, wastage and closing stock |

## POS integration requirements

- Use the existing POS as the sales source; do not create a duplicate manual sales ledger.
- Preserve the established 08:00–07:59 business-day boundary.
- Separate sales by product/category and tax treatment, rather than assuming every item has identical treatment.
- Reconcile cash, ABA/QR and card totals against actual bank/payment-provider statements. Bank statements remain the final reconciliation authority.
- Link purchases and expenses to supplier invoices/receipts where available.
- Keep original transaction records and adjustments for auditability; avoid duplicate entries.
- Support a monthly export for the accountant, with source totals and reconciliation differences visible.
- Do not automatically submit tax returns or calculate final tax liabilities until rules and taxpayer classification have been verified.

## Questions to resolve before implementation

1. Is BackStreet Riverside registered as a VAT-registered self-assessment taxpayer?
2. What is its GDT taxpayer classification: small, medium or large?
3. Which tax types and filing obligations apply to its food, beer, wine, spirits and other services?
4. What are the current official forms, filing deadlines and accepted submission process?
5. Which source records does the accountant require for each monthly declaration?

## Next actions

1. Obtain the business's current GDT registration/tax patent details and confirm taxpayer classification.
2. Ask the accountant to confirm current GDT forms and tax treatments in writing.
3. Collect a sample month of POS sales, payment settlement statements, supplier invoices, expense receipts and payroll data.
4. Design the workbook/export format around those verified requirements.
5. Review the monthly report against the accountant's filed declaration and reconcile variances.

**Important:** This document records a planning direction, not tax advice or a completed compliance review. Historical sample forms and preliminary form references are not authority for current filing.
