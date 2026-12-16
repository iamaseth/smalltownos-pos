# BackStreet help, batch 3: Office for the owner (topics 41–58)

Version 1, 14 Dec 2026. Written from the till's code as it is now (demo after #215). English only.
Office is owner-only (owner PIN), except where it says managers can see it.
**Take me there** = which page opens. **Bold** = the exact words on the screen. *[check on demo]* = still to see on the demo screen.

---

## Every morning

### 41. Sales check (yesterday in one look)
Who: owner · Take me there: Office → Sales check → Day
1. Open **Office** → **Sales check**. It opens on yesterday's business day (07:00 to 07:00).
2. Each ticket has a status:
   - **Proven** / **Proven + tip** / **Proven · paid together**: the money is confirmed.
   - **No money arrived**: rung as QR but the bank never got it. Ask the cashier.
   - **Rung as cash, paid by QR**: a mix-up; the money is there.
   - **Bank not uploaded**: add the ACLEDA messages first (topic 44).
   - **Shift was short** / **Shift was over**: the drawer didn't match.
3. Tap **Needs review · tap to show only these** to see just the tickets to check.
Tip: **Week** shows seven days side by side: sales, cash, card, QR and short/over.

### 42. Cashiers (each person's shifts)
Who: owner · Take me there: Office → Cashiers
1. Each cashier shows this month's shifts with flags: **Short**, **Over**, **Over 12 hours**, **QR missing**, **Shared drawer** (someone else paid out from it).
2. Tap a shift to open it: **Float at start**, **Should be in the drawer**, **Counted**, **Difference**, payments, and everything **Removed**, **Free**, **Discount**, **Refund** or **Payment changed** on that shift.
Tip: one person per drawer. A long shift where someone else paid out from the same drawer is hard to explain. Close the shift at each hand-over.

---

## Bank and money

### 43. Bank reconciliation (this month)
Who: owner · Take me there: Office → Bank reconciliation → This month
1. Shows what the till says came in (cash deposits, QR, card) against what the bank got, for the month.
2. Anything that doesn't match is listed with what to do: **Bank money with no ticket**, **Card payouts not confirmed yet**, **Card days not paid out yet**.
3. A bank line that isn't a sale (a partner's transfer, the card company, the landlord): tap **Explain** and say what it was.
*[check on demo]*

### 44. Add the ACLEDA bank messages (Bank check)
Who: owner, Bobo · Take me there: Office → Bank reconciliation → Add bank messages
1. In Telegram, export or copy the ACLEDA notifications for the days you want.
2. **1. Add the bank messages**: paste them, or upload the export → **Add messages**.
3. **2. Result** shows each payment: **Matched**, **Matched + tip**, **Paid together**, **Rung but no money**, **Bank only**, **Rung as other** (the bank got it but the ticket says cash, card or ABA).
Tip: **Large, no ticket** = money with no ticket: a tip, a part payment, or a sale not rung up. Pasting again is safe; the same message isn't counted twice.

### 45. Deposits (cash taken to the bank)
Who: owner · Take me there: Office → Bank reconciliation → Deposits
1. Each deposit from the Deposit app (topic 40) shows the envelopes, the receipt photo and the amounts.
2. Compare with the bank statement. **Matches the envelopes** = fine.
Tip: set up a phone for the Deposit app under **Deposit app** → **Add a phone**.

### 46. Card payouts
Who: owner · Take me there: Office → Bank reconciliation → Card payouts
1. Card sales on the till are listed by day. The card agent pays them later, minus their fee.
2. When the money arrives, confirm it here. **Card agent owes** = card sales not paid out yet.
Card report from the bank: still to collect (see "Things to ask and collect").

### 47. Payables (bills and who we pay)
Who: owner, managers with Payables · Take me there: Payables
1. **Who we pay** is in sections: **Staff**, **Talent and events** (one line per act, tap it for its nights), **Vendors**, **Bills and services** (EDC, water, internet, rent), **Owners and partners**. Tap a heading to open or close it; sections with something to pay open by themselves.
2. For each: **How we pay them** (QR picture, or their bank account), **Due day of the month**, and **Same amount every month** or **Changes every month**.
3. **Bills** shows **Still to pay**, **Late** and **Paid this month**.
4. **Import from a sheet**: choose the Who we pay sheet (Excel or CSV) or paste its rows. Suppliers become vendors, bills go to Who we pay, talent becomes acts in Events. Check the list, then press **Import**. Names already on the till are not changed.
Tip: regular costs (rent, internet) set as **Same amount every month** are the "fixed costs" in the shift report (topic 52).

### 48. Partners (loans and monthly payouts)
Who: owner · Take me there: Office → Partners
1. **Add partner money**: a partner put money in or paid a bill from their own pocket. It's always a loan, paid back from profit before the split, oldest first.
2. **Month by month**: each finished month shows **Profit**, **Loss covered**, **Loans back**, **Reserve** and **To split**.
3. **To split** is shared Thida 46 / Ashik 44 / Davidas 10. No profit = nobody is paid and nobody is owed.
4. **Ask partners for money**: when the bar needs cash, write how much and why.
Tip: Davidas's $16,300 for 10% is not a loan.

