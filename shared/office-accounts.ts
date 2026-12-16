/**
 * BackStreet chart of accounts, from the sheet "BackStreet chart of accounts — mapped to the GDT
 * tax forms" (Keep, Rename, Move and Add rows; retired accounts are left out).
 * Assumed: a standard Phnom Penh restaurant in the self-declaration regime. Lines are from the
 * GDT annual return FORM TOI 01 (A = balance sheet, B = income statement).
 */
export type AccountType = 'Asset' | 'Liability' | 'Equity' | 'Revenue' | 'Expense';

export interface OfficeAccount {
  code: string;
  name: string;
  type: AccountType;
  toi: string | null;
  monthly: string | null;
  khmer: string | null;
  /** Heading only: nothing is booked to it. */
  heading?: true;
}

const a = (code: string, name: string, type: AccountType, toi: string | null, monthly: string | null = null, khmer: string | null = null, heading?: true): OfficeAccount =>
  ({ code, name, type, toi, monthly, khmer, ...(heading ? { heading } : {}) });

export const OFFICE_ACCOUNTS: OfficeAccount[] = [
  a('10000', 'Cash', 'Asset', 'A21', null, 'ប្រាក់', true),
  a('10100', 'Cash on hand – USD', 'Asset', 'A21', null, 'ប្រាក់ក្នុងដៃ'),
  a('10105', 'Cash on hand – riel', 'Asset', 'A21'),
  a('10110', 'Riverside cash drawer', 'Asset', 'A21'),
  a('10150', 'Safe – envelopes not yet banked', 'Asset', 'A21'),
  a('10200', 'Bank', 'Asset', 'A22', null, 'ធានាគារ', true),
  a('10210', 'ABA bank account (card machine)', 'Asset', 'A22'),
  // BackStreet Riverside has two ACLEDA accounts, one per shift QR (16 Dec 2026).
  a('10215', 'ACLEDA – evening shift QR (…6863-12)', 'Asset', 'A22'),
  a('10216', 'ACLEDA – day shift QR (…6863-23)', 'Asset', 'A22'),
  a('10220', 'Card payments waiting', 'Asset', 'A26'),
  a('10230', 'QR payments waiting', 'Asset', 'A26'),
  a('11000', 'Accounts receivable', 'Asset', 'A18', null, 'គណនីត្រូវទទូល'),
  a('11500', 'Staff advances and other receivables', 'Asset', 'A19'),
  a('12000', 'Food and drink stock', 'Asset', 'A14', null, 'សន្និធិ'),
  a('13000', 'Prepaid expenses', 'Asset', 'A20'),
  a('13100', 'Rent deposit with landlord', 'Asset', 'A12'),
  a('14300', 'VAT paid on purchases (input VAT)', 'Asset', 'A24', 'VAT', 'VAT ចូល'),
  a('14600', 'VAT credit carried forward', 'Asset', 'A24', 'VAT'),
  a('14700', 'Prepayment of tax on income paid', 'Asset', 'A23', 'Prepayment of tax on income'),
  a('15000', 'Kitchen and bar equipment', 'Asset', 'A7'),
  a('15100', 'Renovation of the rented shop', 'Asset', 'A5'),
  a('15900', 'Accumulated depreciation', 'Asset', 'A7'),
  a('20000', 'Accounts payable (suppliers)', 'Liability', 'A46', null, 'គណនីត្រូវសង'),
  a('21000', 'Salaries to pay', 'Liability', 'A48'),
  a('22000', 'Loans from partners', 'Liability', 'A38'),
  a('23100', 'VAT payable', 'Liability', 'A51', 'VAT', 'VAT ត្រូវសង'),
  a('23300', 'VAT charged on sales (output VAT)', 'Liability', 'A51', 'VAT', 'VAT ចេញ'),
  a('23400', 'Withholding tax to pay', 'Liability', 'A51', 'Withholding tax'),
  a('23500', 'Salary tax to pay', 'Liability', 'A51', 'Tax on salary'),
  a('23600', 'Income tax to pay', 'Liability', 'A50'),
  a('24000', 'Prepaid customer balances', 'Liability', 'A47'),
  a('39000', "Owner's equity", 'Equity', 'A29', null, 'ប្រាក់ទុនម្ចាស់', true),
  a('39004', 'Starting capital', 'Equity', 'A30', null, 'ប្រាក់ទុនចាប់ផ្តើម'),
  a('39005', 'Retained earnings', 'Equity', 'A35'),
  a('39006', "Owner's draw", 'Equity', 'A30', null, 'ការដកលុយរបស់ម្ចាស់'),
  a('39007', 'Owner and partner contributions', 'Equity', 'A30', null, 'ការថែមលុយរបស់ម្ចាស់'),
  a('40100', 'Food sales', 'Revenue', 'B1', 'VAT; Prepayment of tax on income'),
  a('40200', 'Drink sales', 'Revenue', 'B2', 'VAT; Prepayment of tax on income'),
  a('43000', 'Service charge', 'Revenue', 'B3', 'VAT; Prepayment of tax on income'),
  a('48000', 'Sales returns and voids', 'Revenue', 'B1', 'VAT'),
  a('49000', 'Sales discounts', 'Revenue', 'B1', 'VAT', 'ចុះថ្លៃលក់'),
  a('49999', 'Uncategorized income', 'Revenue', 'B21'),
  a('80000', 'Interest income', 'Revenue', 'B15', null, 'ចំណូលការប្រាក់'),
  a('80500', 'Exchange gain (USD / riel)', 'Revenue', 'B19'),
  a('50000', 'Cost of food and drinks sold', 'Expense', 'B5', null, 'ថ្លៃដើមទំនិញដែលបានលក់'),
  a('50100', 'Spices and seasonings', 'Expense', 'B5', null, 'គ្រឿងទេស'),
  a('50200', 'Vegetables and fruit', 'Expense', 'B5', null, 'បន្លែផ្លែឈើ'),
  a('50300', 'Meat', 'Expense', 'B5', null, 'ប្រភេទសាច់'),
  a('50009', 'Stock lost', 'Expense', 'B5', null, 'សន្និធិដែលបាត់បង'),
  a('50010', 'Stock spoiled / thrown out', 'Expense', 'B5', null, 'សន្និធិដែលបានចោល'),
  a('50012', 'Staff and owner meals', 'Expense', 'B23', 'Tax on salary (fringe benefits)'),
  a('58000', 'Purchase discounts', 'Expense', 'B5', null, 'ចុះថ្លៃពីការទិញ'),
  a('59000', 'Purchase returns', 'Expense', 'B5'),
  a('61000', 'Rent', 'Expense', 'B27', 'Withholding tax (10%)', 'ជួលហាង'),
  a('61100', 'Electricity, water and gas', 'Expense', 'B24', null, 'ចំណាយទឹកភ្លើង'),
  a('61200', 'Repairs and maintenance', 'Expense', 'B28', 'Withholding tax (15%) if no VAT invoice'),
  a('61300', 'Card fees', 'Expense', 'B30'),
  a('61400', 'Supplies and cleaning', 'Expense', 'B41', null, 'សម្ភារះផ្សេងៗ'),
  a('61500', 'Bad debts written off', 'Expense', 'B35', null, 'ចំណាយលើបំណុលទារមិបាន'),
  a('61600', 'Bank charges', 'Expense', 'B41'),
  a('61700', 'Advertising and marketing', 'Expense', 'B30'),
  a('61800', 'Transport and delivery', 'Expense', 'B26'),
  a('61900', 'Taxes and licences', 'Expense', 'B31'),
  a('62000', 'Staff salaries', 'Expense', 'B23', 'Tax on salary', 'ប្រាក់ខែបុគ្គលិក'),
  a('63500', 'Depreciation', 'Expense', 'B36', null, 'ចំណាយលើរំលួស'),
  a('63600', 'Cash over / short', 'Expense', 'B41'),
  a('69999', 'Uncategorized expense', 'Expense', 'B41'),
  a('79000', 'VAT that cannot be claimed', 'Expense', 'B31'),
  a('90000', 'Interest expense', 'Expense', 'B43', null, 'ចំណាយការប្រាក់'),
  a('90500', 'Exchange loss (USD / riel)', 'Expense', 'B39'),
  a('95000', 'Income tax', 'Expense', 'B47'),
];

export const ACCOUNT_BY_CODE = new Map(OFFICE_ACCOUNTS.map((x) => [x.code, x]));

/** Accounts something can be booked to (not headings). */
export const BOOKABLE = new Set(OFFICE_ACCOUNTS.filter((x) => !x.heading).map((x) => x.code));
