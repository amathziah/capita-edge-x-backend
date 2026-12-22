"""
Build the demo-organization seed: one connected, recent business year.

  UCI Online Retail II (CC BY 4.0)   -> customers, invoices, line items, products (real rows)
  IBM Accounts Receivable sample     -> how long each customer takes to pay (real timing)
  Derived from the above             -> expenses, GST/TDS liabilities, compliance calendar

The company: an Indian giftware wholesaler, GST-registered in Karnataka,
selling the UCI catalogue to B2B buyers. Everything downstream of sales is
computed from the sales, so the books reconcile:

  * Sales (real): UCI invoices, line items, quantities, unit prices, stock codes
    and customer IDs from the dataset's last 12 months. Cleaning drops
    cancellations, returns, zero prices, rows without a customer, non-product
    codes and invoices over GBP 20,000. 45 customers with >= 3 invoices are drawn
    with a fixed seed, stratified by recency (20 active / 12 slowing / 13 lapsed).
  * Recent: dates shift forward by a whole number of weeks (weekday and
    seasonality kept: the real pre-Christmas peak lands in Sep-Nov) so the last
    invoice falls two days before the build date.
  * Rupees + GST: unit prices x GBP_TO_INR become the taxable value; 18% GST is
    added (CGST+SGST 9%+9% for Karnataka buyers, IGST 18% for other states).
    UCI countries map to Indian states (the UK majority = local Karnataka buyers);
    each customer's notes keep the original country.
  * Payments (real timing): each customer follows one IBM AR customer's
    DaysToSettle sequence on net-30 terms. A payment that would land after the
    build date has not happened, so that invoice is open / overdue.
  * Expenses (derived, monthly, from that month's real sales):
      stock purchases  58% of next month's taxable sales (bought a month ahead)
      freight          2.4% of the month's sales      packaging  1.1%
      marketing        1.8% of next month's sales (pre-season spend)
      rent 65,000 (TDS 194-I 10%), salaries 1,05,000 + 30,000 seasonal staff
      Oct-Dec (TDS 192), utilities, software, CA retainer quarterly (TDS 194J),
      bank charges. Purchases carry 18% GST, claimed as input tax credit (ITC).
  * Compliance (derived from the books, Indian rules):
      GSTR-1 (11th) and GSTR-3B (20th) monthly with output GST, ITC, net payable;
      TDS deposit (7th; March -> 30 April); quarterly TDS returns (24Q/26Q);
      advance tax (15 Jun / Sep / Dec / Mar on estimated profit); ITR (31 Jul).
      Past deadlines are filed (one GSTR-3B filed late, with the late fee); the
      November GSTR-3B is still open, so it shows as overdue.
  * Customer names do not exist in UCI: customers are named by their real ID;
    emails use the reserved example.com domain (never deliverable).

Usage:
  python -I research/datasets/build_demo_seed.py [--today YYYY-MM-DD] [--out PATH]
Requires pandas and openpyxl. Reads research/datasets/raw/ (git-ignored).
"""
import argparse
import calendar
import json
import random
import zipfile
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent
RAW = ROOT / "raw"
SEED = 20261223
CURRENCY = "INR"
GBP_TO_INR = 105.0
GST_RATE = 18.0
HOME_STATE = "Karnataka"
HOME_CITY = "Bengaluru"
MAX_INVOICE_GBP = 20_000
STRATA = {"active": (0, 30, 20), "slowing": (30, 90, 12), "lapsed": (90, 366, 13)}  # recency days lo, hi, count
NON_PRODUCT = r"^(POST|DOT|M|D|C2|CRUK|BANK CHARGES|AMAZONFEE|ADJUST.*|S|B|PADS|TEST.*|GIFT.*)$"
NET_TERMS_DAYS = 30
PRODUCT_LIMIT = 300