---

## Reports

### 49. Profit and loss
Who: owner · Take me there: Office → Reports → Profit and loss
Sales, cost of food and drinks, running costs and other income and costs, for the month.
*[check on demo]*

### 50. Promotions and free items
Who: owner · Take me there: Office → Reports → Promotions and free items
1. **Happy hour**: what the price given up was, sales during it, and anything rung **Outside the hours**.
2. **Free items** and **Discounts on bills**: **By reason**, **By person**, **Approved by**.
3. **Removed after ordering**: how soon after ordering, and by whom.
4. **Events**: Riverside acts from the Events calendar: sales while each act was on, **Talent fees** and the result, then **By act**.

### 51. Staff pay setup (salaries)
Who: owner · Take me there: Staff
1. **Staff** tab: type each person's monthly salary in **Salary / month**. Only you see and enter salaries; managers never see them.
2. **Pay** tab: pay day, phone, Telegram, payment QR and papers, and mark months already paid so they don't show as owed.
3. Switch on Payroll: staff for the people who pay wages (Staff access, topic 55), so they can pay from their phones.

### 52. By shift (is the morning overstaffed?)
Who: owner, managers with "reports.shift" · Take me there: Office → Reports → By shift (or the Shift report page)
1. Choose **Last 7 days**, **Last 30 days**, **This month** or **Last month**.
2. Each shift (**Morning**, **Evening**) shows **Sales**, **Food and drink**, **Labour**, **Events**, **Staff food**, **Fixed costs** and what's **Left**.
3. **Labour %** turns red when it's over the limit (33%).
4. **Sales by hour** shows quiet hours.
Set up once: **Who usually works which shift** (Morning, Evening, Both) and the shift times (**Morning from** 08:00, **Morning to** 17:00, **Close at**). Managers see the totals but not salaries.

---

## Buying

### 53. Market price sheets
Who: owner, manager · Take me there: Vendors → the vendor → Price sheet
1. Open the vendor → **Price sheet**. Choose their items, or **Whole categories (for a wet market that may sell anything)**.
2. **Make and print the sheet**. The vendor writes today's price in riel in the boxes.
3. Back at the bar: **Enter prices** → **Take or choose a photo of the filled sheet**. The till reads the numbers.
4. Check each row. Rows that changed a lot are marked to check. New items on the blank rows: choose which ingredient it is.
5. **Save**. Nothing is saved until you press Save.
Tip: the photo needs the Google AI key on Railway. Without it, type the numbers yourself.

---

## Events, staff and computers

### 54. Events calendar (Riverside and Bassac Lane)
Who: owner, event coordinator · Take me there: Office → Events → Calendar
1. Pick the place at the top: **Riverside** or **Bassac Lane**, and **Day**, **Week** or **Month**. The acts are the same for both places.
2. **+ New act** for a new band, DJ or class (yoga, tai chi…): the name and the usual price → **Add act**.
3. **Week** or **Day**: drag the act onto a time. It starts there, 1 hour long. Drag its bottom edge to make it longer or shorter, 30 minutes at a time. Drag the act to move it. On an iPad: tap the act, then tap the time.
4. **Month**: drag the act onto a day, then add the time in **Day** or **Week**.
5. Tap the act: **Price $** for that night, **Upload poster**, the invoice (**Take photo or upload**) and posts.
6. Yellow notes are only a warning: the act is booked twice that night, the times overlap, or there are less than 40 minutes between the two places.
Tip: a set after midnight (01:00 on Saturday) belongs to Saturday night. **Show 10:00 – 17:00** opens the middle of the day. Bassac Lane is only kept here: it is not in Riverside's money or reports.

### 87. Event posters and posts
Who: owner, event coordinator · Take me there: Office → Events → Posters
1. **Posters** shows every poster of the month. Tap one to see it full size → **Looks right** or **Change photo**.
2. Inside an act: **When** (for example 3 days before) and **At** (the time), tick **All** or each place to post → **+ Add post**. One post for each time.
3. **Posts to make**: until Postiz is connected, **Copy text**, post it with the poster, then **Posted**.
Tip: change the act's time and its posts move with it.

### 55. Staff access (phones and apps)
Who: owner · Take me there: Office → Staff access
1. Choose the person and switch on their apps (Payroll, Purchasing…).
2. **Make setup code** → **Print codes** or **Copy link for Telegram**. They scan the QR with their phone camera.
3. **Remove phone** if a phone is lost or the person leaves.
Tip: the person needs a till PIN first (Staff page). A setup code is private: never post it in a group.

### 56. Computers (who can use the owner login)
Who: owner · Take me there: Office → Computers
1. With **Approval is on**, a new computer waits until you tap **Approve**.
2. Remove a computer you don't use any more.

### 58. Office says "no access"
Who: everyone
- Office is for the owner only (owner PIN). Managers see only the pages they're allowed (Payables, By shift).
- Just after a release the server restarts. Wait one minute and tap **Try again**.
- Still no access? Log out and log in again with the owner login.
