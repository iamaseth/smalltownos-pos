'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { BankCheck } from '@/components/reports/BankCheck';
import { SalesReportView } from '@/components/office/SalesReport';
import { PartnersView } from '@/components/office/Partners';
import { StaffAccessView } from '@/components/office/StaffAccess';
import { SignInsView } from '@/components/office/SignIns';
import { RegisterComputers } from '@/components/office/RegisterComputers';
import { StaffMessagesView } from '@/components/office/StaffMessages';
import { EventsView } from '@/components/office/Events';
import { ActsView } from '@/components/office/EventActs';
import { TalentPay } from '@/components/payables/TalentPay';
import { PromotionsView } from '@/components/office/Promotions';
import { ShiftProfitView } from '@/components/office/ShiftProfit';
import { HelpUsageView } from '@/components/office/HelpUsage';
import { PersonShifts, type CashierShift } from '@/components/office/CashierShifts';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { SalariesCard } from '@/components/staff/StaffPay';
import { WhoWePayCard } from '@/components/payables/WhoWePay';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CalendarDays, CheckCircle2, ChevronLeft, ChevronRight, Lock, RefreshCw } from 'lucide-react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';

/* ── Types (from GET /api/office/day) ─────────────────────────────────── */

type TicketStatus = 'ok' | 'tip' | 'together' | 'no_money' | 'not_uploaded' | 'bank_got_it' | 'to_verify' | 'shift_short' | 'shift_over' | 'shift_open' | 'not_counted';
type ShiftCash = 'balanced' | 'short' | 'over' | 'open' | 'not_counted';
type ProblemKind = 'no_money' | 'rung_wrong' | 'shift' | 'bank';
interface Explanation { id: number; reason: string; reasonLabel: string; note: string | null; by: string; at: string; alsoKeys: string[]; auto?: boolean }
/** What every line that can need checking carries. */
/** "Maybe the same guest": the other line (bank payment or ticket), minutes from the ticket, extra the bank got. */
interface Maybe { key: string; time: string; amount: number; currency: string; minutes: number; extraUsd: number; table?: string; cashier?: string }
interface Checkable { key: string; problem?: ProblemKind; explanation?: Explanation; links?: string[]; maybe?: Maybe[] }
interface Ticket extends Checkable {
  paidOut?: string;
  billId: number; lineIndex: number; time: string; order: string; table: string; takenBy: string;
  method: 'cash' | 'card' | 'qr' | 'other'; methodLabel: string; amount: number; status: TicketStatus;
  bank?: { time: string; amount: number; currency: string };
}
interface Shift extends Checkable {
  sessionId: number | null; cashier: string; opened: string | null; closed: string | null;
  part?: 'morning' | 'night' | null;
  cash: { status: ShiftCash; expectedUsd: number | null; countedUsd: number | null; differenceUsd: number | null; differenceKhr: number | null; reviewed: boolean };
  totals: { cash: number; card: number; qr: number; other: number };
  counts: { tickets: number; ok: number; toVerify: number; notMatched: number; inShiftOff: number };
  tickets: Ticket[];
  banked?: { depositId: number; on: string; bank: string };
}
interface BankLine extends Checkable { depositId: number | null; time: string; amount: number; currency: string; status: 'bank_only' | 'large' }
interface Day {
  date: string;
  bankCoverage: { first: string | null; last: string | null; messages: number };
  summary: {
    cash: { expectedUsd: number; countedUsd: number; differenceUsd: number; shifts: number; shiftsOff: number; open: number };
    card: { total: number; tickets: number };
    qr: { total: number; tickets: number; matched: number; noMoney: number; notUploaded: number };
    bank: { noTicket: number; noTicketUsd: number; rungAsOther: number };
    tickets: { all: number; ok: number; toVerify: number; notMatched: number };
    problems: number;
    explained: number;
    money: {
      salesUsd: number; cashUsd: number; qrUsd: number; rungAsCashUsd: number; shortUsd: number;
      state: 'balanced' | 'mixup' | 'short' | 'over';
      cardWaitingUsd: number; cardWaiting: number; cashNotCounted: number; qrNotUploaded: number;
    };
  };
  reasons: Record<ProblemKind, { code: string; label: string }[]>;
  shifts: Shift[];
  bankOnly: BankLine[];
}

type WeekState = 'done' | 'to_check' | 'waiting' | 'empty' | 'future';
interface WeekDay { date: string; sales: number; cash: number; card: number; qr: number; tickets: number; problems: number; explained: number; waiting: number; state: WeekState ; short: number; money: 'balanced' | 'mixup' | 'short' | 'over' | 'none' }
interface Week { start: string; end: string; today: string; days: WeekDay[] }

interface Envelope { sessionId: number; cashier: string; date: string; part?: 'morning' | 'night'; closedAt: string | null; usdCents: number; khrRiel: number }
interface Deposit {
  id: number; bank: 'ABA' | 'ACLEDA'; on: string; usdCents: number; khrRiel: number; expectedUsdCents: number; expectedKhrRiel: number;
  note: string | null; by: string; at: string; shifts: { sessionId: number; cashier: string; date: string; usdCents: number; khrRiel: number }[];
  receipts?: { index: number; usdCents: number; khrRiel: number }[];
}
interface Suggestion { from: string; to: string; salesCents: number; expectedCents: number; diffCents: number; matches: boolean }
interface CardPayout {
  depositId: number; date: string; time: string; amountCents: number;
  confirmed?: { id: number; from: string; to: string; salesCents: number; feeCents: number; note: string | null; by: string };
  suggestion?: Suggestion | null;
}
interface CardPage { feePercent: number; senders: string[]; payouts: CardPayout[]; waiting: { date: string; salesCents: number }[]; today: string }
interface DepositsPage { inSafe: Envelope[]; deposits: Deposit[]; today: string; start: string | null; rate?: number }

/* ── Words (kept together so they are easy to translate later) ─────────── */

const COPY = {
  title: 'Office',
  sub: 'Owner only · day check',
  pos: 'POS',
  today: 'Today',
  yesterday: 'Yesterday',
  pickDate: 'Pick a date',
  refresh: 'Refresh',
  loading: 'Loading…',
  ownerOnly: 'Office is for the owner only.',
  loginFirst: 'Log in to open Office.',
  otherUser: 'You are logged in as someone else on this computer.',
  loginOwner: 'Log in as the owner',
  backToPos: 'Back to the POS',
  couldNotLoad: 'Could not load this day.',
  cash: 'Cash',
  card: 'Card',
  qr: 'QR',
  bankNoTicket: 'Bank money with no ticket',
  toVerify: 'To verify',
  ok: '✓ Proven',
  okTip: '✓ Proven + tip',
  okTogether: '✓ Proven · paid together',
  opened: 'opened the shift',
  closed: (n: number, cash: string) => `closed · ${n} tickets · cash ${cash}`,
  bankWho: 'Bank',
  explain: 'Explain',
  explained: (reason: string) => `✓ Explained: ${reason}`,
  quoted: (note: string) => `“${note}”`,
  by: (name: string) => (name ? `· ${name}` : ''),
  undo: 'Undo',
  save: 'Save',
  cancel: 'Cancel',
  pickReason: 'Reason',
  noteLabel: 'Note',
  noteOptional: 'Note (optional)',
  noteNeeded: 'Write a short note',
  alsoCloses: (what: string) => `Also closes: ${what}`,
  maybe: {
    titleTicket: 'Maybe this one?',
    titleBank: 'Maybe this ticket?',
    bank: 'Bank',
    ticket: 'Ticket',
    at: 'at',
    sameTime: 'same time',
    earlier: (n: number) => `${n} min earlier`,
    later: (n: number) => `${n} min later`,
    more: (amt: string) => `${amt} more (tip)`,
    same: 'same amount',
    yes: 'Yes, same guest',
    no: 'No, explain it another way',
    hint: 'Bank money with no ticket during this shift (or an hour around it), the same amount up to $3 more. Nothing is paired until you tap Yes.',
  },
  alsoClosed: (what: string) => `· also closed ${what}`,
  linkShift: (who: string, diff: number) => `${who.charAt(0).toUpperCase()}${who.slice(1)}'s shift ${diff < 0 ? 'short' : 'over'} ${usd(Math.abs(diff))}`,
  linkTicket: (time: string, table: string, amount: string) => `${table} ${amount} at ${time}`,
  explainedCount: (n: number) => `${n} explained`,
  viewDay: 'Day',
  viewWeek: 'Week',
  viewDeposits: 'Deposits',
  viewCard: 'Card',
  viewMoney: 'Money out',
  viewBank: 'Bank',
  viewBooks: 'Books',
  pages: { bankrec: 'Bank reconciliation', sales: 'Sales check', payables: 'Payables', cashiers: 'Cashiers', receivables: 'Receivables', partners: 'Partners', reports: 'Reports', tax: 'Tax', accounting: 'Accounting', computers: 'Computers', events: 'Events', access: 'Staff access', messages: 'Messages', help: 'Help use' } as Record<string, string>,
  pc: {
    title: 'Computers that can use the owner login',
    intro: 'With approval on, a new computer that signs in with the owner email and password has to wait until you approve it here. Staff PIN logins, phones, the kitchen screen and the deposit app are not affected.',
    offNow: 'Approval is off: the owner email and password work on any computer.',
    onNow: 'Approval is on. New computers wait for you.',
    turnOn: 'Turn on computer approval',
    turnOnHint: 'This computer is approved in the same step. Every other computer will have to wait for your approval.',
    myLaptop: 'Owner laptop',
    nameThis: 'Name for this computer',
    namePh: 'Name (Office PC…)',
    waiting: 'Waiting for approval',
    asked: (w: string) => `asked ${w}`,
    approve: 'Approve',
    refuse: 'Refuse',
    approved: 'Approved computers',
    thisOne: 'this computer',
    lastUsed: (w: string) => `last used ${w}`,
    never: 'not yet',
    remove: 'Remove',
    turnOff: 'Turn approval off',
    recovery: 'Lost every approved computer? In Railway, add the variable OWNER_DEVICE_APPROVAL = off to switch it off.',
    envOff: 'Switched off on Railway (OWNER_DEVICE_APPROVAL = off). Remove that variable first to turn approval on.',
    codesTitle: 'Your recovery codes',
    codesHow: 'If you ever have no approved computer, type one of these on the "waiting for approval" screen. Each code works once. Print them or write them down, and keep them somewhere safe, away from the till.',
    codesOnce: 'They are shown only now. Nobody, not even Office, can show them again.',
    print: 'Print',
    savedThem: 'I saved them',
    codesLeft: (n: number) => `Recovery codes left: ${n}.`,
    makeCodes: 'Make a new set',
  },
  kp: {
    accounts: 'Money accounts',
    aba: 'ABA (cash deposits)',
    abaDeposits: (n: number, last: string | null) => `${n} deposit${n === 1 ? '' : 's'} recorded${last ? ` · last ${last}` : ''}`,
    standName: 'Name (Night QR, Day QR…)',
    standNameFor: (s: string) => `Name for QR stand ${s}`,
    stand: (s: string) => `ACLEDA QR · stand ${s}`,
    messages: (n: number) => `${n} message${n === 1 ? '' : 's'}`,
    uploadedTo: (w: string) => `Uploaded up to ${w}`,
    noStands: 'No ACLEDA messages with a stand yet. Upload both QR chats in Add bank messages.',
    withoutStand: (n: number) => `${n} older message${n === 1 ? ' has' : 's have'} no stand yet. Upload both QR chats again once; nothing is counted twice.`,
    title: 'Known payers',
    ownerOnly: 'Owner only',
    intro: 'Business people only: partners, owners, staff who send cash by phone, the card company, the landlord. Their bank payments are labelled for you. Guest names from the bank are never kept.',
    bankNameCol: 'Name in the bank message',
    whoCol: 'Who',
    kindCol: 'Their money is',
    seenCol: 'Seen',
    bankNamePh: 'Name as the bank shows it',
    whoPh: 'Who (Thida · partner)',
    add: 'Add',
    remove: 'Remove',
    none: 'No one on the list yet.',
    reupload: 'After adding someone, upload the QR chats again once so older payments get their label too.',
    fromList: 'from Known payers',
    change: 'Change',
  },
  subs: { access: 'Who can use what', signins: 'Sign-ins', sales: 'Sales', pl: 'Profit and loss', phones: 'Deposit app', accounts: 'Accounts', bankrec: 'This month', bank: 'Add bank messages', deposits: 'Deposits', card: 'Card payouts', day: 'Day', week: 'Week', month: 'Month', acts: 'Calendar', posters: 'Posters', posts: 'Posts to make', pay: 'Talent pay', events: 'Calendar', talent: 'Talent', promos: 'Promotions and free items', shifts: 'By shift' } as Record<string, string>,
  pl: {
    title: 'Profit and loss',
    sales: 'Sales', cost: 'Cost of food and drinks', expenses: 'Running costs', other: 'Other income and costs',
    total: 'Total', gross: 'Gross profit', margin: (p: number) => `${p}% of sales`, net: 'Net profit',
    about: (v: string, rate: string) => `about ${v} with riel at ${rate}`,
    noCost: 'No purchases are recorded yet, so food and drink costs are missing and profit looks too high. Record purchases in the POS (Order & Receive) to fill it in.',
    uncategorized: 'Some money is still uncategorized. Choose accounts under Accounting → Which account.',
    loading: 'Adding up the month…',
    day: 'Breakfast / lunch', night: 'Dinner', dayNote: 'morning shifts', nightNote: 'night shifts',
    kinds: { food: 'Food', beer: 'Beer', bar: 'Bar', soft: 'Coffee & soft drinks', other: 'Cigarettes & other' } as Record<string, string>,
  },
  br: {
    atBank: 'Money that arrived at the bank',
    qr: 'QR sales', qrOther: 'QR sales rung as cash or card', card: 'Card payouts', cardNo: 'Card payouts not confirmed yet',
    cash: 'Cash deposits', explained: 'Explained', open: 'Not explained yet', total: 'Total',
    missing: 'Missing — should be at the bank',
    qrNoMoney: (n: number) => `QR rung, but no money arrived (${n} tickets)`,
    inSafe: (n: number) => `Envelopes still in the safe (${n})`,
    cardWaiting: (n: number) => `Card sales not paid out yet (${n} days)`,
    openTitle: 'Not explained yet — what was this money?',
    none: 'Every bank payment is explained.',
    covers: (a: string, b: string) => `Bank messages cover ${a} to ${b}. Add new ones under "Add bank messages".`,
    noMessages: 'No bank messages for this month yet. Add them under "Add bank messages".',
    note: 'Note (optional)', save: 'Save', aba: (v: string, n: number) => `ABA: ${n} cash deposits recorded (${v}), checked by their receipt photos.`,
  },
  ph: {
    title: 'Deposit app on phones',
    intro: 'People you allow can record a bank deposit on their own phone, anywhere, with their own PIN. Add each phone once with a code that works for 10 minutes.',
    people: 'Allowed people', noPeople: 'Nobody is allowed yet. In Staff, open a person, tick "cash · bank deposits" in their permissions, and make sure they have a PIN.',
    add: 'Add a phone', phones: 'Phones', noPhones: 'No phones added yet.',
    scan: (n: string) => `For ${n}: scan this with the phone camera, or send the link, or type the code in the app.`,
    copy: 'Copy link', copied: 'Copied', left: (m: string) => `Works for ${m} more`, expired: 'This code has expired. Make a new one.',
    steps: 'On the phone: open the link → save it to the home screen (iPhone: Share → Add to Home Screen) → open "Deposit" → type the code → enter their PIN.',
    added: (d: string) => `added ${d}`, used: (d: string) => `last used ${d}`, never: 'not used yet',
    remove: 'Remove', confirmRemove: (n: string) => `Remove this phone of ${n}? It stops working at once.`, close: 'Close',
  },
  tx: {
    title: 'Monthly tax return',
    period: (from: string, to: string) => `${from} – ${to}`,
    due: (d: string) => `File and pay on the GDT e-filing by ${d}.`,
    partial: 'This month is not over yet, so these figures will still grow.',
    item: 'Tax', base: 'Based on', amount: 'Amount', riel: 'In riel',
    ptoi: 'Prepayment of tax on income', ptoiBase: (v: string) => `1% of sales (${v}), taxes included except VAT`,
    vat: 'VAT', vatNone: 'Not VAT-registered, so there is no VAT to declare. Change this under Accounting → Which account → VAT.',
    vatOut: 'VAT on sales', vatIn: 'VAT on purchases (tax invoices)', vatPay: 'VAT to pay',
    wht: 'Withholding tax', whtNone: 'Rent and services with withholding (10% rent, 15% services without a VAT invoice) are not recorded in Office yet.',
    salary: 'Tax on salary', salaryNone: 'Wages are not in Office yet.',
    rielNote: (rate: string) => `Riel at ${rate} per dollar (the rate set in the POS). The GDT uses its own official rate; use that when you file.`,
    check: 'These are the figures to enter on the GDT return. Check them with your accountant before you file.',
  },
  rc: {
    card: 'Card agent owes', cardNote: (fee: number) => `Card sales not paid out yet. The agent pays sales minus ${fee}%.`,
    unpaid: 'Unpaid bills', noUnpaid: 'No unpaid bills.', noCard: 'Nothing waiting from the card agent.',
    total: 'Owed to BackStreet', days: (n: number) => `${n} days`, age: (n: number) => (n === 0 ? 'today' : `${n} days ago`),
  },
  bk: {
    balanced: 'Balanced',
    notBalanced: 'Does not balance',
    matches: 'Same as the Day view',
    notMatches: 'Different from the Day view',
    needs: (v: string, name: string) => `${v} went to ${name}. Choose an account for it below.`,
    sales: 'Sales of the day',
    code: 'Code',
    account: 'Account',
    debit: 'Debit',
    credit: 'Credit',
    total: 'Total',
    none: 'Nothing to book this day.',
    tips: (v: string) => `Tips to staff (${v}) are not an expense and are not booked.`,
    setup: 'Which account',
    groups: 'Menu groups',
    kinds: 'Spending kinds',
    vat: 'VAT',
    vatNone: 'Not VAT-registered',
    vatIncluded: 'VAT-registered, menu prices include VAT',
    save: 'Save',
    saved: 'Saved.',
    month: 'By account',
    showMonth: 'Show this month',
    monthTitle: (from: string, to: string, n: number) => `${from} – ${to} · ${n} days`,
    revenue: 'Sales',
    expense: 'Spending',
    other: 'Money and balances',
    toi: 'TOI 01',
    chart: 'Chart of accounts',
    showChart: 'Show all accounts',
    hideChart: 'Hide accounts',
    kindNames: {
      stock: 'Food and drink stock', cleaning: 'Cleaning', repair: 'Repairs', equipment: 'Equipment', transport: 'Transport',
      music: 'Music', other: 'Other', till_other: 'Till pay-outs, no bill',
    } as Record<string, string>,
  },
  mo: {
    fromTill: 'From the till',
    byOwner: 'Paid by you or bank',
    tips: 'Tips to staff',
    owed: 'Owed to vendors',
    overdue: (n: number) => `${n} overdue`,
    dayTitle: 'Money out this day',
    none: 'Nothing went out this day.',
    inShift: 'Already counted in the shift. Nothing to add or take away.',
    till: 'Till',
    owner: 'You / bank',
    owedTitle: 'Bills still owed',
    noOwed: 'No bills owed.',
    due: (d: string) => `Due ${d}`,
    noDue: 'No due date',
    received: (d: string) => `Received ${d}`,
    markPaid: 'Paid by me or bank',
    confirmPaid: (what: string) => `Mark ${what} as paid by you or the bank? No cash is taken from the till.`,
    spendTitle: 'Spending by kind',
    week: 'This week',
    month: 'This month',
    total: 'Total spent',
    about: (v: string) => `about ${v}`,
    tipsNote: 'Tips are not counted as spending.',
    types: {
      stock: 'Food and drink stock', cleaning: 'Cleaning', repair: 'Repairs', equipment: 'Equipment', transport: 'Transport',
      music: 'Music', other: 'Other', till_other: 'Till pay-outs, no bill', tips: 'Tips to staff',
    } as Record<string, string>,
  },
  paidOutOn: (on: string) => `Paid out ${on}`,
  cd: {
    settings: 'Card agent',
    names: 'Name on the bank messages (comma between names)',
    fee: 'Fee %',
    save: 'Save',
    noNames: 'Add the card agent\'s name as it appears on the bank messages, then upload the bank file again in Bank check.',
    reupload: 'After changing the name, upload the bank file again in Bank check so earlier payments get the label.',
    payouts: 'Card payouts from the bank',
    noPayouts: 'No card payouts yet. They appear here once the card agent\'s name is saved and the bank file is uploaded.',
    days: (a: string, b: string) => (a === b ? a : `${a} – ${b}`),
    suggested: (days: string, sales: string, fee: number, expected: string) => `Suggested: ${days} · card sales ${sales} − ${fee}% = ${expected}`,
    matches: '✓ matches',
    off: (d: string) => `off by ${d}`,
    none: 'No run of card days matches. Choose the days.',
    confirm: 'Confirm',
    choose: 'Choose days',
    from: 'First day',
    to: 'Last day',
    paid: (days: string, sales: string, fee: string) => `Pays ${days} · card sales ${sales} · fee ${fee}`,
    undo: 'Undo',
    waiting: 'Card days not paid out yet',
    noneWaiting: 'Every card day in the last 30 days is paid out.',
  },
  bankedOn: (on: string, bank: string) => `Banked ${on} · ${bank}`,
  inSafe: 'In safe',
  bankedShort: (on: string) => `Banked ${on}`,
  beforeOffice: 'Banked before Office',
  dp: {
    morning: 'Morning',
    night: 'Night',
    inSafe: 'Envelopes in the safe',
    none: 'No envelopes waiting. Every closed shift has been banked.',
    selectAll: 'Tick all',
    selected: (n: number, total: string) => `${n} ticked · ${total}`,
    bank: 'Bank',
    date: 'Date on the receipt',
    amount: 'Amount on the receipt ($)',
    riel: 'Riel on the receipt (if any)',
    photo: 'Photo of the bank receipt',
    takePhoto: 'Take or choose photo',
    retake: 'Change photo',
    note: 'Note (optional)',
    save: 'Save deposit',
    matches: 'Matches the envelopes',
    less: (d: string) => `${d} less than the envelopes`,
    more: (d: string) => `${d} more than the envelopes`,
    recent: 'Deposits',
    noneYet: 'No deposits yet.',
    shifts: (n: number) => `${n} envelope${n === 1 ? '' : 's'}`,
    receipt: 'Receipt',
    receiptN: (n: number) => `Receipt ${n}`,
    undo: 'Undo',
    photoFailed: 'Could not read that photo. Try another.',
    envelopes: (list: string) => `Envelopes: ${list}`,
    showOld: (n: number) => `Show ${n} older envelope${n === 1 ? '' : 's'} (more than 2 weeks old)`,
    hideOld: 'Hide older envelopes',
    close: 'Close',
    startTitle: 'Office start date',
    startNone: 'Every closed shift since the POS started is listed. Envelopes banked before Office have no deposit here.',
    startSet: (d: string) => `Envelopes from ${d} on are tracked here. Earlier ones count as banked before Office.`,
    startHint: 'Set the first day whose envelopes are still in the safe or not yet entered.',
    startSave: 'Set start date',
    startClear: 'Remove',
  },
  weekLabel: (a: string, b: string) => `${a} – ${b}`,
  prevWeek: 'Previous week',
  nextWeek: 'Next week',
  wk: { day: 'Day', sales: 'Sales', cash: 'Cash', card: 'Card', qr: 'QR', short: 'Short / over', ok: 'OK', mixup: 'Mix-up, OK', state: 'Check' },
  weekTotal: 'Week',
  stDone: (n: number) => (n ? `✓ Done · ${n} explained` : '✓ Done'),
  stToCheck: (n: number) => `${n} to check`,
  stWaiting: (n: number) => `Waiting · ${n}`,
  stEmpty: 'No sales',
  stFuture: '',
  weekHint: 'Waiting = bank messages not uploaded yet, or a shift still open or not counted. Card payouts are not checked yet.',
  bankIn: (amt: string, time: string) => `Bank ${amt} · ${time}`,
  colSale: 'Sale',
  colBank: 'Money now',
  inEnvelope: 'Envelope',
  inDrawer: 'In the drawer',
  notCounted: 'Not counted',
  showWholeDay: 'Tap to show the whole day',
  needsReview: 'Needs review · tap to show only these',
  pCashShort: 'Cash short',
  pCashOver: 'Cash over',
  pNoMoney: 'QR rung, no money arrived',
  pRungAs: (m: string) => `Rung as ${m.toLowerCase()}, paid by QR`,
  pLarge: 'Large bank payment, no ticket',
  pBankOnly: 'Bank payment, no ticket',
  pBankWhere: 'ACLEDA',
  pShift: (who: string, o: string | null, c: string | null) => `${who}'s shift ${o ?? ''}–${c ?? ''}`,
  pTicket: (table: string, order: string, by: string) => [table, order, by].filter(Boolean).join(', '),
  noShifts: 'No sales or shifts on this day.',
  cashShort: (d: string) => `Short ${d}`,
  cashOver: (d: string) => `Over ${d}`,
  cashBalanced: 'Balanced',
  cashSales: (t: string) => `Cash sales ${t}`,
  stillOpen: (n: number) => `${n} shift${n === 1 ? '' : 's'} still open`,
  qrMatched: (m: number, n: number) => `${m} of ${n} matched`,
  qrNoMoney: (n: number) => `${n} rung but no money`,
  qrNotUploaded: (n: number) => `${n} not checked: bank messages not uploaded yet`,
  bankNone: 'None',
  bankSome: (n: number) => `${n} line${n === 1 ? '' : 's'} to look at`,
  rungAsOther: (n: number) => `${n} ticket${n === 1 ? '' : 's'} the bank paid by QR but rung as cash/card`,
  problems: (n: number) => (n === 0 ? 'All checked' : `${n} thing${n === 1 ? '' : 's'} to check`),
  checkedLabel: 'Nothing left to check',
  totalSales: 'Total sales',
  drawerBalanced: 'Drawer balanced',
  drawerOver: (d: string) => `Drawer +${d}`,
  drawerShort: (d: string) => `Drawer short ${d}`,
  drawerNotCounted: 'Not counted yet',
  dayShift: 'Day',
  nightShift: 'Night',
  drawerOk: 'drawer ok',
  drawerOverShort: (d: string) => `drawer +${d}`,
  drawerShortShort: (d: string) => `drawer short ${d}`,
  shiftOpen: 'still open',
  deposited: 'Deposited',
  cardWaitingPayout: 'Waiting for payout',
  cardPaidOut: 'Paid out',
  bankMatches: 'Bank matches',
  bankOver: (d: string) => `Bank +${d}`,
  bankShort: (d: string) => `Bank −${d}`,
  bankNotUploaded: 'Bank not uploaded',
  dayState: { balanced: 'Balanced', mixup: 'Mix-up, total OK', short: 'Short today', over: 'Over today' } as Record<'balanced' | 'mixup' | 'short' | 'over', string>,
  dayParts: (cash: string, qr: string) => `Cash ${cash} · QR ${qr} · card not paid out yet`,
  dayNotFinal: 'Not final: a count or bank messages are missing',
  cardsWaiting: (n: number) => `+ ${n} card ticket${n === 1 ? '' : 's'} waiting`,
  shiftExplained: 'Shift explained',
  coverage: (first: string, last: string) => `Bank messages uploaded: ${first} → ${last}`,
  noCoverage: 'No bank messages uploaded yet. Upload the ACLEDA export in Reports → Bank check.',
  shiftTimes: (o: string | null, c: string | null) => `${o ?? '—'} → ${c ?? 'still open'}`,
  tickets: (n: number) => `${n} ticket${n === 1 ? '' : 's'}`,
  showAll: (n: number) => `Show all ${n} tickets`,
  showProblems: 'Show only what needs a look',
  allFine: 'Every ticket in this shift is fine.',
  noTickets: 'No tickets in this shift.',
  cols: { time: 'Time', ticket: 'Ticket', table: 'Table', by: 'By', paid: 'Paid by', amount: 'Amount', proof: 'Proof' },
  bankLargeHint: '$100 or more: a transfer, deposit or payout, not a guest bill',
  bankOnlyHint: 'Money arrived, but no QR ticket matches it',
  large: 'Large',
  bankOnly: 'No ticket',
};