# UCI country -> Indian state of the buyer (UK, the home market, = local Karnataka buyers).
STATE_FOR_COUNTRY = {
    "United Kingdom": ("Karnataka", "Bengaluru"), "Germany": ("Maharashtra", "Mumbai"), "France": ("Tamil Nadu", "Chennai"),
    "EIRE": ("Kerala", "Kochi"), "Spain": ("Telangana", "Hyderabad"), "Netherlands": ("Gujarat", "Ahmedabad"),
    "Belgium": ("Delhi", "New Delhi"), "Switzerland": ("Haryana", "Gurugram"), "Portugal": ("Goa", "Panaji"),
    "Australia": ("West Bengal", "Kolkata"), "Norway": ("Punjab", "Ludhiana"), "Italy": ("Rajasthan", "Jaipur"),
}
DEFAULT_STATE = ("Uttar Pradesh", "Lucknow")

# Expense model (shares of taxable sales, or fixed monthly rupees).
STOCK_SHARE, FREIGHT_SHARE, PACKAGING_SHARE, MARKETING_SHARE = 0.58, 0.024, 0.011, 0.018
RENT, SALARY, SEASONAL_SALARY = 65_000, 105_000, 30_000
SALARY_TDS_SHARE = 0.06
CA_RETAINER = 18_000
TAX_RATE_ON_PROFIT = 0.312  # 30% + 4% cess (partnership firm)
SUPPLIERS = ["Moradabad metalware supplier", "Jaipur textile supplier", "Khurja ceramics supplier", "Saharanpur woodcraft supplier", "Firozabad glassware supplier"]


def load_uci() -> pd.DataFrame:
    with zipfile.ZipFile(RAW / "uci_online_retail_ii" / "online_retail_ii.zip") as z:
        with z.open("online_retail_II.xlsx") as f:
            sheets = pd.read_excel(f, sheet_name=None, dtype={"Invoice": str, "StockCode": str})
    df = pd.concat(sheets.values(), ignore_index=True)
    df["InvoiceDate"] = pd.to_datetime(df["InvoiceDate"])
    return df


def clean_window(df: pd.DataFrame) -> pd.DataFrame:
    end = df["InvoiceDate"].max()
    w = df[df["InvoiceDate"] > end - pd.Timedelta(days=365)].copy()
    code = w["StockCode"].astype(str).str.upper()
    w = w[
        ~w["Invoice"].astype(str).str.startswith("C")
        & (w["Quantity"] > 0)
        & (w["Price"] > 0)
        & w["Customer ID"].notna()
        & ~code.str.match(NON_PRODUCT)
    ].copy()
    w["Customer ID"] = w["Customer ID"].astype(int)
    w["line"] = w["Quantity"] * w["Price"]
    totals = w.groupby("Invoice")["line"].sum()
    w = w[w["Invoice"].isin(totals[totals <= MAX_INVOICE_GBP].index)]
    return w


def sample_customers(w: pd.DataFrame, rng: random.Random):
    end = w["InvoiceDate"].max()
    per = w.groupby("Customer ID").agg(invoices=("Invoice", "nunique"), last=("InvoiceDate", "max")).reset_index()
    per = per[per["invoices"] >= 3]
    per["recency"] = (end - per["last"]).dt.days
    chosen = {}
    for stratum, (lo, hi, n) in STRATA.items():
        pool = sorted(per[(per["recency"] >= lo) & (per["recency"] < hi)]["Customer ID"].tolist())
        for cid in rng.sample(pool, min(n, len(pool))):
            chosen[cid] = stratum
    return chosen


def ibm_profiles(rng: random.Random):
    ar = pd.read_csv(RAW / "ibm_accounts_receivable" / "accts_recv_ibm.csv")
    ar["InvoiceDate"] = pd.to_datetime(ar["InvoiceDate"], format="%m/%d/%Y")
    profiles = []
    for cid, g in ar.sort_values("InvoiceDate").groupby("customerID"):
        profiles.append({
            "ibmCustomerId": cid,
            "daysToSettle": g["DaysToSettle"].astype(int).tolist(),
            "disputed": (g["Disputed"] == "Yes").tolist(),
        })
    rng.shuffle(profiles)
    return profiles


def title(desc) -> str:
    s = str(desc or "").strip()
    return " ".join(w.capitalize() if not any(ch.isdigit() for ch in w) else w for w in s.split()) or "Item"


r2 = lambda x: round(float(x) + 1e-9, 2)