const STATUS: Record<TicketStatus, { label: string; tone: string }> = {
  ok: { label: 'Proven', tone: 'bg-emerald-50 text-emerald-700' },
  tip: { label: 'Proven + tip', tone: 'bg-green-100 text-green-800' },
  together: { label: 'Proven · paid together', tone: 'bg-green-100 text-green-800' },
  no_money: { label: 'No money arrived', tone: 'bg-red-100 text-red-800' },
  not_uploaded: { label: 'Bank not uploaded', tone: 'bg-neutral-200 text-neutral-700' },
  bank_got_it: { label: 'Rung as cash, paid by QR', tone: 'bg-amber-100 text-amber-900' },
  to_verify: { label: 'To verify', tone: 'bg-neutral-200 text-neutral-700' },
  shift_short: { label: 'Shift was short', tone: 'text-neutral-500 font-medium' },
  shift_over: { label: 'Shift was over', tone: 'text-neutral-500 font-medium' },
  shift_open: { label: 'Shift still open', tone: 'bg-neutral-200 text-neutral-700' },
  not_counted: { label: 'No count on record', tone: 'bg-neutral-200 text-neutral-700' },
};

const CASH: Record<ShiftCash, { label: (d: number | null) => string; tone: string }> = {
  balanced: { label: () => 'Cash balanced', tone: 'bg-green-100 text-green-800' },
  short: { label: (d) => `Cash short ${usd(Math.abs(d ?? 0))}`, tone: 'bg-red-100 text-red-800' },
  over: { label: (d) => `Cash over ${usd(Math.abs(d ?? 0))}`, tone: 'bg-amber-100 text-amber-900' },
  open: { label: () => 'Shift open', tone: 'bg-neutral-200 text-neutral-700' },
  not_counted: { label: () => 'No cash count', tone: 'bg-neutral-200 text-neutral-700' },
};

/* ── Helpers ──────────────────────────────────────────────────────────── */

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const money = (n: number, cur: string) => (cur === 'KHR' ? `${Math.round(n).toLocaleString('en-US')}៛` : usd(n));
function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
function errorText(error: unknown): string {
  const e = error as { response?: { data?: { error?: string } } };
  return e.response?.data?.error || COPY.couldNotLoad;
}

/* ── Pieces ───────────────────────────────────────────────────────────── */


const PEOPLE = ['#1d4ed8', '#b45309', '#7e22ce', '#0f766e', '#be123c', '#4d7c0f'];
const ICON: Record<Ticket['method'], string> = { cash: '💵', card: '💳', qr: '📱', other: '•' };

/** Minutes into the business day (it starts at 08:00, so 01:30 sorts after 23:00). */
const clock = (t: string) => t.split(' ').pop() ?? t;
function dayMinutes(t: string | null): number {
  if (!t) return 9999;
  const [h, m] = clock(t).split(':').map(Number);
  const mins = (h || 0) * 60 + (m || 0);
  return mins < 8 * 60 ? mins + 24 * 60 : mins;
}

type Line =
  | { kind: 'open'; at: number; time: string; who: string; color: string }
  | { kind: 'close'; at: number; time: string; who: string; color: string; shift: Shift }
  | { kind: 'ticket'; at: number; time: string; who: string; color: string; t: Ticket; cash: ShiftCash; shiftExplained: boolean; banked: string | null }
  | { kind: 'bank'; at: number; time: string; b: BankLine };