def inr(x) -> str:
    """Indian grouping, whole rupees: 1049780 -> 10,49,780."""
    n = int(round(float(x)))
    sign, n = ("-" if n < 0 else ""), abs(n)
    s = str(n)
    if len(s) <= 3:
        return sign + s
    head, tail = s[:-3], s[-3:]
    parts = []
    while len(head) > 2:
        parts.insert(0, head[-2:])
        head = head[:-2]
    if head:
        parts.insert(0, head)
    return sign + ",".join(parts) + "," + tail
month_key = lambda d: (d.year, d.month)
month_name = lambda ym: f"{calendar.month_abbr[ym[1]]} {ym[0]}"


def add_months(ym, k):
    y, m = ym
    m += k
    return (y + (m - 1) // 12, (m - 1) % 12 + 1)


def day_in(ym, day):
    return date(ym[0], ym[1], min(day, calendar.monthrange(*ym)[1]))


def fy_of(d: date) -> int:
    """Indian financial year label by its starting year (Apr 2026 - Mar 2027 -> 2026)."""
    return d.year if d.month >= 4 else d.year - 1


def build_sales(today: date, rng: random.Random):
    w = clean_window(load_uci())
    chosen = sample_customers(w, rng)
    w = w[w["Customer ID"].isin(chosen)].copy()

    dataset_end = w["InvoiceDate"].max().normalize()
    shift_days = ((pd.Timestamp(today) - pd.Timedelta(days=2) - dataset_end).days // 7) * 7
    w["at"] = w["InvoiceDate"] + pd.Timedelta(days=shift_days)

    profiles = ibm_profiles(rng)
    cust_ids = sorted(chosen)
    profile_for = {cid: profiles[i % len(profiles)] for i, cid in enumerate(cust_ids)}
    country_for = w.groupby("Customer ID")["Country"].first().to_dict()

    freq = w.groupby("StockCode").agg(n=("Invoice", "nunique"), price=("Price", "median"), desc=("Description", "first"))
    products = [
        {"sku": str(code), "name": title(row["desc"]), "price": r2(float(row["price"]) * GBP_TO_INR)}
        for code, row in freq.sort_values("n", ascending=False).head(PRODUCT_LIMIT).iterrows()
    ]
    product_skus = {p["sku"] for p in products}

    customers = []
    for cid in cust_ids:
        country = str(country_for[cid])
        state, city = STATE_FOR_COUNTRY.get(country, DEFAULT_STATE)
        customers.append({
            "key": str(cid), "name": f"Customer {cid} · {city}", "email": f"accounts.{cid}@example.com",
            "state": state, "city": city, "sourceCountry": country, "stratum": chosen[cid],
            "ibmProfile": profile_for[cid]["ibmCustomerId"],
        })
    cust_by_key = {c["key"]: c for c in customers}

    invoices, items, payments = [], [], []
    for cid in cust_ids:
        prof = profile_for[cid]
        cust = cust_by_key[str(cid)]
        intra = cust["state"] == HOME_STATE
        for k, (inv_no, g) in enumerate(sorted(w[w["Customer ID"] == cid].groupby("Invoice"), key=lambda t: t[1]["at"].min())):
            at = g["at"].min()
            inv_date = at.date()
            due = inv_date + timedelta(days=NET_TERMS_DAYS)
            lines = []
            for i, r in enumerate(g.itertuples(index=False)):
                price = r2(float(r.Price) * GBP_TO_INR)
                qty = int(r.Quantity)
                taxable = r2(price * qty)
                gst = r2(taxable * GST_RATE / 100)
                lines.append({
                    "description": title(r.Description), "sku": str(r.StockCode) if str(r.StockCode) in product_skus else None,
                    "quantity": qty, "price": price, "taxableValue": taxable, "gstAmount": gst,
                    "cgst": r2(gst / 2) if intra else 0, "sgst": r2(gst - r2(gst / 2)) if intra else 0, "igst": 0 if intra else gst,
                    "sortOrder": i,
                })
            taxable = r2(sum(l["taxableValue"] for l in lines))
            gst = r2(sum(l["gstAmount"] for l in lines))
            total = r2(taxable + gst)
            settle = prof["daysToSettle"][k % len(prof["daysToSettle"])]
            paid_on = inv_date + timedelta(days=settle)
            is_paid = paid_on <= today
            invoices.append({
                "key": str(inv_no), "customerKey": str(cid), "invoiceNumber": f"INV-{inv_no}",
                "date": inv_date.isoformat(), "createdAt": at.strftime("%Y-%m-%dT%H:%M:%S+05:30"), "dueDate": due.isoformat(),
                "taxable": taxable, "gst": gst, "cgst": r2(sum(l["cgst"] for l in lines)), "sgst": r2(sum(l["sgst"] for l in lines)),
                "igst": r2(sum(l["igst"] for l in lines)), "gstType": "cgst_sgst" if intra else "igst",
                "placeOfSupply": cust["state"], "total": total, "paid": is_paid,
                "disputed": bool(prof["disputed"][k % len(prof["disputed"])]),
                "source": {"uciInvoice": str(inv_no), "uciDate": g["InvoiceDate"].min().strftime("%Y-%m-%d"), "ibmCustomer": prof["ibmCustomerId"], "daysToSettle": settle},
            })
            items.extend({**l, "invoiceKey": str(inv_no)} for l in lines)
            if is_paid:
                payments.append({
                    "invoiceKey": str(inv_no), "customerKey": str(cid), "amount": total, "date": paid_on.isoformat(),
                    "daysLate": max(0, (paid_on - due).days),
                })
    window = [str(w["at"].min().date()), str(w["at"].max().date())]
    source_window = [str(w["InvoiceDate"].min().date()), str(w["InvoiceDate"].max().date())]
    return customers, products, invoices, items, payments, shift_days, window, source_window


def build_expenses(invoices, today: date, rng: random.Random):
    """Monthly operating costs driven by the real sales. Amount = bill incl. GST."""
    sales = defaultdict(float)
    for inv in invoices:
        sales[month_key(date.fromisoformat(inv["date"]))] += inv["taxable"]
    months = sorted(sales)
    first, last = months[0], month_key(today)
    ym, all_months = first, []
    while ym <= last:
        all_months.append(ym)
        ym = add_months(ym, 1)

    def sales_of(ym):
        if ym in sales and ym != month_key(today) and ym != first:
            return sales[ym]
        # Partial or future month: same month the other year, else what we have.
        for other in (add_months(ym, -12), add_months(ym, 12)):
            if other in sales and other != month_key(today) and other != first:
                return sales[other]
        return sales.get(ym, 0.0)

    expenses, tds = [], defaultdict(lambda: defaultdict(float))  # tds[month][section]

    def add(d, category, vendor, desc, net, gst_rate=GST_RATE, mode="bank_transfer", tds_section=None, tds_rate=0.0):
        if d > today or d < start or net <= 0:
            return
        net = r2(net)
        gst = r2(net * gst_rate / 100)
        tds_amt = r2(net * tds_rate) if tds_section else 0.0
        if tds_section:
            tds[month_key(d)][tds_section] += tds_amt
            desc = f"{desc} (TDS {int(tds_rate * 100)}% u/s {tds_section} deducted: ₹{inr(tds_amt)})"
        expenses.append({
            "date": d.isoformat(), "category": category, "vendor": vendor, "description": desc,
            "net": net, "gst": gst, "amount": r2(net + gst), "itc": gst > 0, "paymentMode": mode,
            "tdsSection": tds_section, "tds": tds_amt,
        })

    start = date.fromisoformat(min(i["date"] for i in invoices))
    for ym in all_months:
        nxt = sales_of(add_months(ym, 1))
        cur = sales.get(ym, 0.0)
        # Buying follows a smoothed forecast (last, this and next month), not perfect foresight.
        forecast = 0.25 * sales_of(add_months(ym, -1)) + 0.35 * sales_of(ym) + 0.40 * nxt
        label = month_name(ym)
        # Stock bought a month ahead, split across 2-3 supplier bills.
        stock = STOCK_SHARE * forecast
        n = 3 if stock > 400_000 else 2
        cuts = sorted(rng.uniform(0.25, 0.75) for _ in range(n - 1))
        shares = [b - a for a, b in zip([0] + cuts, cuts + [1])]
        for i, s in enumerate(shares):
            supplier = SUPPLIERS[(ym[1] + i) % len(SUPPLIERS)]
            add(day_in(ym, 4 + i * 9 + rng.randint(0, 3)), "Inventory", supplier, f"Stock purchase for {month_name(add_months(ym, 1))} sales", stock * s)
        # Freight weekly, packaging twice, marketing once.
        for wk in range(4):
            add(day_in(ym, 6 + wk * 7), "Shipping", "Courier partner", f"Outbound freight · {label} week {wk + 1}", FREIGHT_SHARE * cur / 4, mode="upi")
        add(day_in(ym, 3), "Supplies", "Packaging supplier", f"Cartons, tape and fillers · {label}", PACKAGING_SHARE * cur * 0.6)
        add(day_in(ym, 17), "Supplies", "Packaging supplier", f"Gift wrap and labels · {label}", PACKAGING_SHARE * cur * 0.4)
        add(day_in(ym, 12), "Marketing", "Search and social ads", f"Ads for {month_name(add_months(ym, 1))} season", MARKETING_SHARE * forecast, mode="card")
        # Fixed costs.
        add(day_in(ym, 1), "Rent", "Warehouse landlord", f"Warehouse rent · {label}", RENT, tds_section="194-I", tds_rate=0.10)
        payroll = SALARY + (SEASONAL_SALARY if ym[1] in (10, 11, 12) else 0)
        add(day_in(ym, calendar.monthrange(*ym)[1]), "Salary", "Payroll", f"Salaries · {label}{' (incl. seasonal packers)' if payroll > SALARY else ''}",
            payroll, gst_rate=0, tds_section="192", tds_rate=SALARY_TDS_SHARE)
        power = 7_000 + (4_500 if ym[1] in (3, 4, 5) else 0) + (1_500 if ym[1] in (10, 11, 12) else 0)
        add(day_in(ym, 9), "Utilities", "Electricity board", f"Warehouse electricity · {label}", power, gst_rate=0)
        add(day_in(ym, 5), "Utilities", "Internet provider", f"Broadband and phones · {label}", 2_400, mode="card")
        add(day_in(ym, 2), "Software", "Accounting software", f"Accounting and inventory software · {label}", 3_500, mode="card")
        add(day_in(ym, 28), "Other", "Bank", f"Bank charges · {label}", 450 + 0.0004 * cur, gst_rate=GST_RATE)
        if ym[1] in (3, 6, 9, 12):
            add(day_in(ym, 15), "Professional fees", "Chartered accountant", f"Quarterly accounting and GST retainer · {label}",
                CA_RETAINER, tds_section="194J", tds_rate=0.10)
    expenses.sort(key=lambda e: e["date"])
    return expenses, tds


def build_compliance(invoices, expenses, tds, today: date, rng: random.Random):
    out_gst, out_n, out_taxable, itc = defaultdict(float), defaultdict(int), defaultdict(float), defaultdict(float)
    for inv in invoices:
        ym = month_key(date.fromisoformat(inv["date"]))
        out_gst[ym] += inv["gst"]
        out_taxable[ym] += inv["taxable"]
        out_n[ym] += 1
    for e in expenses:
        if e["itc"]:
            itc[month_key(date.fromisoformat(e["date"]))] += e["gst"]
    months = sorted(set(out_gst) | set(itc))
    tasks = []
    late_month = (today.year, 3) if (today.year, 3) in out_gst else None  # year-end rush: March return filed late
    open_month = add_months(month_key(today), -1)  # last month's GSTR-3B is still open

    def add(kind, desc, due: date, priority, period, amount=None, late_days=0, keep_open=False):
        task = {"type": kind, "description": desc, "dueDate": due.isoformat(), "priority": priority, "period": period}
        if amount is not None:
            task["amount"] = r2(amount)
        if due >= today:
            task.update(status="pending", notes="Upcoming.")
        elif keep_open:
            task.update(status="pending", notes=f"Not filed yet. Late fee ₹50/day and 18% a year interest on ₹{inr(amount)} from {(due + timedelta(days=1)).strftime('%d %b')}.")
        elif late_days:
            filed = due + timedelta(days=late_days)
            fee = 50 * late_days
            task.update(status="completed", notes=f"Filed {filed.strftime('%d %b %Y')}, {late_days} days late: late fee ₹{inr(fee)} and interest paid.")
        else:
            filed = due - timedelta(days=rng.randint(1, 6))
            verb = "Paid" if kind in ("TDS Payment", "Advance Tax") else "Filed"
            task.update(status="completed", notes=f"{verb} {filed.strftime('%d %b %Y')}.")
        tasks.append(task)

    carry = 0.0
    for ym in months:
        nxt = add_months(ym, 1)
        label = month_name(ym)
        add("GST Return", f"GSTR-1 for {label}: {out_n[ym]} invoices, taxable ₹{inr(out_taxable[ym])}, output GST ₹{inr(out_gst[ym])}",
            day_in(nxt, 11), "high", label)
        credit = itc[ym] + carry
        net = out_gst[ym] - credit
        carry = max(0.0, -net)
        payable = max(0.0, net)
        add("GST Return", f"GSTR-3B for {label}: output GST ₹{inr(out_gst[ym])} − ITC ₹{inr(credit)} = pay ₹{inr(payable)}"
            + (f" (₹{inr(carry)} credit carried forward)" if carry else ""),
            day_in(nxt, 20), "critical" if ym == open_month else "high", label, amount=payable,
            late_days=4 if ym == late_month else 0, keep_open=ym == open_month)
        deposit = sum(tds[ym].values())
        if deposit:
            due = date(ym[0], 4, 30) if ym[1] == 3 else day_in(nxt, 7)
            parts = ", ".join(f"{s} ₹{inr(v)}" for s, v in sorted(tds[ym].items()))
            add("TDS Payment", f"TDS deposit for {label}: ₹{inr(deposit)} ({parts})", due, "high", label, amount=deposit)

    # Quarterly TDS returns: 24Q (salary) and 26Q (rent, professional fees).
    quarter_due = {(1, 2, 3): (5, 31, 0), (4, 5, 6): (7, 31, 0), (7, 8, 9): (10, 31, 0), (10, 11, 12): (1, 31, 1)}
    quarters = sorted({(ym[0], next(q for q in quarter_due if ym[1] in q)) for ym in tds})
    for year, q in quarters:
        m, d, roll = quarter_due[q]
        due = date(year + roll, m, d)
        label = f"{calendar.month_abbr[q[0]]}–{calendar.month_abbr[q[-1]]} {year}"
        sal = sum(tds[(year, mm)].get("192", 0) for mm in q)
        oth = sum(v for mm in q for s, v in tds[(year, mm)].items() if s != "192")
        add("TDS Return", f"Form 24Q (salaries) for {label}: TDS ₹{inr(sal)}", due, "medium", label)
        add("TDS Return", f"Form 26Q (rent and professional fees) for {label}: TDS ₹{inr(oth)}", due, "medium", label)

    # Profit (ex-GST) by financial year, for advance tax and the return.
    profit = defaultdict(float)
    months_seen = defaultdict(set)
    for inv in invoices:
        d = date.fromisoformat(inv["date"])
        profit[fy_of(d)] += inv["taxable"]
        months_seen[fy_of(d)].add(month_key(d))
    for e in expenses:
        profit[fy_of(date.fromisoformat(e["date"]))] -= e["net"]
    for fy in sorted(profit):
        seen = max(1, len(months_seen[fy]))
        annual = profit[fy] * 12 / seen
        tax = max(0.0, annual * TAX_RATE_ON_PROFIT)
        paid = 0.0
        for (m, d, pct, roll) in [(6, 15, 0.15, 0), (9, 15, 0.45, 0), (12, 15, 0.75, 0), (3, 15, 1.0, 1)]:
            due = date(fy + roll, m, d)
            if due < date.fromisoformat(invoices[0]["date"]) - timedelta(days=31):
                continue
            instalment = tax * pct - paid
            paid = tax * pct
            add("Advance Tax", f"Advance tax FY {fy}-{str(fy + 1)[2:]} ({int(pct * 100)}% cumulative): ₹{inr(instalment)} on estimated profit ₹{inr(annual)}",
                due, "high", f"FY {fy}-{str(fy + 1)[2:]}", amount=instalment)
        itr_due = date(fy + 1, 7, 31)
        if itr_due < today + timedelta(days=200):
            add("Income Tax Return", f"ITR-5 (firm) for FY {fy}-{str(fy + 1)[2:]}: profit ₹{inr(profit[fy])} on the books", itr_due, "medium", f"FY {fy}-{str(fy + 1)[2:]}")
    tasks.sort(key=lambda t: t["dueDate"])
    return tasks


def build(today: date):
    rng = random.Random(SEED)
    customers, products, invoices, items, payments, shift_days, window, source_window = build_sales(today, rng)
    exp_rng = random.Random(SEED + 1)
    expenses, tds = build_expenses(invoices, today, exp_rng)
    compliance = build_compliance(invoices, expenses, tds, today, random.Random(SEED + 2))

    open_inv = [i for i in invoices if not i["paid"]]
    overdue = [i for i in open_inv if date.fromisoformat(i["dueDate"]) < today]
    sales_ex_gst = sum(i["taxable"] for i in invoices)
    cost_ex_gst = sum(e["net"] for e in expenses)
    return {
        "provenance": {
            "builtFor": today.isoformat(),
            "currency": CURRENCY,
            "seed": SEED,
            "sources": {
                "uci_online_retail_ii": "Chen, D. (2019). Online Retail II [Dataset]. UCI Machine Learning Repository. https://doi.org/10.24432/C5CG6D (CC BY 4.0)",
                "ibm_accounts_receivable": "IBM Watson Analytics sample: Accounts Receivable (accts_recv_ibm.csv)",
            },
            "window": window,
            "sourceWindow": source_window,
            "dateShiftDays": shift_days,
            "gbpToInr": GBP_TO_INR,
            "gstRatePct": GST_RATE,
            "homeState": HOME_STATE,
            "netTermsDays": NET_TERMS_DAYS,
            "expenseModel": {"stockShareOfNextMonthSales": STOCK_SHARE, "freightShare": FREIGHT_SHARE, "packagingShare": PACKAGING_SHARE,
                             "marketingShareOfNextMonthSales": MARKETING_SHARE, "rent": RENT, "salary": SALARY, "seasonalSalaryOctDec": SEASONAL_SALARY},
            "strata": {k: sum(1 for c in customers if c["stratum"] == k) for k in STRATA},
        },
        "stats": {
            "customers": len(customers), "products": len(products), "invoices": len(invoices), "items": len(items),
            "payments": len(payments), "openInvoices": len(open_inv), "overdueInvoices": len(overdue),
            "salesExGst": r2(sales_ex_gst), "billedInclGst": r2(sum(i["total"] for i in invoices)),
            "overdueAmount": r2(sum(i["total"] for i in overdue)),
            "expenses": len(expenses), "expensesExGst": r2(cost_ex_gst), "netMarginPct": round(100 * (sales_ex_gst - cost_ex_gst) / sales_ex_gst, 1),
            "complianceTasks": len(compliance),
            "complianceOpen": sum(1 for t in compliance if t["status"] == "pending"),
            "complianceOverdue": sum(1 for t in compliance if t["status"] == "pending" and t["dueDate"] < today.isoformat()),
        },
        "customers": customers, "products": products, "invoices": invoices, "items": items, "payments": payments,
        "expenses": expenses, "compliance": compliance,
    }


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--today", default=date.today().isoformat())
    ap.add_argument("--out", default=str(ROOT / "out" / "demo_seed.json"))
    a = ap.parse_args()
    seed = build(date.fromisoformat(a.today))
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(seed, ensure_ascii=False))
    print(json.dumps({"out": str(out), **seed["stats"], "window": seed["provenance"]["window"]}, indent=1, ensure_ascii=False))