function linesOf(day: Day): { lines: Line[]; people: { who: string; color: string }[] } {
  const colors = new Map<string, string>();
  const colorOf = (who: string) => {
    if (!colors.has(who)) colors.set(who, PEOPLE[colors.size % PEOPLE.length]);
    return colors.get(who) as string;
  };
  const lines: Line[] = [];
  for (const sh of day.shifts) {
    const who = sh.cashier;
    const color = colorOf(who);
    if (sh.opened) lines.push({ kind: 'open', at: dayMinutes(sh.opened) + 0.6, time: clock(sh.opened), who, color });
    for (const t of sh.tickets) lines.push({ kind: 'ticket', at: dayMinutes(t.time), time: t.time, who: t.takenBy || who, color, t, cash: sh.cash.status, shiftExplained: !!sh.explanation, banked: sh.banked?.bank === 'before' ? COPY.beforeOffice : sh.banked ? COPY.bankedShort(new Date(`${sh.banked.on}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })) : null });
    if (sh.closed) lines.push({ kind: 'close', at: dayMinutes(sh.closed) + 0.3, time: clock(sh.closed), who, color, shift: sh });
  }
  for (const b of day.bankOnly) lines.push({ kind: 'bank', at: dayMinutes(b.time), time: b.time, b });
  lines.sort((x, y) => x.at - y.at);
  return { lines, people: [...colors].map(([who, color]) => ({ who, color })) };
}

function itemOf(l: Line): Checkable | null {
  if (l.kind === 'ticket') return l.t;
  if (l.kind === 'bank') return l.b;
  if (l.kind === 'close') return l.shift;
  return null;
}

/** Needs checking and not explained yet. */
function isProblem(l: Line): boolean {
  const it = itemOf(l);
  return !!it?.problem && !it.explanation;
}

/** Short words for a line, to say which other line an explanation also closes. */
function describe(day: Day, key: string): string {
  for (const sh of day.shifts) {
    if (sh.key === key) return COPY.linkShift(sh.cashier, sh.cash.differenceUsd ?? 0);
    const t = sh.tickets.find((x) => x.key === key);
    if (t) return COPY.linkTicket(t.time, t.table || t.order, usd(t.amount));
  }
  return key;
}

function ExplainRow({ item, day, onDay }: { item: Checkable; day: Day; onDay: (d: Day) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [withLinks, setWithLinks] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [noMaybe, setNoMaybe] = useState(false);
  const e = item.explanation;

  const send = (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setErr(null);
    api.post(path, body)
      .then(({ data }) => { onDay(data); setOpen(false); setReason(''); setNote(''); })
      .catch((x) => setErr(errorText(x)))
      .finally(() => setBusy(false));
  };

  if (e?.auto && !open) {
    return (
      <li className="flex flex-wrap items-center gap-x-2 bg-emerald-50/60 px-3 py-1 pl-[4.25rem] text-sm text-emerald-900">
        <span className="font-semibold">{e.reasonLabel}</span>
        {e.note && <span className="text-emerald-800">· {e.note}</span>}
        <span className="text-emerald-700">{COPY.kp.fromList}</span>
        <button type="button" onClick={() => setOpen(true)}
          className="ml-auto rounded-md px-2 py-0.5 text-sm font-semibold text-neutral-600 underline hover:bg-white">{COPY.kp.change}</button>
      </li>
    );
  }
  if (e && !e.auto) {
    return (
      <li className="flex flex-wrap items-center gap-x-2 bg-emerald-50/60 px-3 py-1 pl-[4.25rem] text-sm text-emerald-900">
        <span className="font-semibold">{COPY.explained(e.reasonLabel)}</span>
        {e.note && <span className="text-emerald-800">{COPY.quoted(e.note)}</span>}
        {e.alsoKeys.length > 0 && <span className="text-emerald-800">{COPY.alsoClosed(e.alsoKeys.map((k) => describe(day, k)).join(', '))}</span>}
        <span className="text-emerald-700">{COPY.by(e.by)}</span>
        <button type="button" disabled={busy} onClick={() => send(`/office/explain/${e.id}/undo`, { date: day.date })}
          className="ml-auto rounded-md px-2 py-0.5 text-sm font-semibold text-neutral-600 underline hover:bg-white disabled:opacity-50">{COPY.undo}</button>
        {err && <span className="w-full text-red-700">{err}</span>}
      </li>
    );
  }
  if (!item.problem) return null;
  const maybe = !noMaybe && !open ? (item.maybe ?? []) : [];
  if (maybe.length > 0) {
    const isTicket = item.key.startsWith('t:');
    const money = (m: Maybe) => (m.currency === 'KHR' ? `${Math.round(m.amount).toLocaleString('en-US')} ៛` : usd(m.amount));
    const gap = (m: Maybe) => {
      const n = isTicket ? m.minutes : -m.minutes;
      return n === 0 ? COPY.maybe.sameTime : n < 0 ? COPY.maybe.earlier(-n) : COPY.maybe.later(n);
    };
    return (
      <li className="bg-red-50/70 px-3 pb-2 pl-[4.25rem]">
        <div className="rounded-lg border border-neutral-300 bg-white px-3 py-2">
          <p className="mb-1 text-sm font-bold">{isTicket ? COPY.maybe.titleTicket : COPY.maybe.titleBank}</p>
          {maybe.map((m) => (
            <div key={m.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1 text-sm">
              <span>
                {isTicket ? <>{COPY.maybe.bank} <b>{money(m)}</b> {COPY.maybe.at} <b>{m.time}</b></> : <>{COPY.maybe.ticket} <b>{m.table}</b> <b>{money(m)}</b> {COPY.maybe.at} <b>{m.time}</b>{m.cashier ? ` · ${m.cashier}` : ''}</>}
                {' · '}{gap(m)}{m.extraUsd > 0.004 ? ` · ${COPY.maybe.more(usd(m.extraUsd))}` : ` · ${COPY.maybe.same}`}
              </span>
              <button type="button" disabled={busy}
                onClick={() => send('/office/explain/same-guest', { date: day.date, ticketKey: isTicket ? item.key : m.key, bankKey: isTicket ? m.key : item.key })}
                className="h-8 rounded-lg bg-emerald-700 px-3 text-sm font-semibold text-white disabled:opacity-40">{COPY.maybe.yes}</button>
            </div>
          ))}
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => setNoMaybe(true)} className="h-8 rounded-lg border border-neutral-300 px-3 text-sm font-semibold hover:bg-neutral-50">{COPY.maybe.no}</button>
            <span className="text-xs text-neutral-500">{COPY.maybe.hint}</span>
          </div>
          {err && <p className="mt-1 text-sm text-red-700">{err}</p>}
        </div>
      </li>
    );
  }
  if (!open) {
    return (
      <li className="flex bg-red-50/70 px-3 pb-1.5 pl-[4.25rem]">
        <button type="button" onClick={() => setOpen(true)}
          className="rounded-md border border-red-300 bg-white px-3 py-1 text-sm font-semibold text-red-800 hover:bg-red-50">{COPY.explain}</button>
      </li>
    );
  }
  const reasons = day.reasons[item.problem] || [];
  const links = item.links || [];
  return (
    <li className="space-y-2 bg-red-50/70 px-3 pb-3 pl-[4.25rem]">
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={COPY.pickReason}>
        {reasons.map((r) => (
          <button key={r.code} type="button" role="radio" aria-checked={reason === r.code} onClick={() => setReason(r.code)}
            className={`rounded-full border px-3 py-1 text-sm font-semibold ${reason === r.code ? 'border-emerald-700 bg-emerald-700 text-white' : 'border-neutral-300 bg-white hover:bg-neutral-50'}`}>
            {r.label}
          </button>
        ))}
      </div>
      <input type="text" value={note} maxLength={500} onChange={(x) => setNote(x.target.value)}
        placeholder={reason === 'other' ? COPY.noteNeeded : COPY.noteOptional} aria-label={COPY.noteLabel}
        className="h-9 w-full max-w-xl rounded-lg border border-neutral-300 bg-white px-3 text-sm" />
      {links.length > 0 && (
        <label className="flex items-center gap-2 text-sm text-neutral-800">
          <input type="checkbox" checked={withLinks} onChange={(x) => setWithLinks(x.target.checked)} className="size-4" />
          {COPY.alsoCloses(links.map((k) => describe(day, k)).join(', '))}
        </label>
      )}
      <div className="flex items-center gap-2">
        <button type="button" disabled={!reason || busy || (reason === 'other' && !note.trim())}
          onClick={() => send('/office/explain', { date: day.date, key: item.key, reason, note, withLinks: links.length > 0 && withLinks })}
          className="h-9 rounded-lg bg-emerald-700 px-4 text-sm font-semibold text-white disabled:opacity-40">{COPY.save}</button>
        <button type="button" onClick={() => setOpen(false)} className="h-9 rounded-lg px-3 text-sm font-semibold text-neutral-700 hover:bg-white">{COPY.cancel}</button>
        {err && <span className="text-sm text-red-700">{err}</span>}
      </div>
    </li>
  );
}

function Name({ who, color }: { who: string; color: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 font-bold capitalize" style={{ color }}>
      <span className="size-2.5 rounded-full" style={{ background: color }} aria-hidden />
      {who}
    </span>
  );
}

function Proof({ t, shiftExplained }: { t: Ticket; shiftExplained: boolean }) {
  if ((t.status === 'shift_short' || t.status === 'shift_over') && shiftExplained) {
    return <span className="text-sm font-medium text-emerald-700">{COPY.shiftExplained}</span>;
  }
  if (t.status === 'ok' || t.status === 'tip' || t.status === 'together') {
    return <span className="text-sm font-semibold text-emerald-700">{t.status === 'tip' ? COPY.okTip : t.status === 'together' ? COPY.okTogether : COPY.ok}</span>;
  }
  const st = STATUS[t.status];
  const label = t.status === 'bank_got_it' ? COPY.pRungAs(t.methodLabel) : st.label;
  return <span className={`rounded-md px-2 py-0.5 text-sm font-bold ${st.tone}`}>{label}</span>;
}

function DayLine({ l }: { l: Line }) {
  if (l.kind === 'open') {
    return (
      <li className="flex items-center gap-3 px-3 py-1 text-neutral-600" style={{ boxShadow: `inset 4px 0 ${l.color}` }}>
        <span className="w-12 shrink-0 tabular-nums">{l.time}</span>
        <Name who={l.who} color={l.color} />
        <span>{COPY.opened}</span>
      </li>
    );
  }
  if (l.kind === 'close') {
    const c = CASH[l.shift.cash.status];
    const bad = isProblem(l);
    return (
      <li className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 ${bad ? 'bg-red-50/70' : 'bg-neutral-50'}`} style={{ boxShadow: `inset 4px 0 ${l.color}` }}>
        <span className="w-12 shrink-0 tabular-nums text-neutral-700">{l.time}</span>
        <Name who={l.who} color={l.color} />
        <span className="text-neutral-700">{COPY.closed(l.shift.counts.tickets, usd(l.shift.totals.cash))}</span>
        {l.shift.cash.status !== 'open' && (
          <span className={`text-sm font-semibold ${l.shift.banked ? 'text-emerald-700' : 'text-neutral-600'}`}>
            {l.shift.banked?.bank === 'before' ? COPY.beforeOffice : l.shift.banked ? COPY.bankedOn(dayLabel(l.shift.banked.on), l.shift.banked.bank) : COPY.inSafe}
          </span>
        )}
        <span className={`ml-auto rounded-md px-2 py-0.5 text-sm font-bold ${c.tone}`}>{c.label(l.shift.cash.differenceUsd)}</span>
      </li>
    );
  }
  if (l.kind === 'bank') {
    return (
      <li className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-amber-50 px-3 py-1.5" style={{ boxShadow: 'inset 4px 0 #d97706' }}>
        <span className="w-12 shrink-0 tabular-nums text-neutral-700">{l.time}</span>
        <span className="font-bold text-amber-900">{COPY.bankWho}</span>
        <span className="text-neutral-700">{l.b.status === 'large' ? COPY.bankLargeHint : COPY.bankOnlyHint}</span>
        <span className="ml-auto text-lg font-black tabular-nums">{money(l.b.amount, l.b.currency)}</span>
      </li>
    );
  }
  const t = l.t;
  const bad = isProblem(l);
  const where = t.paidOut
    ? COPY.paidOutOn(new Date(`${t.paidOut}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }))
    : t.bank
    ? COPY.bankIn(money(t.bank.amount, t.bank.currency), t.bank.time)
    : t.method === 'cash' && t.status !== 'bank_got_it'
      ? (l.banked ?? (l.cash === 'open' ? COPY.inDrawer : l.cash === 'not_counted' ? COPY.notCounted : COPY.inEnvelope))
      : '';
  return (
    <li className={`grid grid-cols-[3rem_1fr_auto] items-center gap-x-3 px-3 py-1.5 sm:grid-cols-[3rem_5.5rem_1fr_8.5rem_5rem_9.5rem_13rem] ${bad ? 'bg-red-50/70' : ''}`} style={{ boxShadow: `inset 4px 0 ${l.color}` }}>
      <span className="tabular-nums text-neutral-700">{t.time}</span>
      <span className="hidden truncate text-sm font-semibold capitalize sm:block" style={{ color: l.color }}>{l.who}</span>
      <span className="min-w-0 truncate">
        <span className="font-semibold">{t.table || t.order}</span>
        <span className="ml-2 text-neutral-700 sm:hidden">{ICON[t.method]} {t.methodLabel}</span>
        <span className="ml-2 text-sm font-semibold capitalize sm:hidden" style={{ color: l.color }}>{l.who}</span>
      </span>
      <span className="hidden truncate text-neutral-700 sm:block">{ICON[t.method]} {t.methodLabel}</span>
      <span className="text-right text-lg font-black tabular-nums">{usd(t.amount)}</span>
      <span className="hidden whitespace-nowrap text-right text-sm tabular-nums text-neutral-700 sm:block">{where}</span>
      <span className="col-start-3 row-start-2 text-right sm:col-start-auto sm:row-start-auto sm:text-left">
        <Proof t={t} shiftExplained={l.shiftExplained} />
        {where && <span className="block text-xs tabular-nums text-neutral-600 sm:hidden">{where}</span>}
      </span>
    </li>
  );
}

function WeekTable({ week, onPick }: { week: Week; onPick: (d: string) => void }) {
  const total = (k: 'sales' | 'cash' | 'card' | 'qr') => week.days.reduce((a, d) => a + d[k], 0);
  const chip = (d: WeekDay) => {
    if (d.state === 'done') return <span className="text-sm font-semibold text-emerald-700">{COPY.stDone(d.explained)}</span>;
    if (d.state === 'to_check') return <span className="rounded-md bg-red-100 px-2 py-0.5 text-sm font-bold text-red-800">{COPY.stToCheck(d.problems)}</span>;
    if (d.state === 'waiting') return <span className="rounded-md bg-neutral-200 px-2 py-0.5 text-sm font-semibold text-neutral-700">{COPY.stWaiting(d.waiting)}</span>;
    if (d.state === 'empty') return <span className="text-sm text-neutral-500">{COPY.stEmpty}</span>;
    return null;
  };
  const shortTotal = week.days.reduce((a, d) => a + (d.money === 'none' ? 0 : d.short), 0);
  const shortCell = (n: number, state: WeekDay['money']) => {
    if (state === 'none') return <span />;
    const near = Math.abs(n) < 0.5;
    const cls = near ? 'text-emerald-700' : n < 0 ? 'font-bold text-red-700' : 'font-semibold text-amber-700';
    return <span className={`hidden text-right tabular-nums sm:block ${cls}`}>{near ? (state === 'mixup' ? COPY.wk.mixup : COPY.wk.ok) : n < 0 ? `−${usd(-n)}` : `+${usd(n)}`}</span>;
  };
  const cols = 'grid grid-cols-[1fr_auto_auto] items-center gap-x-4 px-3 sm:grid-cols-[9rem_6rem_6rem_6rem_6rem_6rem_1fr]';
  return (
    <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
      <div className={`${cols} hidden bg-neutral-50 py-1.5 text-xs font-semibold text-neutral-600 sm:grid`}>
        <span>{COPY.wk.day}</span><span className="text-right">{COPY.wk.sales}</span><span className="text-right">{COPY.wk.cash}</span>
        <span className="text-right">{COPY.wk.card}</span><span className="text-right">{COPY.wk.qr}</span><span className="text-right">{COPY.wk.short}</span><span>{COPY.wk.state}</span>
      </div>
      <ul className="divide-y divide-neutral-100">
        {week.days.map((d) => (
          <li key={d.date}>
            <button type="button" disabled={d.state === 'future'} onClick={() => onPick(d.date)}
              className={`${cols} w-full py-2.5 text-left hover:bg-neutral-50 disabled:cursor-default disabled:opacity-40 ${d.state === 'to_check' ? 'bg-red-50/60' : ''}`}>
              <span className="font-semibold">{dayLabel(d.date)}</span>
              <span className="text-right text-lg font-black tabular-nums">{d.state === 'future' ? '' : usd(d.sales)}</span>
              <span className="hidden text-right tabular-nums text-neutral-700 sm:block">{d.state === 'future' ? '' : usd(d.cash)}</span>
              <span className="hidden text-right tabular-nums text-neutral-700 sm:block">{d.state === 'future' ? '' : usd(d.card)}</span>
              <span className="hidden text-right tabular-nums text-neutral-700 sm:block">{d.state === 'future' ? '' : usd(d.qr)}</span>
              {d.state === 'future' ? <span className="hidden sm:block" /> : shortCell(d.short, d.money)}
              <span className="col-span-3 sm:col-span-1">{chip(d)}</span>
            </button>
          </li>
        ))}
        <li className={`${cols} bg-neutral-50 py-2.5 font-bold`}>
          <span>{COPY.weekTotal}</span>
          <span className="text-right text-lg tabular-nums">{usd(total('sales'))}</span>
          <span className="hidden text-right tabular-nums sm:block">{usd(total('cash'))}</span>
          <span className="hidden text-right tabular-nums sm:block">{usd(total('card'))}</span>
          <span className="hidden text-right tabular-nums sm:block">{usd(total('qr'))}</span>
          {shortCell(Math.round(shortTotal * 100) / 100, 'short')}
          <span />
        </li>
      </ul>
      <p className="border-t border-neutral-100 px-3 py-2 text-xs text-neutral-600">{COPY.weekHint}</p>
    </section>
  );
}

const riel = (n: number) => `${Math.round(n).toLocaleString('en-US')}៛`;
const both = (usdCents: number, khr: number) => [usdCents || !khr ? usd(usdCents / 100) : '', khr ? riel(khr) : ''].filter(Boolean).join(' + ');

function cents(text: string): number | null {
  const t = text.trim().split(',').join('');
  if (!t) return 0;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}

function DepositsView({ page, onPage }: { page: DepositsPage; onPage: (p: DepositsPage) => void }) {
  const [ticked, setTicked] = useState<number[]>([]);
  const [bank, setBank] = useState<'ABA' | 'ACLEDA'>('ABA');
  const [on, setOn] = useState(page.today);
  const [amount, setAmount] = useState('');
  const [khr, setKhr] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [startDraft, setStartDraft] = useState(page.start ?? '');
  const cutoff = shiftDate(page.today, -14);
  const recent = page.inSafe.filter((e) => e.date >= cutoff);
  const older = page.inSafe.filter((e) => e.date < cutoff);
  const listed = showOld ? page.inSafe : recent;

  const picked = page.inSafe.filter((e) => ticked.includes(e.sessionId));
  const expUsd = picked.reduce((a, e) => a + e.usdCents, 0);
  const expKhr = picked.reduce((a, e) => a + e.khrRiel, 0);
  const amt = cents(amount);
  const rielAmt = khr.trim() ? Math.round(Number(khr.split(',').join(''))) : 0;
  // Dollars and riel together, like the saved list (a receipt may hold more riel than the envelopes).
  const rate = page.rate || 4000;
  const diff = amt === null ? null : Math.round((amt + (rielAmt / rate) * 100) - (expUsd + (expKhr / rate) * 100));
  const close = diff !== null && Math.abs(diff) < 50;
  const ready = picked.length > 0 && amt !== null && amt + rielAmt > 0 && Number.isFinite(rielAmt) && rielAmt >= 0 && !!photo && !!on;

  const toggle = (id: number) => setTicked((t) => (t.includes(id) ? t.filter((x) => x !== id) : [...t, id]));
  const save = () => {
    setBusy(true); setErr(null);
    api.post('/office/deposits', { bank, on, usdCents: amt, khrRiel: rielAmt, sessionIds: ticked, photo, note })
      .then(({ data }) => { onPage(data); setTicked([]); setAmount(''); setKhr(''); setPhoto(null); setNote(''); })
      .catch((x) => setErr(errorText(x)))
      .finally(() => setBusy(false));
  };
  const undo = (id: number) => {
    setBusy(true); setErr(null);
    api.post(`/office/deposits/${id}/undo`, {})
      .then(({ data }) => onPage(data))
      .catch((x) => setErr(errorText(x)))
      .finally(() => setBusy(false));
  };
  const openReceipt = (id: number, index = 0) => {
    api.get(`/office/deposits/${id}/receipt`, { params: { i: index }, responseType: 'blob' })
      .then(({ data }) => {
        const reader = new FileReader();
        reader.onload = () => setShown(String(reader.result));
        reader.readAsDataURL(data as Blob);
      })
      .catch((x) => setErr(errorText(x)));
  };
  const field = 'h-10 w-full rounded-lg border border-neutral-300 bg-white px-3 text-base';

  const setStart = (value: string | null) => {
    setBusy(true); setErr(null);
    api.post('/office/deposits/start', { date: value })
      .then(({ data }) => { onPage(data); setTicked([]); })
      .catch((x) => setErr(errorText(x)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="grid gap-3 lg:grid-cols-[1fr_22rem]">
      <section className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-neutral-200 bg-white px-3 py-2.5 lg:col-span-2">
        <h2 className="font-bold">{COPY.dp.startTitle}</h2>
        <p className="text-sm text-neutral-700">{page.start ? COPY.dp.startSet(dayLabel(page.start)) : COPY.dp.startNone}</p>
        <span className="ml-auto flex items-center gap-2">
          <input type="date" value={startDraft} max={page.today} onChange={(x) => setStartDraft(x.target.value)} aria-label={COPY.dp.startTitle}
            className="h-9 rounded-lg border border-neutral-300 bg-white px-2 text-sm" />
          <button type="button" disabled={!startDraft || busy || startDraft === page.start} onClick={() => setStart(startDraft)}
            className="h-9 rounded-lg bg-neutral-900 px-3 text-sm font-semibold text-white disabled:opacity-40">{COPY.dp.startSave}</button>
          {page.start && <button type="button" disabled={busy} onClick={() => setStart(null)} className="text-sm font-semibold text-neutral-600 underline">{COPY.dp.startClear}</button>}
        </span>
        {!page.start && <p className="w-full text-xs text-neutral-600">{COPY.dp.startHint}</p>}
      </section>
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <div className="flex items-center gap-3 border-b border-neutral-100 px-3 py-2">
          <h2 className="font-bold">{COPY.dp.inSafe}</h2>
          {page.inSafe.length > 0 && (
            <button type="button" onClick={() => setTicked(listed.map((e) => e.sessionId))} className="ml-auto text-sm font-semibold text-neutral-700 underline">{COPY.dp.selectAll}</button>
          )}
        </div>
        {page.inSafe.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.dp.none}</p>}
        <ul className="divide-y divide-neutral-100">
          {listed.map((e) => (
            <li key={e.sessionId}>
              <label className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 ${ticked.includes(e.sessionId) ? 'bg-emerald-50' : 'hover:bg-neutral-50'}`}>
                <input type="checkbox" checked={ticked.includes(e.sessionId)} onChange={() => toggle(e.sessionId)} className="size-5" />
                <span className="w-24 font-semibold">{dayLabel(e.date)}</span>
                <span className="w-16 font-semibold">{e.part === 'night' ? COPY.dp.night : COPY.dp.morning}</span>
                <span className="capitalize text-neutral-700">{e.cashier}</span>
                <span className="ml-auto text-lg font-black tabular-nums">{both(e.usdCents, e.khrRiel)}</span>
              </label>
            </li>
          ))}
        </ul>
        {older.length > 0 && (
          <button type="button" onClick={() => setShowOld((v) => !v)} className="w-full border-t border-neutral-100 px-3 py-2 text-left text-sm font-semibold text-neutral-700 underline">
            {showOld ? COPY.dp.hideOld : COPY.dp.showOld(older.length)}
          </button>
        )}
        {picked.length > 0 && <p className="border-t border-neutral-100 bg-neutral-50 px-3 py-2 font-bold">{COPY.dp.selected(picked.length, both(expUsd, expKhr))}</p>}
      </section>

      <section className="space-y-3 rounded-2xl border border-neutral-200 bg-white p-3">
        <div>
          <p className="mb-1 text-sm font-semibold text-neutral-700">{COPY.dp.bank}</p>
          <div className="grid grid-cols-2 gap-2">
            {(['ABA', 'ACLEDA'] as const).map((b) => (
              <button key={b} type="button" onClick={() => setBank(b)}
                className={`h-10 rounded-lg border text-base font-bold ${bank === b ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-300 bg-white'}`}>{b}</button>
            ))}
          </div>
        </div>
        <label className="block text-sm font-semibold text-neutral-700">{COPY.dp.date}
          <input type="date" value={on} max={page.today} onChange={(x) => setOn(x.target.value)} className={`${field} mt-1`} />
        </label>
        <label className="block text-sm font-semibold text-neutral-700">{COPY.dp.amount}
          <input inputMode="decimal" value={amount} onChange={(x) => setAmount(x.target.value)} className={`${field} mt-1 text-lg font-bold tabular-nums`} />
        </label>
        <label className="block text-sm font-semibold text-neutral-700">{COPY.dp.riel}
          <input inputMode="numeric" value={khr} onChange={(x) => setKhr(x.target.value)} className={`${field} mt-1 tabular-nums`} />
        </label>
        {picked.length > 0 && amount.trim() && diff !== null && (
          <p className={`text-sm font-bold ${close ? 'text-emerald-700' : 'text-red-700'}`}>
            {close ? COPY.dp.matches : diff < 0 ? COPY.dp.less(usd(-diff / 100)) : COPY.dp.more(usd(diff / 100))}
          </p>
        )}
        <div>
          <p className="mb-1 text-sm font-semibold text-neutral-700">{COPY.dp.photo}</p>
          {photo && <img src={photo} alt={COPY.dp.photo} className="mb-2 max-h-48 rounded-lg border border-neutral-200" />}
          <label className="flex h-10 cursor-pointer items-center justify-center rounded-lg border border-dashed border-neutral-400 bg-neutral-50 text-sm font-semibold">
            {photo ? COPY.dp.retake : COPY.dp.takePhoto}
            <input type="file" accept="image/*" capture="environment" className="hidden"
              onChange={(x) => { const f = x.target.files?.[0]; if (f) shrinkPhoto(f).then(setPhoto).catch(() => setErr(COPY.dp.photoFailed)); }} />
          </label>
        </div>
        <input value={note} maxLength={500} onChange={(x) => setNote(x.target.value)} placeholder={COPY.dp.note} aria-label={COPY.dp.note} className={field} />
        <button type="button" disabled={!ready || busy} onClick={save} className="h-11 w-full rounded-lg bg-emerald-700 text-base font-bold text-white disabled:opacity-40">{COPY.dp.save}</button>
        {err && <p className="text-sm font-semibold text-red-700">{err}</p>}
      </section>

      {shown && (
        <button type="button" onClick={() => setShown(null)} aria-label={COPY.dp.close}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <img src={shown} alt={COPY.dp.photo} className="max-h-full max-w-full rounded-lg bg-white" />
        </button>
      )}
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white lg:col-span-2">
        <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.dp.recent}</h2>
        {page.deposits.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.dp.noneYet}</p>}
        <ul className="divide-y divide-neutral-100">
          {page.deposits.map((d) => {
            // Dollars and riel together (the receipt may split them differently from the envelopes).
            const rate = page.rate || 4000;
            const dd = Math.round((d.usdCents + (d.khrRiel / rate) * 100) - (d.expectedUsdCents + (d.expectedKhrRiel / rate) * 100));
            return (
              <li key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5">
                <span className="w-24 font-semibold">{dayLabel(d.on)}</span>
                <span className="font-bold">{d.bank}</span>
                <span className="text-lg font-black tabular-nums">{both(d.usdCents, d.khrRiel)}</span>
                <span className={`text-sm font-semibold ${Math.abs(dd) < 50 ? 'text-emerald-700' : 'text-red-700'}`}>
                  {Math.abs(dd) < 50 ? COPY.dp.matches : dd < 0 ? COPY.dp.less(usd(-dd / 100)) : COPY.dp.more(usd(dd / 100))}
                </span>
                <span className="text-sm text-neutral-600">{COPY.dp.envelopes(d.shifts.map((x) => `${dayLabel(x.date)} ${x.cashier}`).join(', '))}</span>
                {d.note && <span className="text-sm text-neutral-700">{COPY.quoted(d.note)}</span>}
                <span className="ml-auto flex gap-2">
                  {(d.receipts && d.receipts.length > 1 ? d.receipts : [{ index: 0 }]).map((r) => (
                    <button key={r.index} type="button" onClick={() => openReceipt(d.id, r.index)} className="rounded-md border border-neutral-300 px-2 py-0.5 text-sm font-semibold">
                      {d.receipts && d.receipts.length > 1 ? COPY.dp.receiptN(r.index + 1) : COPY.dp.receipt}
                    </button>
                  ))}
                  <button type="button" disabled={busy} onClick={() => undo(d.id)} className="rounded-md px-2 py-0.5 text-sm font-semibold text-neutral-600 underline disabled:opacity-40">{COPY.dp.undo}</button>
                </span>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

function CardView({ page, onPage }: { page: CardPage; onPage: (p: CardPage) => void }) {
  const [names, setNames] = useState(page.senders.join(', '));
  const [fee, setFee] = useState(String(page.feePercent));
  const [pick, setPick] = useState<{ id: number; from: string; to: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const short = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const days = (a: string, b: string) => COPY.cd.days(short(a), short(b));
  const call = (path: string, body: Record<string, unknown>) => {
    setBusy(true); setErr(null);
    api.post(path, body)
      .then(({ data }) => { onPage(data); setPick(null); })
      .catch((x) => setErr(errorText(x)))
      .finally(() => setBusy(false));
  };
  const field = 'h-9 rounded-lg border border-neutral-300 bg-white px-2 text-sm';
  return (
    <div className="space-y-3">
      <section className="flex flex-wrap items-end gap-3 rounded-2xl border border-neutral-200 bg-white px-3 py-2.5">
        <h2 className="w-full font-bold">{COPY.cd.settings}</h2>
        <label className="min-w-64 flex-1 text-sm font-semibold text-neutral-700">{COPY.cd.names}
          <input value={names} onChange={(x) => setNames(x.target.value)} className={`${field} mt-1 w-full uppercase`} />
        </label>
        <label className="w-24 text-sm font-semibold text-neutral-700">{COPY.cd.fee}
          <input inputMode="decimal" value={fee} onChange={(x) => setFee(x.target.value)} className={`${field} mt-1 w-full`} />
        </label>
        <button type="button" disabled={busy} onClick={() => call('/office/card/settings', { senders: names.split(',').map((n) => n.trim()).filter(Boolean), feePercent: Number(fee) })}
          className="h-9 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white disabled:opacity-40">{COPY.cd.save}</button>
        <p className="w-full text-xs text-neutral-600">{page.senders.length ? COPY.cd.reupload : COPY.cd.noNames}</p>
      </section>

      {err && <p className="text-sm font-semibold text-red-700">{err}</p>}

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.cd.payouts}</h2>
        {page.payouts.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.cd.noPayouts}</p>}
        <ul className="divide-y divide-neutral-100">
          {page.payouts.map((p) => (
            <li key={p.depositId} className="space-y-1.5 px-3 py-2.5">
              <div className="flex flex-wrap items-baseline gap-x-4">
                <span className="w-24 font-semibold">{dayLabel(p.date)}</span>
                <span className="tabular-nums text-neutral-600">{p.time}</span>
                <span className="text-lg font-black tabular-nums">{usd(p.amountCents / 100)}</span>
                {p.confirmed && (
                  <>
                    <span className="text-sm font-semibold text-emerald-700">{COPY.cd.paid(days(p.confirmed.from, p.confirmed.to), usd(p.confirmed.salesCents / 100), usd(p.confirmed.feeCents / 100))}</span>
                    <button type="button" disabled={busy} onClick={() => call(`/office/card/${p.confirmed!.id}/undo`, {})} className="ml-auto text-sm font-semibold text-neutral-600 underline">{COPY.cd.undo}</button>
                  </>
                )}
              </div>
              {!p.confirmed && (
                <div className="flex flex-wrap items-center gap-2">
                  {p.suggestion ? (
                    <>
                      <span className="text-sm text-neutral-800">{COPY.cd.suggested(days(p.suggestion.from, p.suggestion.to), usd(p.suggestion.salesCents / 100), page.feePercent, usd(p.suggestion.expectedCents / 100))}</span>
                      <span className={`text-sm font-bold ${p.suggestion.matches ? 'text-emerald-700' : 'text-amber-700'}`}>
                        {p.suggestion.matches ? COPY.cd.matches : COPY.cd.off(usd(Math.abs(p.suggestion.diffCents) / 100))}
                      </span>
                      <button type="button" disabled={busy} onClick={() => call('/office/card/confirm', { depositId: p.depositId, from: p.suggestion!.from, to: p.suggestion!.to })}
                        className="rounded-md bg-emerald-700 px-3 py-1 text-sm font-semibold text-white disabled:opacity-40">{COPY.cd.confirm}</button>
                    </>
                  ) : <span className="text-sm text-amber-700">{COPY.cd.none}</span>}
                  <button type="button" onClick={() => setPick({ id: p.depositId, from: p.suggestion?.from ?? p.date, to: p.suggestion?.to ?? p.date })}
                    className="rounded-md border border-neutral-300 px-3 py-1 text-sm font-semibold">{COPY.cd.choose}</button>
                </div>
              )}
              {pick?.id === p.depositId && (
                <div className="flex flex-wrap items-end gap-2">
                  <label className="text-xs font-semibold text-neutral-700">{COPY.cd.from}
                    <input type="date" value={pick.from} max={p.date} onChange={(x) => setPick({ ...pick, from: x.target.value })} className={`${field} mt-1 block`} />
                  </label>
                  <label className="text-xs font-semibold text-neutral-700">{COPY.cd.to}
                    <input type="date" value={pick.to} max={p.date} onChange={(x) => setPick({ ...pick, to: x.target.value })} className={`${field} mt-1 block`} />
                  </label>
                  <button type="button" disabled={busy || !pick.from || !pick.to} onClick={() => call('/office/card/confirm', { depositId: p.depositId, from: pick.from, to: pick.to })}
                    className="h-9 rounded-lg bg-emerald-700 px-3 text-sm font-semibold text-white disabled:opacity-40">{COPY.cd.confirm}</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.cd.waiting}</h2>
        {page.waiting.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.cd.noneWaiting}</p>}
        <ul className="divide-y divide-neutral-100">
          {page.waiting.map((w) => (
            <li key={w.date} className="flex items-baseline gap-4 px-3 py-2">
              <span className="w-24 font-semibold">{dayLabel(w.date)}</span>
              <span className="ml-auto text-lg font-black tabular-nums">{usd(w.salesCents / 100)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/* ── Page ─────────────────────────────────────────────────────────────── */

interface MoneyLine {
  key: string; time: string | null; by: string | null; kind: 'tips' | 'purchase' | 'spending'; source: 'till' | 'owner';
  what: string; order: { id: number; number: string; vendor: string | null } | null; type: string; usdCents: number; khrRiel: number;
}
interface Amount { usdCents: number; khrRiel: number }
interface SpendPeriod { from: string; to: string; rows: Array<Amount & { type: string; count: number }>; totalUsdCents: number; totalKhrRiel: number; totalAsUsdCents: number }
interface MoneyPage {
  day: { date: string; lines: MoneyLine[]; totals: { till: Amount; owner: Amount; tips: Amount } };
  owed: {
    bills: Array<Amount & { id: number; number: string; vendor: string | null; vendorId?: string | null; termsDays?: number | null; invoice: string | null; receivedAt: string | null; dueDate: string | null; overdue: boolean; dueSoon?: boolean;
      lines?: Array<{ name: string; quantity: number | null; unit: string | null; price: number | null; currency: string | null }> }>;
    total: Amount; overdue: number; overdueTotal?: Amount; dueWeek?: Amount;
  };
  spending: { rate: number; week: SpendPeriod; month: SpendPeriod };
}

/**
 * Bills still owed to suppliers, by supplier: overdue (red), due this week (amber), the items, and Pay.
 * Office pays by QR in the bank app: the screenshot of the "paid" screen is the proof (a bank reference
 * is optional). The payment is 'recorded' until a bank statement or a bank connection confirms it.
 */
function BillsOwed({ owed, busy, onPay }: { owed: MoneyPage['owed']; busy: boolean; onPay: (id: number, photo: string, reference: string) => Promise<boolean> }) {
  const [open, setOpen] = useState<number | null>(null);
  const [paying, setPaying] = useState<number | null>(null);
  const [shot, setShot] = useState<string | null>(null);
  const [ref, setRef] = useState('');
  const amt = (a: Amount) => both(a.usdCents, a.khrRiel);
  const groups: Array<{ key: string; name: string; terms: number | null; bills: MoneyPage['owed']['bills']; total: Amount }> = [];
  for (const b of owed.bills) {
    const key = b.vendorId || b.vendor || '—';
    let g = groups.find((x) => x.key === key);
    if (!g) { g = { key, name: b.vendor || '—', terms: b.termsDays ?? null, bills: [], total: { usdCents: 0, khrRiel: 0 } }; groups.push(g); }
    g.bills.push(b); g.total.usdCents += b.usdCents; g.total.khrRiel += b.khrRiel;
  }
  const price = (minor: number, cur: string | null) => (cur === 'KHR' ? `${Math.round(minor).toLocaleString()}៛` : usd(minor / 100));
  const startPay = (id: number) => { setPaying(id); setShot(null); setRef(''); };
  return (
    <section className="space-y-2">
      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-xl border border-neutral-200 bg-white px-3 py-2"><p className="text-xs font-semibold text-neutral-600">{COPY.mo.owed}</p><p className="text-lg font-bold tabular-nums">{amt(owed.total)}</p></div>
        <div className={`rounded-xl border px-3 py-2 ${owed.overdue ? 'border-red-200 bg-red-50 text-red-800' : 'border-neutral-200 bg-white'}`}><p className="text-xs font-semibold opacity-80">Overdue</p><p className="text-lg font-bold tabular-nums">{owed.overdue} · {amt(owed.overdueTotal ?? { usdCents: 0, khrRiel: 0 })}</p></div>
        <div className="rounded-xl border border-amber-200 bg-amber-50/50 px-3 py-2"><p className="text-xs font-semibold text-neutral-600">Due this week</p><p className="text-lg font-bold tabular-nums text-amber-800">{amt(owed.dueWeek ?? { usdCents: 0, khrRiel: 0 })}</p></div>
      </div>
      {groups.length === 0 && <p className="rounded-2xl border border-neutral-200 bg-white px-3 py-4 text-neutral-600">{COPY.mo.noOwed}</p>}
      {groups.map((g) => (
        <div key={g.key} className="overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
          <div className="flex items-center justify-between gap-3 bg-[#E8F1EA] px-3 py-2">
            <span><b>{g.name}</b> <span className="rounded-full bg-[#D5E7DB] px-2 py-0.5 text-xs font-semibold text-[#1B4332]">{g.bills.length} {g.bills.length === 1 ? 'bill' : 'bills'}</span>
              {g.terms !== null && <span className="ms-2 text-xs text-neutral-600">{g.terms === 0 ? 'Cash' : `Credit ${g.terms} days`}</span>}</span>
            <b className="tabular-nums">{amt(g.total)}</b>
          </div>
          <ul className="divide-y divide-neutral-100 text-sm">
            {g.bills.map((b) => (
              <li key={b.id}>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
                  <button type="button" onClick={() => setOpen(open === b.id ? null : b.id)} className="min-w-40 flex-1 text-left">
                    <span className="font-semibold">{b.number}</span>{b.invoice ? <span className="text-neutral-500"> · inv {b.invoice}</span> : null}
                    <span className="ms-2 text-xs text-neutral-500 underline">{open === b.id ? 'hide items' : 'items'}</span>
                  </button>
                  <span className={b.overdue ? 'font-bold text-red-700' : b.dueSoon ? 'font-semibold text-amber-700' : 'text-neutral-700'}>{b.dueDate ? COPY.mo.due(dayLabel(b.dueDate)) : COPY.mo.noDue}</span>
                  <span className="w-32 text-right font-bold tabular-nums">{amt(b)}</span>
                  <button type="button" disabled={busy} onClick={() => startPay(b.id)} className="rounded-full bg-[#1B4332] px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-40">Pay</button>
                </div>
                {open === b.id && (
                  <ul className="mx-3 mb-2 rounded-lg bg-neutral-50 px-3 py-1 text-sm">
                    {(b.lines ?? []).map((l, i) => (
                      <li key={i} className="flex justify-between gap-3 py-0.5"><span>{l.name} <span className="text-neutral-500">{l.quantity ?? ''} {l.unit && l.unit !== 'each' ? l.unit : ''}</span></span><span className="tabular-nums">{l.price !== null ? price(l.price, l.currency) : '—'}</span></li>
                    ))}
                    {b.receivedAt && <li className="py-0.5 text-xs text-neutral-500">{COPY.mo.received(dayLabel(b.receivedAt.slice(0, 10)))}</li>}
                  </ul>
                )}
                {paying === b.id && (
                  <div className="mx-3 mb-3 space-y-2 rounded-xl border border-[#C1C8C2] bg-[#F9FAF6] p-3">
                    <p className="font-semibold">Pay {amt(b)} to {g.name} by QR in the bank app, then add the screenshot.</p>
                    <label className="block text-sm">Screenshot of the “paid” screen
                      <input type="file" accept="image/*" className="mt-1 block w-full text-sm"
                        onChange={(e) => { const f = e.target.files?.[0]; if (f) shrinkPhoto(f).then(setShot).catch(() => setShot(null)); }} />
                    </label>
                    <label className="block text-sm">Bank reference (if you have it)
                      <input value={ref} onChange={(e) => setRef(e.target.value)} maxLength={60} className="mt-1 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2" />
                    </label>
                    <div className="flex gap-2">
                      <button type="button" disabled={busy || !shot} onClick={() => { if (shot) void onPay(b.id, shot, ref).then((ok) => { if (ok) setPaying(null); }); }}
                        className="rounded-full bg-[#1B4332] px-5 py-2 text-sm font-semibold text-white disabled:opacity-40">Save payment</button>
                      <button type="button" onClick={() => setPaying(null)} className="rounded-full border border-neutral-300 px-4 py-2 text-sm">Cancel</button>
                    </div>
                    <p className="text-xs text-neutral-500">Cash from the till is paid on the phone (Purchasing → History), where the cashier types their PIN.</p>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function MoneyView({ page, date, onPage }: { page: MoneyPage; date: string; onPage: (p: MoneyPage) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const t = page.day.totals;
  const amt = (a: Amount) => both(a.usdCents, a.khrRiel);
  const pay = (id: number, photo: string, reference: string) => {
    setBusy(true); setErr(null);
    return api.post(`/office/owed/${id}/paid`, { photo, reference }, { params: { date } })
      .then(({ data }) => { onPage(data); return true; })
      .catch((x) => { setErr(errorText(x)); return false; })
      .finally(() => setBusy(false));
  };
  const box = 'rounded-xl border px-3 py-2';
  const period = (title: string, p: SpendPeriod) => (
    <div className="min-w-64 flex-1">
      <h3 className="flex items-baseline gap-2 px-3 py-1.5 text-sm font-bold">{title}<span className="text-xs font-normal text-neutral-600">{COPY.weekLabel(dayLabel(p.from), dayLabel(p.to))}</span></h3>
      <ul className="divide-y divide-neutral-100 text-sm">
        {p.rows.map((r) => (
          <li key={r.type} className={`flex justify-between gap-3 px-3 py-1 ${r.type === 'tips' ? 'text-neutral-500' : ''}`}>
            <span>{COPY.mo.types[r.type] ?? r.type}</span><span className="tabular-nums">{amt(r)}</span>
          </li>
        ))}
        <li className="flex justify-between gap-3 px-3 py-1.5 font-bold">
          <span>{COPY.mo.total}</span>
          <span className="text-right tabular-nums">{both(p.totalUsdCents, p.totalKhrRiel)}{p.totalKhrRiel > 0 && <span className="block text-xs font-normal text-neutral-600">{COPY.mo.about(usd(p.totalAsUsdCents / 100))}</span>}</span>
        </li>
      </ul>
    </div>
  );
  return (
    <div className="space-y-3">
      <section className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className={`${box} border-violet-200 bg-violet-50/50`}><p className="text-xs font-semibold text-neutral-600">{COPY.mo.fromTill}</p><p className="text-lg font-bold tabular-nums">{amt(t.till)}</p></div>
        <div className={`${box} border-blue-200 bg-blue-50/50`}><p className="text-xs font-semibold text-neutral-600">{COPY.mo.byOwner}</p><p className="text-lg font-bold tabular-nums">{amt(t.owner)}</p></div>
        <div className={`${box} border-neutral-200 bg-white`}><p className="text-xs font-semibold text-neutral-600">{COPY.mo.tips}</p><p className="text-lg font-bold tabular-nums">{amt(t.tips)}</p></div>
        <div className={`${box} ${page.owed.overdue ? 'border-red-200 bg-red-50 text-red-800' : 'border-amber-200 bg-amber-50/50'}`}>
          <p className="text-xs font-semibold opacity-80">{COPY.mo.owed}</p><p className="text-lg font-bold tabular-nums">{amt(page.owed.total)}</p>
          {page.owed.overdue > 0 && <p className="text-xs font-semibold">{COPY.mo.overdue(page.owed.overdue)}</p>}
        </div>
      </section>

      {err && <p className="text-sm font-semibold text-red-700">{err}</p>}

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="flex flex-wrap items-baseline gap-x-3 border-b border-neutral-100 px-3 py-2 font-bold">{COPY.mo.dayTitle}<span className="text-xs font-normal text-neutral-600">{COPY.mo.inShift}</span></h2>
        {page.day.lines.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.mo.none}</p>}
        <ol className="divide-y divide-neutral-100 text-sm">
          {page.day.lines.map((l) => (
            <li key={l.key} className="grid grid-cols-[3rem_1fr_auto] gap-x-3 px-3 py-1.5 sm:grid-cols-[3rem_6rem_1fr_11rem_6rem_9rem]">
              <span className="tabular-nums text-neutral-600">{l.time ?? ''}</span>
              <span className="hidden truncate sm:block">{l.by ?? ''}</span>
              <span className="min-w-0 truncate">{l.order ? <><b>{l.order.vendor || l.order.number}</b> <span className="text-neutral-500">{l.order.number}</span></> : l.what}</span>
              <span className="hidden text-neutral-700 sm:block">{COPY.mo.types[l.type] ?? l.type}</span>
              <span className={`hidden text-xs font-semibold sm:block ${l.source === 'till' ? 'text-violet-700' : 'text-blue-700'}`}>{l.source === 'till' ? COPY.mo.till : COPY.mo.owner}</span>
              <span className="text-right font-semibold tabular-nums">{both(l.usdCents, l.khrRiel)}</span>
            </li>
          ))}
        </ol>
      </section>

      <BillsOwed owed={page.owed} busy={busy} onPay={pay} />

      <SalariesCard />

      <WhoWePayCard />

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="flex flex-wrap items-baseline gap-x-3 border-b border-neutral-100 px-3 py-2 font-bold">{COPY.mo.spendTitle}<span className="text-xs font-normal text-neutral-600">{COPY.mo.tipsNote}</span></h2>
        <div className="flex flex-wrap divide-neutral-100 sm:divide-x">
          {period(COPY.mo.week, page.spending.week)}
          {period(COPY.mo.month, page.spending.month)}
        </div>
      </section>
    </div>
  );
}

interface BookLine { code: string; name: string; debitUsd: number; creditUsd: number; debitKhr: number; creditKhr: number }
interface OfficeAccountRow { code: string; name: string; type: string; toi: string | null; monthly: string | null; khmer: string | null; heading?: true }
interface BooksPage {
  day: {
    date: string; entries: { key: string; title: string; lines: BookLine[] }[];
    totals: { debitUsd: number; creditUsd: number; debitKhr: number; creditKhr: number };
    checks: { balancedUsd: boolean; balancedKhr: boolean; matchesDay: boolean };
    needsAccount: { code: string; usd: number; khr: number }[];
    notBooked: { what: string; usd: number; khr: number }[];
  };
  settings: { groups: Record<string, string>; kinds: Record<string, string>; vat: 'none' | 'included' };
  groups: { id: string; name: string }[];
  accounts: OfficeAccountRow[];
}
interface BooksMonthData { from: string; to: string; days: number; balanced: boolean; accounts: { code: string; name: string; type: string; toi: string | null; usd: number; khr: number }[]; totals: { revenueUsd: number; expenseUsd: number; expenseKhr: number } }

function BooksView({ page, date, period, onPage }: { page: BooksPage; date: string; period: 'day' | 'month'; onPage: (p: BooksPage) => void }) {
  const [groups, setGroups] = useState(page.settings.groups);
  const [kinds, setKinds] = useState(page.settings.kinds);
  const [vat, setVat] = useState(page.settings.vat);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [month, setMonth] = useState<BooksMonthData | null>(null);
  const [showChart, setShowChart] = useState(false);
  const d = page.day;
  const ok = d.checks.balancedUsd && d.checks.balancedKhr;
  const name = (code: string) => page.accounts.find((x) => x.code === code)?.name ?? code;
  const money = (usdV: number, khr: number) => {
    if (!usdV && !khr) return '';
    const neg = usdV < 0 || (!usdV && khr < 0);
    return `${neg ? '−' : ''}${both(Math.round(Math.abs(usdV) * 100), Math.abs(khr))}`;
  };
  const options = (types: string[]) => page.accounts.filter((x) => !x.heading && types.includes(x.type));
  const save = () => {
    setBusy(true); setNote(null);
    api.post('/office/books/settings', { groups, kinds, vat }, { params: { date } })
      .then(({ data }) => { onPage(data); setNote(COPY.bk.saved); })
      .catch((x) => setNote(errorText(x)))
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    if (period !== 'month') return;
    let live = true;
    api.get('/office/books/month', { params: { date } })
      .then(({ data }) => { if (live) setMonth(data); })
      .catch((x) => { if (live) setNote(errorText(x)); });
    return () => { live = false; };
  }, [period, date, page]);
  const pill = (good: boolean, yes: string, no: string) => (
    <span className={`rounded-full px-3 py-1 text-sm font-semibold ${good ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>{good ? '✓ ' : '! '}{good ? yes : no}</span>
  );
  const select = 'h-9 rounded-md border border-neutral-300 bg-white px-2 text-sm';
  return (
    <div className="space-y-3">
      {period === 'day' && (<>
      <div className="flex flex-wrap items-center gap-2">
        {pill(ok, COPY.bk.balanced, COPY.bk.notBalanced)}
        {pill(d.checks.matchesDay, COPY.bk.matches, COPY.bk.notMatches)}
      </div>
      {d.needsAccount.map((n) => (
        <p key={n.code} className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{COPY.bk.needs(money(n.usd, n.khr), `${n.code} ${name(n.code)}`)}</p>
      ))}

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <div className="grid grid-cols-[4rem_1fr_8rem_8rem] gap-x-3 border-b border-neutral-200 px-3 py-1.5 text-xs font-semibold text-neutral-600">
          <span>{COPY.bk.code}</span><span>{COPY.bk.account}</span><span className="text-right">{COPY.bk.debit}</span><span className="text-right">{COPY.bk.credit}</span>
        </div>
        {d.entries.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.bk.none}</p>}
        {d.entries.map((e) => (
          <div key={e.key} className="border-b border-neutral-100 last:border-b-0">
            <p className="px-3 pt-2 text-sm font-bold">{e.key === 'sales' ? COPY.bk.sales : e.title}</p>
            <ul className="pb-1.5 text-sm">
              {e.lines.map((l) => (
                <li key={l.code} className="grid grid-cols-[4rem_1fr_8rem_8rem] gap-x-3 px-3 py-0.5">
                  <span className="tabular-nums text-neutral-500">{l.code}</span>
                  <span className={`${l.creditUsd || l.creditKhr ? 'pl-6' : ''} ${l.code === '49999' || l.code === '69999' ? 'font-semibold text-amber-800' : ''}`}>{l.name}</span>
                  <span className="text-right tabular-nums">{money(l.debitUsd, l.debitKhr)}</span>
                  <span className="text-right tabular-nums">{money(l.creditUsd, l.creditKhr)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
        {d.entries.length > 0 && (
          <div className="grid grid-cols-[4rem_1fr_8rem_8rem] gap-x-3 border-t border-neutral-200 px-3 py-1.5 text-sm font-bold">
            <span /><span>{COPY.bk.total}</span>
            <span className="text-right tabular-nums">{money(d.totals.debitUsd, d.totals.debitKhr)}</span>
            <span className="text-right tabular-nums">{money(d.totals.creditUsd, d.totals.creditKhr)}</span>
          </div>
        )}
      </section>
      {d.notBooked.length > 0 && (
        <p className="px-1 text-sm text-neutral-600">{COPY.bk.tips(both(Math.round(d.notBooked.reduce((a, x) => a + x.usd, 0) * 100), d.notBooked.reduce((a, x) => a + x.khr, 0)))}</p>
      )}

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.bk.setup}</h2>
        <div className="grid gap-4 p-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <h3 className="text-sm font-bold">{COPY.bk.groups}</h3>
            {page.groups.map((g) => (
              <label key={g.id} className="flex items-center gap-2 text-sm">
                <span className="w-24 shrink-0 truncate">{g.name}</span>
                <select className={`${select} min-w-0 flex-1`} value={groups[g.id] ?? '49999'} onChange={(x) => setGroups({ ...groups, [g.id]: x.target.value })}>
                  {options(['Revenue']).map((o) => <option key={o.code} value={o.code}>{o.code} {o.name}</option>)}
                </select>
              </label>
            ))}
          </div>
          <div className="space-y-1.5">
            <h3 className="text-sm font-bold">{COPY.bk.kinds}</h3>
            {Object.keys(kinds).map((k) => (
              <label key={k} className="flex flex-wrap items-center gap-x-2 text-sm">
                <span className="w-full">{COPY.bk.kindNames[k] ?? k}</span>
                <select className={`${select} min-w-0 flex-1`} value={kinds[k]} onChange={(x) => setKinds({ ...kinds, [k]: x.target.value })}>
                  {options(['Expense', 'Asset']).map((o) => <option key={o.code} value={o.code}>{o.code} {o.name}</option>)}
                </select>
              </label>
            ))}
          </div>
          <div className="space-y-1.5">
            <h3 className="text-sm font-bold">{COPY.bk.vat}</h3>
            {(['none', 'included'] as const).map((v) => (
              <label key={v} className="flex items-center gap-2 text-sm">
                <input type="radio" name="vat" checked={vat === v} onChange={() => setVat(v)} className="size-4" />
                {v === 'none' ? COPY.bk.vatNone : COPY.bk.vatIncluded}
              </label>
            ))}
            <div className="flex items-center gap-3 pt-2">
              <button type="button" disabled={busy} onClick={save} className="h-9 rounded-md bg-neutral-900 px-4 text-sm font-semibold text-white disabled:opacity-40">{COPY.bk.save}</button>
              {note && <span className="text-sm font-semibold text-neutral-700">{note}</span>}
            </div>
          </div>
        </div>
      </section>

      </>)}

      {period === 'month' && (
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <div className="flex flex-wrap items-baseline gap-3 border-b border-neutral-100 px-3 py-2">
          <h2 className="font-bold">{COPY.bk.month}</h2>
          {month && <span className="text-xs text-neutral-600">{COPY.bk.monthTitle(dayLabel(month.from), dayLabel(month.to), month.days)}</span>}
          {!month && <span className="ml-auto text-sm text-neutral-500">{COPY.loading}</span>}
          {month && <span className="ml-auto">{pill(month.balanced, COPY.bk.balanced, COPY.bk.notBalanced)}</span>}
        </div>
        {month && (['Revenue', 'Expense', 'other'] as const).map((grp) => {
          const rows = month.accounts.filter((x) => (grp === 'other' ? x.type !== 'Revenue' && x.type !== 'Expense' : x.type === grp));
          if (rows.length === 0) return null;
          return (
            <div key={grp} className="border-b border-neutral-100 last:border-b-0">
              <p className="px-3 pt-2 text-sm font-bold">{grp === 'Revenue' ? COPY.bk.revenue : grp === 'Expense' ? COPY.bk.expense : COPY.bk.other}</p>
              <ul className="pb-1.5 text-sm">
                {rows.map((x) => (
                  <li key={x.code} className="grid grid-cols-[4rem_1fr_3.5rem_9rem] gap-x-3 px-3 py-0.5">
                    <span className="tabular-nums text-neutral-500">{x.code}</span><span>{x.name}</span>
                    <span className="text-xs text-neutral-500">{x.toi ?? ''}</span>
                    <span className="text-right tabular-nums">{money(x.usd, x.khr)}</span>
                  </li>
                ))}
                {grp !== 'other' && (
                  <li className="grid grid-cols-[4rem_1fr_3.5rem_9rem] gap-x-3 px-3 pt-1 font-bold">
                    <span /><span>{COPY.bk.total}</span><span />
                    <span className="text-right tabular-nums">{grp === 'Revenue' ? money(month.totals.revenueUsd, 0) : money(month.totals.expenseUsd, month.totals.expenseKhr)}</span>
                  </li>
                )}
              </ul>
            </div>
          );
        })}
      </section>
      )}

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <div className="flex items-center border-b border-neutral-100 px-3 py-2">
          <h2 className="font-bold">{COPY.bk.chart}</h2>
          <button type="button" onClick={() => setShowChart((v) => !v)} className="ml-auto text-sm font-semibold underline">{showChart ? COPY.bk.hideChart : COPY.bk.showChart}</button>
        </div>
        {showChart && (
          <ul className="divide-y divide-neutral-100 text-sm">
            {page.accounts.map((x) => (
              <li key={x.code} className={`grid grid-cols-[4rem_1fr_5rem_3.5rem] gap-x-3 px-3 py-1 ${x.heading ? 'font-bold' : ''}`}>
                <span className="tabular-nums text-neutral-500">{x.code}</span>
                <span>{x.name}{x.khmer ? <span className="ml-2 text-neutral-500">{x.khmer}</span> : null}</span>
                <span className="text-neutral-600">{x.type}</span>
                <span className="text-xs text-neutral-500">{x.toi ?? ''}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

interface PlData {
  from: string; to: string; days: number; rate: number; balanced: boolean;
  sections: { key: 'sales' | 'cost' | 'expenses' | 'other'; lines: { code: string; name: string; toi: string | null; usd: number; khr: number }[]; usd: number; khr: number }[];
  grossProfitUsd: number; grossMarginPct: number | null; netUsd: number; netKhr: number; netAsUsd: number;
  salesSplit?: { day: Record<string, number>; night: Record<string, number>; codes: string[] } | null;
}

function money2(usdV: number, khr = 0): string {
  if (!usdV && !khr) return usd(0);
  const neg = usdV < 0 || (!usdV && khr < 0);
  return `${neg ? '−' : ''}${both(Math.round(Math.abs(usdV) * 100), Math.abs(khr))}`;
}

function PlView({ data }: { data: PlData }) {
  const sec = (k: PlData['sections'][number]['key']) => data.sections.find((x) => x.key === k);
  const sales = sec('sales');
  const cost = sec('cost');
  const uncategorized = data.sections.some((x) => x.lines.some((l) => l.code === '49999' || l.code === '69999'));
  const split = data.salesSplit ?? null;
  const row = 'grid grid-cols-[4rem_1fr_3.5rem_13rem] gap-x-3 px-3 py-0.5';
  const block = (k: PlData['sections'][number]['key'], title: string) => {
    const x = sec(k);
    if (!x || (x.lines.length === 0 && k !== 'cost')) return null;
    return (
      <div className="border-b border-neutral-100 py-1.5">
        <p className="px-3 text-sm font-bold">{title}</p>
        <ul className="text-sm">
          {k === 'sales' && split && (['day', 'night'] as const).map((part) => {
            // Breakfast/lunch always shows Food and Beer; dinner Food, Beer and Bar; other lines only when sold.
            const always = part === 'day' ? ['food', 'beer'] : ['food', 'beer', 'bar'];
            const kinds = ['food', 'beer', 'bar', 'soft', 'other'].filter((kind) => always.includes(kind) || split[part][kind]);
            const sum = kinds.reduce((a, kind) => a + (split[part][kind] || 0), 0);
            return (
              <Fragment key={part}>
                <li className={`${row} pt-1`}><span /><span className="font-semibold">{part === 'day' ? COPY.pl.day : COPY.pl.night} <span className="text-xs font-normal text-neutral-500">{part === 'day' ? COPY.pl.dayNote : COPY.pl.nightNote}</span></span><span /><span className="text-right tabular-nums font-semibold">{money2(Math.round(sum * 100) / 100)}</span></li>
                {kinds.map((kind) => (
                  <li key={kind} className={row}><span /><span className="pl-4">{COPY.pl.kinds[kind]}</span><span /><span className="text-right tabular-nums">{money2(split[part][kind] || 0)}</span></li>
                ))}
              </Fragment>
            );
          })}
          {x.lines.filter((l) => !(k === 'sales' && split?.codes.includes(l.code))).map((l) => (
            <li key={l.code} className={row}>
              <span className="tabular-nums text-neutral-500">{l.code}</span>
              <span className={l.code === '49999' || l.code === '69999' ? 'font-semibold text-amber-800' : ''}>{l.name}</span>
              <span className="text-xs text-neutral-500">{l.toi ?? ''}</span>
              <span className="text-right tabular-nums">{money2(l.usd, l.khr)}</span>
            </li>
          ))}
          <li className={`${row} font-bold`}><span /><span>{COPY.pl.total}</span><span /><span className="text-right tabular-nums">{money2(x.usd, x.khr)}</span></li>
        </ul>
      </div>
    );
  };
  return (
    <div className="space-y-3">
      {cost && cost.lines.length === 0 && <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{COPY.pl.noCost}</p>}
      {uncategorized && <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{COPY.pl.uncategorized}</p>}
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <div className="flex flex-wrap items-baseline gap-3 border-b border-neutral-200 px-3 py-2">
          <h2 className="font-bold">{COPY.pl.title}</h2>
          <span className="text-xs text-neutral-600">{COPY.bk.monthTitle(dayLabel(data.from), dayLabel(data.to), data.days)}</span>
        </div>
        {block('sales', COPY.pl.sales)}
        {block('cost', COPY.pl.cost)}
        <div className={`${row} border-b border-neutral-200 py-1.5 font-bold`}>
          <span /><span>{COPY.pl.gross}{data.grossMarginPct !== null && sales && sales.usd > 0 ? <span className="ml-2 text-xs font-normal text-neutral-600">{COPY.pl.margin(data.grossMarginPct)}</span> : null}</span><span />
          <span className="text-right tabular-nums">{money2(data.grossProfitUsd)}</span>
        </div>
        {block('expenses', COPY.pl.expenses)}
        {block('other', COPY.pl.other)}
        <div className={`${row} py-2 text-base font-black`}>
          <span /><span>{COPY.pl.net}</span><span />
          <span className="text-right tabular-nums">{money2(data.netUsd, data.netKhr)}{data.netKhr !== 0 && <span className="block text-xs font-normal text-neutral-600">{COPY.pl.about(money2(data.netAsUsd), data.rate.toLocaleString('en-US'))}</span>}</span>
        </div>
      </section>
    </div>
  );
}

interface ReceivablesData {
  today: string;
  card: { days: { date: string; usd: number }[]; usd: number; feePercent: number };
  unpaid: { bills: { id: number; label: string; order: string | null; created: string; ageDays: number; usd: number }[]; usd: number };
  totalUsd: number;
}

function ReceivablesView({ data }: { data: ReceivablesData }) {
  const box = 'rounded-xl border px-3 py-2';
  return (
    <div className="space-y-3">
      <section className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className={`${box} border-neutral-300 bg-white`}><p className="text-xs font-semibold text-neutral-600">{COPY.rc.total}</p><p className="text-lg font-bold tabular-nums">{money2(data.totalUsd)}</p></div>
        <div className={`${box} border-blue-200 bg-blue-50/50`}><p className="text-xs font-semibold text-neutral-600">{COPY.rc.card}</p><p className="text-lg font-bold tabular-nums">{money2(data.card.usd)}</p></div>
        <div className={`${box} border-amber-200 bg-amber-50/50`}><p className="text-xs font-semibold text-neutral-600">{COPY.rc.unpaid}</p><p className="text-lg font-bold tabular-nums">{money2(data.unpaid.usd)}</p></div>
      </section>
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="flex flex-wrap items-baseline gap-x-3 border-b border-neutral-100 px-3 py-2 font-bold">{COPY.rc.card}<span className="text-xs font-normal text-neutral-600">{COPY.rc.cardNote(data.card.feePercent)}</span></h2>
        {data.card.days.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.rc.noCard}</p>}
        <ul className="grid grid-cols-2 gap-x-6 px-3 py-1.5 text-sm sm:grid-cols-4">
          {data.card.days.map((d) => (
            <li key={d.date} className="flex justify-between py-0.5"><span>{dayLabel(d.date)}</span><span className="tabular-nums">{money2(d.usd)}</span></li>
          ))}
        </ul>
      </section>
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.rc.unpaid}</h2>
        {data.unpaid.bills.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.rc.noUnpaid}</p>}
        <ul className="divide-y divide-neutral-100 text-sm">
          {data.unpaid.bills.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center gap-x-4 px-3 py-1.5">
              <span className="min-w-32 flex-1 font-semibold">{b.label || b.order || b.id}{b.order && b.label ? <span className="ml-2 font-normal text-neutral-500">{b.order}</span> : null}</span>
              <span className="text-neutral-600">{dayLabel(b.created)}</span>
              <span className={b.ageDays > 7 ? 'font-semibold text-red-700' : 'text-neutral-600'}>{COPY.rc.age(b.ageDays)}</span>
              <span className="w-24 text-right font-bold tabular-nums">{money2(b.usd)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

interface TaxData {
  from: string; to: string; complete: boolean; dueOn: string; vat: 'none' | 'included'; rate: number; turnoverUsd: number;
  prepayment: { rate: number; baseUsd: number; usd: number };
  vatReturn: { outputUsd: number; inputUsd: number; payableUsd: number } | null;
  withholding: { usd: number; recorded: boolean };
  salary: { recorded: boolean };
}

function TaxView({ data }: { data: TaxData }) {
  const riel = (v: number) => `${Math.round(v * data.rate).toLocaleString('en-US')}៛`;
  const row = 'grid grid-cols-[1fr_8rem_9rem] items-baseline gap-x-3 px-3 py-2';
  const note = 'px-3 pb-2 text-sm text-neutral-600';
  return (
    <div className="space-y-3">
      <p className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-semibold text-blue-900">{COPY.tx.due(dayLabel(data.dueOn))}</p>
      {!data.complete && <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{COPY.tx.partial}</p>}
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <div className="flex flex-wrap items-baseline gap-3 border-b border-neutral-200 px-3 py-2">
          <h2 className="font-bold">{COPY.tx.title}</h2>
          <span className="text-xs text-neutral-600">{COPY.tx.period(dayLabel(data.from), dayLabel(data.to))}</span>
        </div>
        <div className={`${row} border-b border-neutral-100 text-xs font-semibold text-neutral-600`}><span>{COPY.tx.item}</span><span className="text-right">{COPY.tx.amount}</span><span className="text-right">{COPY.tx.riel}</span></div>

        <div className="border-b border-neutral-100">
          <div className={row}><span className="font-bold">{COPY.tx.ptoi}</span><span className="text-right font-bold tabular-nums">{money2(data.prepayment.usd)}</span><span className="text-right tabular-nums text-neutral-700">{riel(data.prepayment.usd)}</span></div>
          <p className={note}>{COPY.tx.ptoiBase(money2(data.prepayment.baseUsd))}</p>
        </div>

        <div className="border-b border-neutral-100">
          {data.vatReturn ? (
            <>
              <div className={row}><span className="font-bold">{COPY.tx.vat}</span><span /><span /></div>
              <div className={`${row} py-0.5 text-sm`}><span className="pl-4">{COPY.tx.vatOut}</span><span className="text-right tabular-nums">{money2(data.vatReturn.outputUsd)}</span><span className="text-right tabular-nums text-neutral-700">{riel(data.vatReturn.outputUsd)}</span></div>
              <div className={`${row} py-0.5 text-sm`}><span className="pl-4">{COPY.tx.vatIn}</span><span className="text-right tabular-nums">{money2(-data.vatReturn.inputUsd)}</span><span className="text-right tabular-nums text-neutral-700">{riel(data.vatReturn.inputUsd)}</span></div>
              <div className={row}><span className="pl-4 font-bold">{COPY.tx.vatPay}</span><span className="text-right font-bold tabular-nums">{money2(data.vatReturn.payableUsd)}</span><span className="text-right tabular-nums text-neutral-700">{riel(data.vatReturn.payableUsd)}</span></div>
            </>
          ) : (
            <>
              <div className={row}><span className="font-bold">{COPY.tx.vat}</span><span className="text-right tabular-nums">{money2(0)}</span><span /></div>
              <p className={note}>{COPY.tx.vatNone}</p>
            </>
          )}
        </div>

        <div className="border-b border-neutral-100">
          <div className={row}><span className="font-bold">{COPY.tx.wht}</span><span className="text-right tabular-nums">{money2(data.withholding.usd)}</span><span className="text-right tabular-nums text-neutral-700">{data.withholding.recorded ? riel(data.withholding.usd) : ''}</span></div>
          {!data.withholding.recorded && <p className={note}>{COPY.tx.whtNone}</p>}
        </div>

        <div>
          <div className={row}><span className="font-bold">{COPY.tx.salary}</span><span /><span /></div>
          {!data.salary.recorded && <p className={note}>{COPY.tx.salaryNone}</p>}
        </div>
      </section>
      <p className="px-1 text-sm text-neutral-600">{COPY.tx.rielNote(data.rate.toLocaleString('en-US'))}</p>
      <p className="px-1 text-sm font-semibold text-neutral-700">{COPY.tx.check}</p>
    </div>
  );
}

interface BankRecData {
  from: string; to: string; rate: number;
  coverage: { first: string | null; last: string | null; messages: number };
  arrived: { usd: number; count: number };
  open: { usd: number; count: number };
  byKind: Record<'qr' | 'qr_rung_other' | 'card' | 'card_unconfirmed' | 'cash_deposit' | 'explained' | 'unexplained', { usd: number; count: number }>;
  lines: { key: string; date: string; time: string; amount: number; currency: string; usd: number; kind: string; detail: string; reason?: string }[];
  onTheWay: { qrNoMoney: { usd: number; count: number }; inSafe: { usd: number; khr: number; count: number }; card: { usd: number; days: number } };
  aba: { usd: number; khr: number; count: number };
  reasons: { code: string; label: string }[];
}

function BankRecView({ data, onChanged }: { data: BankRecData; onChanged: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const k = data.byKind;
  const row = 'flex items-baseline justify-between gap-3 px-3 py-1.5';
  const item = (label: string, v: { usd: number; count: number }, tone = '') => (v.count === 0 ? null : (
    <li className={`${row} ${tone}`}><span>{label}<span className="ml-2 text-xs text-neutral-500">{v.count}</span></span><span className="tabular-nums">{money2(v.usd)}</span></li>
  ));
  const unexplained = data.lines.filter((l) => l.kind === 'unexplained');
  const save = (l: BankRecData['lines'][number]) => {
    setErr(null);
    api.post('/office/explain', { date: l.date, key: l.key, reason, note, withLinks: false })
      .then(() => { setOpen(null); setReason(''); setNote(''); onChanged(); })
      .catch((x) => setErr(errorText(x)));
  };
  const amount = (l: BankRecData['lines'][number]) => (l.currency === 'KHR' ? `${Math.round(l.amount).toLocaleString('en-US')}៛` : money2(l.amount));
  return (
    <div className="space-y-3">
      <p className="px-1 text-sm text-neutral-600">{data.coverage.first && data.coverage.last ? COPY.br.covers(dayLabel(data.coverage.first.slice(0, 10)), dayLabel(data.coverage.last.slice(0, 10))) : COPY.br.noMessages}</p>
      <div className="grid gap-3 md:grid-cols-2">
        <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
          <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.br.atBank}</h2>
          <ul className="text-sm">
            {item(COPY.br.qr, k.qr)}
            {item(COPY.br.qrOther, k.qr_rung_other)}
            {item(COPY.br.card, k.card)}
            {item(COPY.br.cardNo, k.card_unconfirmed, 'text-amber-800')}
            {item(COPY.br.cash, k.cash_deposit)}
            {item(COPY.br.explained, k.explained)}
            {item(COPY.br.open, k.unexplained, 'font-semibold text-red-700')}
            <li className={`${row} border-t border-neutral-200 font-bold`}><span>{COPY.br.total}</span><span className="tabular-nums">{money2(data.arrived.usd)}</span></li>
          </ul>
          {data.aba.count > 0 && <p className="border-t border-neutral-100 px-3 py-1.5 text-xs text-neutral-600">{COPY.br.aba(money2(data.aba.usd, data.aba.khr), data.aba.count)}</p>}
        </section>
        <section className="overflow-hidden rounded-2xl border border-amber-200 bg-white">
          <h2 className="border-b border-amber-100 px-3 py-2 font-bold">{COPY.br.missing}</h2>
          <ul className="text-sm">
            <li className={row}><span>{COPY.br.qrNoMoney(data.onTheWay.qrNoMoney.count)}</span><span className="tabular-nums">{money2(data.onTheWay.qrNoMoney.usd)}</span></li>
            <li className={row}><span>{COPY.br.inSafe(data.onTheWay.inSafe.count)}</span><span className="tabular-nums">{money2(data.onTheWay.inSafe.usd, data.onTheWay.inSafe.khr)}</span></li>
            <li className={row}><span>{COPY.br.cardWaiting(data.onTheWay.card.days)}</span><span className="tabular-nums">{money2(data.onTheWay.card.usd)}</span></li>
          </ul>
        </section>
      </div>
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.br.openTitle}</h2>
        {err && <p className="px-3 py-1 text-sm font-semibold text-red-700">{err}</p>}
        {unexplained.length === 0 && <p className="px-3 py-4 text-neutral-600">{COPY.br.none}</p>}
        <ul className="divide-y divide-neutral-100 text-sm">
          {unexplained.map((l) => (
            <li key={l.key} className="px-3 py-1.5">
              <div className="flex flex-wrap items-center gap-x-4">
                <span className="w-28">{dayLabel(l.date)}</span>
                <span className="w-12 tabular-nums text-neutral-600">{l.time}</span>
                <span className="w-28 text-right font-bold tabular-nums">{amount(l)}</span>
                <button type="button" onClick={() => { setOpen(open === l.key ? null : l.key); setReason(''); setNote(''); }}
                  className="ml-auto rounded-md border border-red-300 px-3 py-0.5 text-sm font-semibold text-red-700">{COPY.explain}</button>
              </div>
              {open === l.key && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {data.reasons.map((r) => (
                    <button key={r.code} type="button" onClick={() => setReason(r.code)}
                      className={`rounded-full border px-3 py-1 text-sm ${reason === r.code ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-300'}`}>{r.label}</button>
                  ))}
                  <input value={note} onChange={(x) => setNote(x.target.value)} placeholder={COPY.br.note} className="h-8 min-w-40 flex-1 rounded-md border border-neutral-300 px-2" />
                  <button type="button" disabled={!reason} onClick={() => save(l)} className="h-8 rounded-md bg-neutral-900 px-4 font-semibold text-white disabled:opacity-40">{COPY.br.save}</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

interface OwnerDevice { id: number; label: string; userAgent: string; createdAt: string; approvedAt: string | null; lastUsedAt: string | null; state: 'approved' | 'pending'; thisOne: boolean }
interface DevicesData { approvalOn: boolean; envOff: boolean; codesLeft: number; devices: OwnerDevice[]; codes?: string[] }

/** "Chrome on Windows" from a browser's user agent; enough to recognise a computer. */
function describeAgent(ua: string): string {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

interface CashierIncident { date: string; time: string; kind: 'drawer_short' | 'drawer_over' | 'qr_not_received' | 'payment_changed'; amount: number; note: string | null; counted: boolean }
interface CashierRow { name: string; shifts: number; salesUsd: number; drawerOverUsd: number; drawerShortUsd: number; qrNotReceived: number; qrNotReceivedUsd: number; paymentChanges?: number; lossUsd: number; incidents: CashierIncident[]; shiftList?: CashierShift[] }
interface CashiersData { month: string; days: number; daysWithoutBank: number; people: CashierRow[] }

/** Office → Cashiers: per person for a month (losses still count after they are explained). */
function CashiersView() {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [data, setData] = useState<CashiersData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.get('/office/cashiers', { params: { month } }).then(({ data: d }) => { if (live) { setData(d); setErr(null); } }).catch((x) => { if (live) setErr(errorText(x)); });
    return () => { live = false; };
  }, [month]);
  const usd = (n: number) => `$${n.toFixed(2)}`;
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-bold">Cashiers</h2>
        <input type="month" aria-label="Month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} className="rounded-lg border border-neutral-200 bg-white px-2 py-1 text-sm" />
        {data && <span className="text-sm text-neutral-500">{data.days} days{data.daysWithoutBank ? ` · ${data.daysWithoutBank} without bank messages (QR losses not known yet)` : ''}</span>}
      </div>
      <p className="text-sm text-neutral-600">Money lost = drawer short + QR not received. A loss still counts after it is explained; a drawer over is shown but never makes up for a loss. Payment changed = tickets they rang the wrong way and fixed before closing (not a loss). Click a name to see each shift; click a shift to see the drawer and everything removed, free, discounted or refunded.</p>
      {err && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{err}</p>}
      {data && (
        <div className="overflow-x-auto rounded-2xl border border-neutral-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-neutral-50 text-left text-xs text-neutral-500">
              <tr><th className="px-3 py-2">Who</th><th className="px-3 py-2 text-right">Shifts</th><th className="px-3 py-2 text-right">Sales</th><th className="px-3 py-2 text-right">Drawer over</th><th className="px-3 py-2 text-right">Drawer short</th><th className="px-3 py-2 text-right">QR not received</th><th className="px-3 py-2 text-right" title="Paid tickets they rang whose payment was changed later (rung QR, paid cash…). Not money lost.">Payment changed</th><th className="px-3 py-2 text-right">Money lost</th></tr>
            </thead>
            <tbody>
              {data.people.length === 0 && <tr><td colSpan={8} className="px-3 py-6 text-center text-neutral-500">No shifts this month.</td></tr>}
              {data.people.map((p) => (
                <Fragment key={p.name}>
                  <tr className="cursor-pointer border-t border-neutral-100 hover:bg-neutral-50" onClick={() => setOpen(open === p.name ? null : p.name)}>
                    <td className="px-3 py-2 font-semibold">{open === p.name ? '▾' : '▸'} {p.name}{p.incidents.length > 0 && <span className="ml-1 text-xs font-normal text-neutral-500">({p.incidents.length})</span>}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.shifts}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{usd(p.salesUsd)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-neutral-600">{p.drawerOverUsd ? `+${usd(p.drawerOverUsd)}` : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.drawerShortUsd ? `−${usd(p.drawerShortUsd)}` : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.qrNotReceived ? `${p.qrNotReceived} · −${usd(p.qrNotReceivedUsd)}` : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-neutral-600">{p.paymentChanges || '—'}</td>
                    <td className={`px-3 py-2 text-right font-bold tabular-nums ${p.lossUsd > 0 ? 'text-red-700' : 'text-emerald-700'}`}>{p.lossUsd > 0 ? `−${usd(p.lossUsd)}` : '$0.00'}</td>
                  </tr>
                  {open === p.name && (
                    <tr className="bg-neutral-50"><td colSpan={8} className="p-0"><PersonShifts shifts={p.shiftList ?? []} /></td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ComputersView() {
  const [data, setData] = useState<DevicesData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [labels, setLabels] = useState<Record<number, string>>({});
  const [codes, setCodes] = useState<string[] | null>(null);
  useEffect(() => {
    let live = true;
    api.get('/owner-device/list').then(({ data: d }) => { if (live) setData(d); }).catch((x) => { if (live) setErr(errorText(x)); });
    return () => { live = false; };
  }, []);
  const post = (path: string, body: Record<string, unknown> = {}) => {
    setBusy(true);
    setErr(null);
    api.post(path, body).then(({ data: d }) => setData(d)).catch((x) => setErr(errorText(x))).finally(() => setBusy(false));
  };
  const turnOn = () => {
    setBusy(true);
    setErr(null);
    api.post('/owner-device/hello')
      .then(({ data: h }) => { try { localStorage.setItem('owner_device', h.token); } catch { /* ignore */ } return api.post('/owner-device/turn-on', { label: labels[0] || COPY.pc.myLaptop }); })
      .then(({ data: d }) => { setData(d); if (d.codes) setCodes(d.codes); })
      .catch((x) => setErr(errorText(x)))
      .finally(() => setBusy(false));
  };
  const newCodes = () => {
    setBusy(true);
    setErr(null);
    api.post('/owner-device/codes').then(({ data: d }) => { setData(d); setCodes(d.codes); }).catch((x) => setErr(errorText(x))).finally(() => setBusy(false));
  };
  const when = (t: string | null) => (t ? whenLocal(t) : COPY.pc.never);
  const waiting = data?.devices.filter((d) => d.state === 'pending') ?? [];
  const approved = data?.devices.filter((d) => d.state === 'approved') ?? [];
  return (
    <div className="space-y-3">
      {err && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{err}</p>}
      <section className="rounded-2xl border border-neutral-200 bg-white p-4">
        <h2 className="font-bold">{COPY.pc.title}</h2>
        <p className="mt-1 text-sm text-neutral-700">{COPY.pc.intro}</p>
        {data && !data.approvalOn && (
          <div className="mt-3 space-y-2">
            {data.envOff && <p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-900">{COPY.pc.envOff}</p>}
            <p className="text-sm font-semibold text-neutral-800">{COPY.pc.offNow}</p>
            <div className="flex flex-wrap items-center gap-2">
              <input value={labels[0] ?? ''} onChange={(x) => setLabels((l) => ({ ...l, 0: x.target.value }))} placeholder={COPY.pc.myLaptop} aria-label={COPY.pc.nameThis} maxLength={40}
                className="h-10 w-56 rounded-lg border border-neutral-300 px-3 text-sm" />
              <button type="button" disabled={busy || data.envOff} onClick={turnOn} className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white disabled:opacity-40">{COPY.pc.turnOn}</button>
            </div>
            <p className="text-xs text-neutral-600">{COPY.pc.turnOnHint}</p>
          </div>
        )}
        {data?.approvalOn && <p className="mt-2 text-sm font-semibold text-emerald-700">{COPY.pc.onNow}</p>}
      </section>

      {codes && (
        <section className="rounded-2xl border-2 border-neutral-900 bg-white p-4 print:border-0">
          <h2 className="text-lg font-bold">{COPY.pc.codesTitle}</h2>
          <p className="mt-1 text-sm text-neutral-700">{COPY.pc.codesHow}</p>
          <ol className="mt-3 grid grid-cols-2 gap-2 font-mono text-xl font-bold tracking-wider sm:grid-cols-4">
            {codes.map((c) => <li key={c} className="rounded-lg bg-neutral-100 px-3 py-2 text-center">{c}</li>)}
          </ol>
          <p className="mt-3 text-sm font-semibold text-red-800">{COPY.pc.codesOnce}</p>
          <div className="mt-3 flex flex-wrap gap-2 print:hidden">
            <button type="button" onClick={() => window.print()} className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white">{COPY.pc.print}</button>
            <button type="button" onClick={() => setCodes(null)} className="h-10 rounded-lg border border-neutral-300 px-4 text-sm font-semibold">{COPY.pc.savedThem}</button>
          </div>
        </section>
      )}

      {data?.approvalOn && waiting.length > 0 && (
        <section className="overflow-hidden rounded-2xl border border-amber-300 bg-amber-50">
          <h2 className="px-3 py-2 font-bold text-amber-900">{COPY.pc.waiting}</h2>
          <ul className="divide-y divide-amber-200">
            {waiting.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-sm">
                <span className="min-w-48 font-semibold">{describeAgent(d.userAgent)}</span>
                <span className="text-neutral-700">{COPY.pc.asked(when(d.createdAt))}</span>
                <input value={labels[d.id] ?? ''} onChange={(x) => setLabels((l) => ({ ...l, [d.id]: x.target.value }))} placeholder={COPY.pc.namePh} aria-label={COPY.pc.nameThis} maxLength={40}
                  className="ml-auto h-9 w-44 rounded-md border border-neutral-300 bg-white px-2" />
                <button type="button" disabled={busy} onClick={() => post(`/owner-device/${d.id}/refuse`)} className="h-9 rounded-md border border-neutral-300 bg-white px-3 font-semibold disabled:opacity-40">{COPY.pc.refuse}</button>
                <button type="button" disabled={busy} onClick={() => post(`/owner-device/${d.id}/approve`, { label: labels[d.id] })} className="h-9 rounded-md bg-neutral-900 px-3 font-semibold text-white disabled:opacity-40">{COPY.pc.approve}</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data?.approvalOn && (
        <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
          <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.pc.approved}</h2>
          <ul className="divide-y divide-neutral-100">
            {approved.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-sm">
                <span className="w-44 font-semibold">{d.label || describeAgent(d.userAgent)}{d.thisOne && <span className="ml-2 rounded bg-emerald-100 px-1.5 py-0.5 text-xs text-emerald-800">{COPY.pc.thisOne}</span>}</span>
                <span className="text-neutral-700">{describeAgent(d.userAgent)}</span>
                <span className="text-neutral-600">{COPY.pc.lastUsed(when(d.lastUsedAt ?? d.approvedAt))}</span>
                {!d.thisOne && (
                  <button type="button" disabled={busy} onClick={() => post(`/owner-device/${d.id}/remove`)} className="ml-auto text-sm font-semibold text-neutral-600 underline disabled:opacity-40">{COPY.pc.remove}</button>
                )}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-100 px-3 py-2">
            <p className="text-xs text-neutral-600">
              <span className="font-semibold text-neutral-800">{COPY.pc.codesLeft(data.codesLeft)}</span>{' '}
              <button type="button" disabled={busy} onClick={newCodes} className="font-semibold underline disabled:opacity-40">{COPY.pc.makeCodes}</button>
              <span className="block">{COPY.pc.recovery}</span>
            </p>
            <button type="button" disabled={busy} onClick={() => post('/owner-device/turn-off')} className="text-sm font-semibold text-neutral-600 underline disabled:opacity-40">{COPY.pc.turnOff}</button>
          </div>
        </section>
      )}
    </div>
  );
}

interface KnownPayer { id: number; bankName: string; who: string; kind: string; kindLabel: string; seen: number }
interface AccountsData {
  payers: KnownPayer[]; kinds: { code: string; label: string }[];
  stands: { stand: string; name: string; messages: number; first: string | null; last: string | null }[];
  withoutStand: number; aba: { deposits: number; last: string | null };
}

const whenLocal = (utc: string | null) => (utc ? new Date(`${utc.replace(' ', 'T')}Z`).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

function AccountsView() {
  const [data, setData] = useState<AccountsData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [bankName, setBankName] = useState('');
  const [whoName, setWhoName] = useState('');
  const [kind, setKind] = useState('owner_money');
  const [names, setNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.get('/office/accounts').then(({ data: d }) => { if (live) setData(d); }).catch((x) => { if (live) setErr(errorText(x)); });
    return () => { live = false; };
  }, []);
  const post = (path: string, body: Record<string, unknown>, then?: () => void) => {
    setBusy(true);
    setErr(null);
    api.post(path, body).then(({ data: d }) => { setData(d); then?.(); }).catch((x) => setErr(errorText(x))).finally(() => setBusy(false));
  };
  const field = 'h-10 rounded-lg border border-neutral-300 bg-white px-3 text-sm';
  return (
    <div className="space-y-3">
      {err && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{err}</p>}
      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.kp.accounts}</h2>
        <ul className="divide-y divide-neutral-100 text-sm">
          <li className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5">
            <span className="w-44 font-semibold">{COPY.kp.aba}</span>
            <span className="text-neutral-700">{data ? COPY.kp.abaDeposits(data.aba.deposits, data.aba.last ? dayLabel(data.aba.last) : null) : '…'}</span>
          </li>
          {data?.stands.map((a) => (
            <li key={a.stand} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5">
              <span className="w-44">
                <input value={names[a.stand] ?? a.name} placeholder={COPY.kp.standName} maxLength={40} aria-label={COPY.kp.standNameFor(a.stand)}
                  onChange={(x) => setNames((n) => ({ ...n, [a.stand]: x.target.value }))}
                  onBlur={() => names[a.stand] !== undefined && names[a.stand] !== a.name && post('/office/accounts/name', { stand: a.stand, name: names[a.stand] })}
                  className="h-9 w-full rounded-md border border-neutral-300 px-2 font-semibold" />
              </span>
              <span className="text-neutral-600">{COPY.kp.stand(a.stand)}</span>
              <span className="text-neutral-700">{COPY.kp.messages(a.messages)}</span>
              <span className="ml-auto font-semibold">{COPY.kp.uploadedTo(whenLocal(a.last))}</span>
            </li>
          ))}
          {data && data.stands.length === 0 && <li className="px-3 py-2.5 text-neutral-600">{COPY.kp.noStands}</li>}
        </ul>
        {data && data.withoutStand > 0 && <p className="border-t border-neutral-100 bg-amber-50 px-3 py-2 text-sm text-amber-900">{COPY.kp.withoutStand(data.withoutStand)}</p>}
      </section>

      <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-neutral-100 px-3 py-2">
          <h2 className="font-bold">{COPY.kp.title}</h2>
          <span className="rounded-md bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">{COPY.kp.ownerOnly}</span>
        </div>
        <p className="px-3 pt-2 text-sm text-neutral-600">{COPY.kp.intro}</p>
        <table className="mt-1 w-full table-fixed text-sm">
          <thead>
            <tr className="text-left text-xs text-neutral-600">
              <th className="w-[34%] px-3 py-1.5 font-semibold">{COPY.kp.bankNameCol}</th>
              <th className="w-[24%] py-1.5 font-semibold">{COPY.kp.whoCol}</th>
              <th className="w-[26%] py-1.5 font-semibold">{COPY.kp.kindCol}</th>
              <th className="w-[8%] py-1.5 text-right font-semibold">{COPY.kp.seenCol}</th>
              <th className="w-[8%]" />
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {data?.payers.map((p) => (
              <tr key={p.id}>
                <td className="truncate px-3 py-2 font-semibold">{p.bankName}</td>
                <td className="truncate py-2">{p.who}</td>
                <td className="truncate py-2">{p.kindLabel}</td>
                <td className="py-2 text-right tabular-nums">{p.seen}</td>
                <td className="py-2 pr-3 text-right">
                  <button type="button" disabled={busy} onClick={() => post(`/office/payers/${p.id}/remove`, {})}
                    className="text-sm font-semibold text-neutral-600 underline disabled:opacity-50">{COPY.kp.remove}</button>
                </td>
              </tr>
            ))}
            {data && data.payers.length === 0 && <tr><td colSpan={5} className="px-3 py-2.5 text-neutral-600">{COPY.kp.none}</td></tr>}
          </tbody>
        </table>
        <form className="grid gap-2 border-t border-neutral-100 p-3 sm:grid-cols-[1.4fr_1fr_1fr_auto]"
          onSubmit={(x) => { x.preventDefault(); post('/office/payers', { bankName, who: whoName, kind }, () => { setBankName(''); setWhoName(''); }); }}>
          <input value={bankName} onChange={(x) => setBankName(x.target.value)} placeholder={COPY.kp.bankNamePh} aria-label={COPY.kp.bankNameCol} maxLength={80} className={field} />
          <input value={whoName} onChange={(x) => setWhoName(x.target.value)} placeholder={COPY.kp.whoPh} aria-label={COPY.kp.whoCol} maxLength={60} className={field} />
          <select value={kind} onChange={(x) => setKind(x.target.value)} aria-label={COPY.kp.kindCol} className={field}>
            {(data?.kinds ?? []).map((k) => <option key={k.code} value={k.code}>{k.label}</option>)}
          </select>
          <button type="submit" disabled={busy || !bankName.trim() || !whoName.trim()} className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white disabled:opacity-40">{COPY.kp.add}</button>
        </form>
        <p className="border-t border-neutral-100 px-3 py-2 text-xs text-neutral-600">{COPY.kp.reupload}</p>
      </section>
    </div>
  );
}

interface PhonesData { people: { id: string; name: string }[]; phones: { id: string; userId: string; userName: string; label: string; createdAt: string; createdBy: string; lastUsedAt: string | null }[]; minutes: number }
interface PhoneCode { code: string; link: string; qr: string; expiresMs: number; name: string }

function PhonesView() {
  const [data, setData] = useState<PhonesData | null>(null);
  const [made, setMade] = useState<PhoneCode | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    let live = true;
    api.get('/office/deposit-phones').then(({ data: d }) => { if (live) setData(d); }).catch((x) => { if (live) setErr(errorText(x)); });
    return () => { live = false; };
  }, [made]);
  useEffect(() => {
    if (!made) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [made]);
  const make = (userId: string) => {
    setErr(null); setCopied(false);
    api.post('/office/deposit-phones/code', { userId }).then(({ data: d }) => { setNowMs(Date.now()); setMade(d); }).catch((x) => setErr(errorText(x)));
  };
  const remove = (id: string, who: string) => {
    if (!window.confirm(COPY.ph.confirmRemove(who))) return;
    api.post(`/office/deposit-phones/${id}/remove`).then(({ data: d }) => setData(d)).catch((x) => setErr(errorText(x)));
  };
  const leftMs = made ? made.expiresMs - nowMs : 0;
  const clockLeft = `${Math.floor(Math.max(0, leftMs) / 60000)}:${String(Math.floor((Math.max(0, leftMs) % 60000) / 1000)).padStart(2, '0')}`;
  const when = (at: string) => dayLabel(at.slice(0, 10));
  return (
    <div className="space-y-3">
      <p className="px-1 text-sm text-neutral-700">{COPY.ph.intro}</p>
      {err && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{err}</p>}
      {made && (
        <section className="rounded-2xl border-2 border-emerald-600 bg-white p-4">
          <div className="flex flex-wrap items-start gap-5">
            <img src={made.qr} alt={made.code} className="size-56 rounded-lg border" />
            <div className="min-w-60 flex-1 space-y-2">
              <p className="font-semibold">{COPY.ph.scan(made.name)}</p>
              <p className="text-4xl font-black tracking-widest">{made.code}</p>
              <p className={leftMs > 0 ? 'text-sm font-semibold text-emerald-800' : 'text-sm font-semibold text-red-700'}>{leftMs > 0 ? COPY.ph.left(clockLeft) : COPY.ph.expired}</p>
              <div className="flex gap-2">
                <button type="button" onClick={() => { navigator.clipboard?.writeText(made.link).then(() => setCopied(true)).catch(() => undefined); }}
                  className="h-9 rounded-md bg-neutral-900 px-4 text-sm font-semibold text-white">{copied ? COPY.ph.copied : COPY.ph.copy}</button>
                <button type="button" onClick={() => setMade(null)} className="h-9 rounded-md border border-neutral-300 px-4 text-sm font-semibold">{COPY.ph.close}</button>
              </div>
              <p className="break-all text-xs text-neutral-500">{made.link}</p>
              <p className="text-sm text-neutral-700">{COPY.ph.steps}</p>
            </div>
          </div>
        </section>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
          <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.ph.people}</h2>
          {data && data.people.length === 0 && <p className="px-3 py-3 text-sm text-neutral-600">{COPY.ph.noPeople}</p>}
          <ul className="divide-y divide-neutral-100">
            {data?.people.map((p) => (
              <li key={p.id} className="flex items-center justify-between px-3 py-2">
                <span className="font-semibold capitalize">{p.name}</span>
                <button type="button" onClick={() => make(p.id)} className="h-8 rounded-md bg-emerald-700 px-3 text-sm font-semibold text-white">{COPY.ph.add}</button>
              </li>
            ))}
          </ul>
        </section>
        <section className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
          <h2 className="border-b border-neutral-100 px-3 py-2 font-bold">{COPY.ph.phones}</h2>
          {data && data.phones.length === 0 && <p className="px-3 py-3 text-sm text-neutral-600">{COPY.ph.noPhones}</p>}
          <ul className="divide-y divide-neutral-100 text-sm">
            {data?.phones.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-3 px-3 py-2">
                <span className="font-semibold capitalize">{d.userName}</span>
                <span className="text-neutral-600">{d.label}</span>
                <span className="text-xs text-neutral-500">{COPY.ph.added(when(d.createdAt))} · {d.lastUsedAt ? COPY.ph.used(when(d.lastUsedAt)) : COPY.ph.never}</span>
                <button type="button" onClick={() => remove(d.id, d.userName)} className="ml-auto rounded-md border border-red-300 px-3 py-1 text-sm font-semibold text-red-700">{COPY.ph.remove}</button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

type OfficePageKey = 'bankrec' | 'sales' | 'cashiers' | 'payables' | 'receivables' | 'partners' | 'reports' | 'tax' | 'accounting' | 'computers' | 'events' | 'access' | 'messages' | 'help';
type View = 'help' | 'access' | 'signins' | 'messages' | 'acts' | 'posters' | 'posts' | 'pay' | 'events' | 'talent' | 'promos' | 'shifts' | 'partners' | 'sales' | 'day' | 'week' | 'money' | 'deposits' | 'card' | 'bank' | 'books' | 'receivables' | 'pl' | 'tax' | 'bankrec' | 'phones' | 'accounts' | 'computers' | 'cashiers';
const PAGES: OfficePageKey[] = ['sales', 'cashiers', 'bankrec', 'payables', 'receivables', 'partners', 'reports', 'tax', 'accounting', 'computers', 'events', 'access', 'messages', 'help'];
const PAGE_OF: Record<View, OfficePageKey> = { help: 'help', access: 'access', signins: 'access', messages: 'messages', acts: 'events', posters: 'events', posts: 'events', pay: 'events', events: 'events', talent: 'events', promos: 'reports', shifts: 'reports', partners: 'partners', sales: 'reports', cashiers: 'cashiers', computers: 'computers', accounts: 'bankrec', phones: 'bankrec', bankrec: 'bankrec', day: 'sales', week: 'sales', money: 'payables', deposits: 'bankrec', card: 'bankrec', bank: 'bankrec', books: 'accounting', receivables: 'receivables', pl: 'reports', tax: 'tax' };
const FIRST_VIEW: Record<OfficePageKey, View> = { help: 'help', access: 'access', messages: 'messages', events: 'acts', partners: 'partners', bankrec: 'bankrec', sales: 'day', payables: 'money', receivables: 'receivables', reports: 'sales', tax: 'tax', accounting: 'books', computers: 'computers', cashiers: 'cashiers' };
const monthLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export default function OfficePage() {
  const [today, setToday] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [denied, setDenied] = useState<null | 'login' | 'owner'>(null);
  const router = useRouter();
  const [day, setDay] = useState<Day | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [view, setView] = useState<View>('day');
  const [books, setBooks] = useState<BooksPage | null>(null);
  const [booksPeriod, setBooksPeriod] = useState<'day' | 'month'>('day');
  const [pl, setPl] = useState<PlData | null>(null);
  const [recv, setRecv] = useState<ReceivablesData | null>(null);
  // Help → "Take me there" opens Office on a page: /office?view=cashiers
  useEffect(() => {
    let live = true;
    const openFrom = (href: string) => {
      const wanted = new URLSearchParams(href.split('?')[1] ?? '').get('view');
      // After the first paint, so the page renders the same on the server and in the browser.
      if (wanted && wanted in PAGE_OF) void Promise.resolve().then(() => { if (live) setView(wanted as View); });
    };
    openFrom(window.location.search);
    const onHelp = (e: Event) => openFrom(String((e as CustomEvent<string>).detail ?? ''));
    window.addEventListener('help:open', onHelp);
    return () => { live = false; window.removeEventListener('help:open', onHelp); };
  }, []);
  const page = PAGE_OF[view];
  const subs: { id: string; active: boolean; go: () => void }[] =
    page === 'bankrec' ? (['bankrec', 'bank', 'deposits', 'card', 'accounts', 'phones'] as const).map((v) => ({ id: v, active: view === v, go: () => setView(v) }))
      : page === 'sales' ? (['day', 'week'] as const).map((v) => ({ id: v, active: view === v, go: () => setView(v) }))
        : page === 'reports' ? (['sales', 'pl', 'promos', 'shifts'] as const).map((v) => ({ id: v, active: view === v, go: () => setView(v) }))
        : page === 'access' ? (['access', 'signins'] as const).map((v) => ({ id: v, active: view === v, go: () => setView(v) }))
        : page === 'events' ? (['acts', 'posters', 'posts', 'pay', 'talent'] as const).map((v) => ({ id: v, active: view === v, go: () => setView(v) }))
        : page === 'accounting' ? (['day', 'month'] as const).map((v) => ({ id: v, active: booksPeriod === v, go: () => setBooksPeriod(v) }))
          : [];
  const bookMonth = (view === 'books' && booksPeriod === 'month') || view === 'pl' || view === 'tax' || view === 'bankrec';
  const [brec, setBrec] = useState<BankRecData | null>(null);
  const [tax, setTax] = useState<TaxData | null>(null);
  const openPage = (pg: OfficePageKey) => setView(FIRST_VIEW[pg]);
  const step = (n: number) => {
    if (!date) return date;
    if (view === 'week') return shiftDate(date, 7 * n);
    if (bookMonth) {
      const d = new Date(`${date.slice(0, 7)}-01T12:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + n);
      const first = d.toISOString().slice(0, 10);
      return first > (today ?? first) ? (today ?? first) : first;
    }
    return shiftDate(date, n);
  };
  const [money, setMoney] = useState<MoneyPage | null>(null);
  const [card, setCard] = useState<CardPage | null>(null);
  const [dep, setDep] = useState<DepositsPage | null>(null);
  const [week, setWeek] = useState<Week | null>(null);

  useEffect(() => {
    api.get('/office/me')
      .then(({ data }) => { setToday(data.today); setDate(data.today); })
      .catch((x) => setDenied((x as { response?: { status?: number } })?.response?.status === 401 ? 'login' : 'owner'));
  }, []);

  const [tick, setTick] = useState(0);
  const [doneKey, setDoneKey] = useState('');
  const key = `${date}#${tick}`;
  const loading = doneKey !== key;
  useEffect(() => {
    if (!date) return;
    let live = true;
    api.get('/office/day', { params: { date } })
      .then(({ data }) => { if (live) { setDay(data); setError(null); } })
      .catch((e) => { if (live) { setDay(null); setError(errorText(e)); } })
      .finally(() => { if (live) setDoneKey(`${date}#${tick}`); });
    return () => { live = false; };
  }, [date, tick]);
  useEffect(() => {
    if (!date || view !== 'week') return;
    let live = true;
    api.get('/office/week', { params: { date } })
      .then(({ data }) => { if (live) setWeek(data); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [date, tick, view]);
  useEffect(() => {
    if (!date || view !== 'pl') return;
    let live = true;
    api.get('/office/reports/pl', { params: { date } })
      .then(({ data }) => { if (live) setPl(data); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [date, tick, view]);
  useEffect(() => {
    if (!date || view !== 'bankrec') return;
    let live = true;
    api.get('/office/bankrec', { params: { date } })
      .then(({ data }) => { if (live) setBrec(data); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [date, tick, view]);
  useEffect(() => {
    if (!date || view !== 'tax') return;
    let live = true;
    api.get('/office/tax', { params: { date } })
      .then(({ data }) => { if (live) setTax(data); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [date, tick, view]);
  useEffect(() => {
    if (view !== 'receivables') return;
    let live = true;
    api.get('/office/receivables')
      .then(({ data }) => { if (live) setRecv(data); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [tick, view]);
  useEffect(() => {
    if (!date || view !== 'books') return;
    let live = true;
    api.get('/office/books', { params: { date } })
      .then(({ data }) => { if (live) setBooks(data); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [date, tick, view]);
  useEffect(() => {
    if (!date || view !== 'money') return;
    let live = true;
    api.get('/office/money', { params: { date } })
      .then(({ data }) => { if (live) setMoney(data); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [date, tick, view]);
  useEffect(() => {
    if (view !== 'deposits' && view !== 'card') return;
    let live = true;
    api.get(view === 'card' ? '/office/card' : '/office/deposits')
      .then(({ data }) => { if (live) { if (view === 'card') setCard(data); else setDep(data); } })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [tick, view]);

  const s = day?.summary;
  const cashSales = useMemo(() => (day ? day.shifts.reduce((a, sh) => a + sh.totals.cash, 0) : 0), [day]);

  if (denied) {
    return (
      <main className="mx-auto max-w-md p-6 text-center">
        <p className="text-lg font-bold">{denied === 'login' ? COPY.loginFirst : COPY.ownerOnly}</p>
        {denied === 'owner' && <p className="mt-1 text-sm text-neutral-600">{COPY.otherUser}</p>}
        <button type="button" onClick={() => { useAuthStore.getState().logout(); router.push('/auth/login?next=/office'); }}
          className="mt-4 h-11 rounded-lg bg-neutral-900 px-5 text-sm font-semibold text-white">{COPY.loginOwner}</button>
        <div><Link href="/dashboard" className="mt-4 inline-block underline">{COPY.backToPos}</Link></div>
      </main>
    );
  }
  if (!date || !today) return <main className="p-6 text-neutral-500">{COPY.loading}</main>;

  const dayBtn = (active: boolean) => `h-9 rounded-lg px-3 text-sm font-semibold ${active ? 'bg-[#27995f] text-white' : 'border border-neutral-200 bg-white hover:bg-neutral-50'}`;
  return (
    <div className="mx-auto flex max-w-7xl gap-5 p-3 pb-10 sm:px-6 sm:py-4">
      <aside className="hidden w-40 shrink-0 md:block">
        <h1 className="px-2 pb-3 text-2xl font-bold tracking-tight">{COPY.title}</h1>
        <nav className="space-y-0.5" aria-label={COPY.title}>
          {PAGES.map((pg) => (
            <button key={pg} type="button" aria-current={page === pg ? 'page' : undefined} onClick={() => openPage(pg)}
              className={`block w-full rounded-lg px-3 py-2 text-left text-sm font-semibold ${page === pg ? 'bg-neutral-900 text-white' : 'text-neutral-700 hover:bg-neutral-100'}`}>{COPY.pages[pg]}</button>
          ))}
        </nav>
        <Link href="/dashboard" className="mt-4 block rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm font-semibold">{COPY.pos}</Link>
      </aside>
    <main className="min-w-0 flex-1 space-y-3">
      <div className="flex gap-1 overflow-x-auto md:hidden" role="tablist">
        {PAGES.map((pg) => (
          <button key={pg} type="button" role="tab" aria-selected={page === pg} onClick={() => openPage(pg)}
            className={`shrink-0 whitespace-nowrap rounded-md px-2.5 py-1.5 text-sm font-semibold ${page === pg ? 'bg-neutral-900 text-white' : 'bg-white text-neutral-700'}`}>{COPY.pages[pg]}</button>
        ))}
      </div>
      <nav className="flex flex-wrap items-center gap-2" aria-label={COPY.pickDate}>
        <h2 className="mr-1 text-xl font-bold tracking-tight">{COPY.pages[page]}</h2>
        {subs.length > 1 && (
          <div className={`flex h-9 rounded-lg p-0.5 ${page === 'events' ? 'border-2 border-violet-300 bg-violet-100' : 'border border-neutral-200 bg-white'}`} role="tablist">
            {subs.map((sb) => (
              <button key={sb.id} type="button" role="tab" aria-selected={sb.active} onClick={sb.go}
                className={`whitespace-nowrap rounded-md px-3 text-sm font-semibold ${sb.active ? (page === 'events' ? 'bg-fuchsia-600 font-bold text-white' : 'bg-neutral-900 text-white') : page === 'events' ? 'font-bold text-violet-950 hover:bg-violet-200' : 'text-neutral-700'}`}>{COPY.subs[sb.id]}</button>
            ))}
          </div>
        )}
        {(view === 'day' || view === 'week' || view === 'money' || view === 'books' || view === 'pl' || view === 'tax' || view === 'bankrec') && (
          <>
        <button type="button" className={dayBtn(date === today)} onClick={() => setDate(today)}>{COPY.today}</button>
        {view === 'day' && <button type="button" className={dayBtn(date === shiftDate(today, -1))} onClick={() => setDate(shiftDate(today, -1))}>{COPY.yesterday}</button>}
        <div className="flex h-9 items-center rounded-lg border border-neutral-200 bg-white">
          <button type="button" aria-label={view === 'week' ? COPY.prevWeek : 'Previous'} className="flex size-9 items-center justify-center" onClick={() => setDate(step(-1))}><ChevronLeft className="size-5" /></button>
          <span className="min-w-24 text-center text-sm font-bold">{view === 'week' && week ? COPY.weekLabel(dayLabel(week.start), dayLabel(week.end)) : bookMonth ? monthLabel(date) : dayLabel(date)}</span>
          <button type="button" aria-label={view === 'week' ? COPY.nextWeek : 'Next'} className="flex size-9 items-center justify-center disabled:opacity-30" disabled={view === 'week' ? (week ? week.end >= today : true) : bookMonth ? date.slice(0, 7) >= today.slice(0, 7) : date >= today} onClick={() => setDate(step(1))}><ChevronRight className="size-5" /></button>
        </div>
        <label className="flex h-9 items-center gap-2 rounded-lg border border-neutral-200 bg-white px-2 text-sm">
          <CalendarDays className="size-5" aria-hidden />
          <input type="date" aria-label={COPY.pickDate} value={date} max={today} onChange={(e) => e.target.value && setDate(e.target.value)} className="bg-transparent text-sm" />
        </label>
          </>
        )}
        <button type="button" aria-label={COPY.refresh} onClick={() => setTick((n) => n + 1)} className="ml-auto flex size-9 items-center justify-center rounded-lg border border-neutral-200 bg-white">
          <RefreshCw className={`size-5 ${loading ? 'animate-spin' : ''}`} />
        </button>
        <Link href="/dashboard" className="flex h-9 items-center rounded-lg border border-neutral-200 bg-white px-3 text-sm font-semibold md:hidden">{COPY.pos}</Link>
      </nav>

      {error && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{error}</p>}
      {view === 'day' && !day && !error && <p className="text-neutral-500">{COPY.loading}</p>}

      {view === 'deposits' && dep && <DepositsView page={dep} onPage={setDep} />}
      {view === 'card' && card && <CardView page={card} onPage={setCard} />}
      {view === 'money' && money && <MoneyView page={money} date={date} onPage={setMoney} />}
      {view === 'bank' && <BankCheck />}
      {view === 'sales' && today && <SalesReportView today={today} />}
      {view === 'partners' && <PartnersView />}
      {view === 'access' && <StaffAccessView />}
      {view === 'signins' && <SignInsView />}
      {view === 'messages' && <StaffMessagesView />}
      {(view === 'acts' || view === 'events' || view === 'posters' || view === 'posts') && <ActsView view={view === 'events' ? 'acts' : view} />}
      {view === 'pay' && <div className="max-w-2xl"><TalentPay /></div>}
      {view === 'talent' && <EventsView view="talent" />}
      {view === 'promos' && <PromotionsView />}
      {view === 'shifts' && <ShiftProfitView />}
      {view === 'help' && <HelpUsageView />}
      {view === 'pl' && (pl && pl.from.slice(0, 7) === date.slice(0, 7) ? <PlView data={pl} /> : <p className="text-neutral-500">{COPY.pl.loading}</p>)}
      {view === 'receivables' && recv && <ReceivablesView data={recv} />}
      {view === 'phones' && <PhonesView />}
      {view === 'accounts' && <AccountsView />}
      {view === 'computers' && <><ComputersView /><RegisterComputers /></>}
      {view === 'cashiers' && <CashiersView />}
      {view === 'bankrec' && (brec && brec.from.slice(0, 7) === date.slice(0, 7) ? <BankRecView data={brec} onChanged={() => setTick((n) => n + 1)} /> : <p className="text-neutral-500">{COPY.pl.loading}</p>)}
      {view === 'tax' && (tax && tax.from.slice(0, 7) === date.slice(0, 7) ? <TaxView data={tax} /> : <p className="text-neutral-500">{COPY.pl.loading}</p>)}
      {view === 'books' && books && <BooksView page={books} date={date} period={booksPeriod} onPage={setBooks} />}

      {view === 'week' && week && <WeekTable week={week} onPick={(d) => { setDate(d); setView('day'); }} />}

      {view === 'day' && day && s && (() => {
        const { lines, people } = linesOf(day);
        const shown = onlyProblems ? lines.filter(isProblem) : lines;
        return (
          <>
            {(() => {
              const m = s.money;
              const signed = (n: number) => (Math.abs(n) < 0.005 ? usd(0) : n > 0 ? `+${usd(n)}` : `−${usd(-n)}`);
              const near = (n: number) => Math.abs(n) < 0.5;
              const cashLine = m.cashNotCounted > 0 ? { t: COPY.drawerNotCounted, c: 'text-neutral-600' }
                : near(m.cashUsd) ? { t: COPY.drawerBalanced, c: 'text-emerald-700' }
                : m.cashUsd > 0 ? { t: COPY.drawerOver(usd(m.cashUsd)), c: 'text-amber-700' } : { t: COPY.drawerShort(usd(-m.cashUsd)), c: 'text-red-700' };
              const qrLine = m.qrNotUploaded > 0 ? { t: COPY.bankNotUploaded, c: 'text-neutral-600' }
                : near(m.qrUsd) ? { t: COPY.bankMatches, c: 'text-emerald-700' }
                : m.qrUsd > 0 ? { t: COPY.bankOver(usd(m.qrUsd)), c: 'text-amber-700' } : { t: COPY.bankShort(usd(-m.qrUsd)), c: 'text-red-700' };
              const shiftRows = day.shifts.filter((sh) => sh.sessionId !== null).map((sh) => {
                const d = sh.cash.differenceUsd;
                const drawer = sh.cash.status === 'open' || sh.cash.status === 'not_counted' || d === null
                  ? { t: sh.cash.status === 'open' ? COPY.shiftOpen : COPY.drawerNotCounted, c: 'text-neutral-600' }
                  : Math.abs(d) < 0.5 ? { t: COPY.drawerOk, c: 'text-emerald-700' }
                  : d > 0 ? { t: COPY.drawerOverShort(usd(d)), c: 'text-amber-700' } : { t: COPY.drawerShortShort(usd(-d)), c: 'text-red-700' };
                const dep = sh.banked?.bank === 'before' ? { t: COPY.beforeOffice, c: 'text-neutral-600', ok: true }
                  : sh.banked ? { t: COPY.deposited, c: 'text-emerald-700', ok: true }
                  : { t: COPY.inSafe, c: 'text-neutral-600', ok: false };
                return { key: sh.key, label: sh.part === 'night' ? COPY.nightShift : COPY.dayShift, who: sh.cashier, cash: sh.totals.cash, drawer, dep };
              });
              const cardLine = m.cardWaiting > 0 ? { t: COPY.cardWaitingPayout, c: 'text-neutral-600' } : { t: COPY.cardPaidOut, c: 'text-emerald-700' };
              const tone = m.state === 'balanced' ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : m.state === 'short' ? 'border-red-200 bg-red-50 text-red-800' : 'border-amber-200 bg-amber-50 text-amber-900';
              return (
                <>
                  <section className="grid grid-cols-2 gap-2 sm:grid-cols-[1fr_1.6fr_1fr_1fr]">
                    <div className="rounded-xl border-2 border-neutral-300 bg-white px-3 py-2">
                      <p className="text-xs font-semibold text-neutral-600">{COPY.totalSales}</p>
                      <p className="text-2xl font-black tabular-nums">{usd(m.salesUsd)}</p>
                      <p className="text-xs font-semibold text-neutral-600">{COPY.tickets(s.tickets.all)}</p>
                    </div>
                    <div className="rounded-xl border border-violet-200 bg-violet-50/50 px-3 py-2">
                      <p className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-semibold text-neutral-600">{COPY.cash}</span>
                        <span className="text-lg font-bold tabular-nums">{usd(cashSales)}</span>
                      </p>
                      {shiftRows.length === 0 && <p className={`text-xs font-semibold ${cashLine.c}`}>{cashLine.t}</p>}
                      <ul className="mt-0.5 space-y-0.5">
                        {shiftRows.map((r) => (
                          <li key={r.key} className="flex flex-wrap items-center gap-x-1.5 text-xs" title={r.who}>
                            <span className="w-9 font-semibold text-neutral-600">{r.label}</span>
                            <span className="font-semibold tabular-nums">{usd(r.cash)}</span>
                            <span className={`font-semibold ${r.drawer.c}`}>{r.drawer.t}</span>
                            <span className={`ml-auto inline-flex items-center gap-0.5 font-semibold ${r.dep.c}`}>
                              {r.dep.ok ? <CheckCircle2 className="size-3.5" aria-hidden /> : <Lock className="size-3.5" aria-hidden />}{r.dep.t}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                    {[
                      { label: COPY.card, value: usd(s.card.total), line: cardLine, cls: 'border-blue-200 bg-blue-50/50' },
                      { label: COPY.qr, value: usd(s.qr.total), line: qrLine, cls: 'border-emerald-200 bg-emerald-50/50' },
                    ].map((b) => (
                      <div key={b.label} className={`rounded-xl border px-3 py-2 ${b.cls}`}>
                        <p className="text-xs font-semibold text-neutral-600">{b.label}</p>
                        <p className="text-lg font-bold tabular-nums">{b.value}</p>
                        <p className={`text-xs font-semibold ${b.line.c}`}>{b.line.t}</p>
                      </div>
                    ))}
                  </section>
                  <section className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className={`rounded-xl border px-3 py-2 ${tone}`}>
                      <p className="text-xs font-semibold opacity-80">{COPY.dayState[m.state]}</p>
                      <p className="text-lg font-bold tabular-nums">{m.state === 'balanced' || m.state === 'mixup' ? usd(0) : signed(m.shortUsd)}</p>
                      <p className="text-xs font-semibold opacity-80">
                        {m.cashNotCounted > 0 || m.qrNotUploaded > 0 ? COPY.dayNotFinal : COPY.dayParts(signed(m.cashUsd + m.rungAsCashUsd), signed(m.qrUsd))}
                      </p>
                    </div>
                    <button type="button" onClick={() => setOnlyProblems((v) => !v)}
                      className={`rounded-xl border px-3 py-2 text-left ${s.problems ? (onlyProblems ? 'border-red-600 bg-red-600 text-white' : 'border-red-200 bg-red-50 text-red-800') : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
                      <p className="text-xs font-semibold opacity-80">{onlyProblems ? COPY.showWholeDay : s.problems ? COPY.needsReview : COPY.checkedLabel}</p>
                      <p className="text-lg font-bold">{COPY.problems(s.problems)}</p>
                      <p className="text-xs font-semibold opacity-80">
                        {[m.cardWaiting > 0 ? COPY.cardsWaiting(m.cardWaiting) : null, s.explained > 0 ? COPY.explainedCount(s.explained) : null].filter(Boolean).join(' · ')}
                      </p>
                    </button>
                  </section>
                </>
              );
            })()}

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-sm text-neutral-700">
              {people.map((p) => <Name key={p.who} who={p.who} color={p.color} />)}
              <span className="ml-auto">{day.bankCoverage.first && day.bankCoverage.last ? COPY.coverage(day.bankCoverage.first, day.bankCoverage.last) : COPY.noCoverage}</span>
            </div>

            {lines.length === 0
              ? <p className="text-neutral-600">{COPY.noShifts}</p>
              : (
                <ol className="divide-y divide-neutral-100 overflow-hidden rounded-2xl border border-neutral-200 bg-white">
                  <li className="hidden grid-cols-[3rem_5.5rem_1fr_8.5rem_5rem_9.5rem_13rem] gap-x-3 bg-neutral-50 px-3 py-1.5 text-xs font-semibold text-neutral-600 sm:grid">
                    <span>{COPY.cols.time}</span><span>{COPY.cols.by}</span><span>{COPY.cols.table}</span><span>{COPY.cols.paid}</span>
                    <span className="text-right">{COPY.colSale}</span><span className="text-right">{COPY.colBank}</span><span>{COPY.cols.proof}</span>
                  </li>
                  {shown.map((l, i) => {
                    const it = itemOf(l);
                    return (
                      <Fragment key={it?.key ?? `l${i}`}>
                        <DayLine l={l} />
                        {it && (it.problem || it.explanation) && <ExplainRow item={it} day={day} onDay={setDay} />}
                      </Fragment>
                    );
                  })}
                </ol>
              )}
          </>
        );
      })()}
    </main>
    </div>
  );
}
