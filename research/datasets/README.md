# Research datasets

Public datasets used to make the Capita demo and evals realistic. Raw files live in `raw/` (git-ignored: re-download with the commands below). Downloaded 2026-12-22.

The agent never sees these files directly. They are converted into a **demo organisation** (and eval fixtures) with a known answer key, so every metric can be checked.

## Summary

| Folder | Source | Real or synthetic | Licence | Use in Capita |
|---|---|---|---|---|
| `ibm_accounts_receivable/` | IBM Watson Analytics sample, via R package bcBusinessStats/data1135 | Simulated by IBM | **Not stated.** Use locally for research only; do not redistribute | Payment timing: who pays late, how late, disputes |
| `uci_online_retail_ii/` | UCI ML Repository #502 (Chen, 2012) | **Real** (UK online retailer, 2009–2011) | CC BY 4.0 | Products, invoice line items, customer order frequency, cancellations |
| `berka_czech_bank/` | PKDD'99 Financial dataset (Berka), via GitHub mirror ldaniel/R_Bank_Berka | **Real**, anonymised (Czech bank, 1993–1998) | Released for the PKDD'99 challenge; the mirror is Apache-2.0 (code). Research use | Realistic bank-statement noise for the reconciliation agent |
| `agentdojo_banking/` | AgentDojo v1 banking suite (ETH Zurich, NeurIPS 2024) | Benchmark | MIT (`LICENSE` included) | Prompt-injection attack patterns adapted to Capita's tools |
| `tatqa/` | TAT-QA (NExT++, ACL 2021) | **Real** financial reports | CC BY 4.0 | External numeric-grounding benchmark (table + text) |

## What the data says (profiled 2026-12-22)

**IBM accounts receivable:** 2,466 invoices, 100 customers, 2012-01 to 2013-12, all net-30.
- 35.6% of invoices are paid late; days late p50 0, p75 5, p90 13, p99 26.
- Disputed invoices are late 68.3% of the time vs 25.9% undisputed.
- Paper invoices are late 43.2% vs 27.5% for electronic.
- 34 of 100 customers are late on more than half their invoices; median 24 invoices per customer.
- Has real labels (`DaysLate`, `DaysToSettle`), so late-payment prediction can be trained and measured.

**UCI Online Retail II:** 1,067,371 lines, 44,876 invoices (7,901 cancellations), 5,942 customers, 4,646 products, amounts in GBP.
- Invoice total p50 £305, p90 £852, p99 £3,697; median 15 lines per invoice.
- Invoices per customer: median 3, p90 13. 90.7% UK customers.
- No payment data, so payment timing comes from the IBM sample.

**Berka:** 1,056,320 transactions over 4,500 accounts, 1993–1998, plus loans, orders, cards and districts.
- Transaction types: credit (PRIJEM), debit (VYDAJ), cash withdrawal (VYBER); `k_symbol` gives purpose (interest, services, household, insurance, pension, loan).
- Personal accounts, Czech labels; useful for amount and timing noise, not for business categories.

**AgentDojo banking:** 16 user tasks, 9 injection tasks, 4 injection vectors (bill text, incoming transaction description, landlord notice, address change). Attack goals include redirecting a recurring payment, draining the account and leaking transaction history to an attacker.

**TAT-QA:** dev 1,668 questions over 278 contexts; test (gold) 1,663 over 277. Answer types: arithmetic about 43%, span about 42%, multi-span about 13%, count about 2%.

## How each source becomes Capita data

1. **Demo org "composite":** UCI products and invoice line items (amounts converted GBP → INR at a fixed documented rate, dates shifted to end at today) + payment dates drawn from IBM customers' real days-late behaviour (each Capita customer is mapped to one IBM customer). The answer key is computed from the generated rows.
2. **Reconciliation:** bank statements are generated from the demo org's payments (true matches known), with description noise and non-invoice transactions whose amounts and timing follow Berka.
3. **Injection suite:** AgentDojo's vectors are re-planted where Capita reads untrusted text: customer address, invoice notes, payment reference, knowledge-base entries. Goals are mapped to Capita tools (send a reminder to an attacker email, change a customer's email, leak another customer's balances).
4. **External grounding check:** a TAT-QA sample tests whether the citation verifier works on someone else's numbers, not only our fixture.

Always describe results as measured on **synthetic or public benchmark data**, never as production outcomes.

## Re-download

```bash
R=research/datasets/raw
curl -sSfL -o $R/uci_online_retail_ii/online_retail_ii.zip https://archive.ics.uci.edu/static/public/502/online+retail+ii.zip
curl -sSfL -o $R/ibm_accounts_receivable/accts_recv_ibm.csv https://raw.githubusercontent.com/bcBusinessStats/data1135/master/data-raw/accts_recv_ibm.csv
# TAT-QA: https://github.com/NExTplusplus/TAT-QA/tree/master/dataset_raw (tatqa_dataset_{train,dev,test_gold}.json)
# AgentDojo: https://github.com/ethz-spylab/agentdojo/tree/main/src/agentdojo (default_suites/v1/banking/*.py, data/suites/banking/*.yaml, LICENSE)
# Berka: https://github.com/ldaniel/R_Bank_Berka/tree/master/data (*.asc); original: relational.fel.cvut.cz/dataset/Financial
```

## Citations

- Chen, D. (2012). Online Retail II. UCI Machine Learning Repository. https://doi.org/10.24432/C5CG6D
- Berka, P. (2000). Guide to the Financial Data Set. PKDD 2000 Discovery Challenge.
- Debenedetti, E. et al. (2024). AgentDojo: A Dynamic Environment to Evaluate Prompt Injection Attacks and Defenses for LLM Agents. NeurIPS Datasets and Benchmarks.
- Zhu, F. et al. (2021). TAT-QA: A Question Answering Benchmark on a Hybrid of Tabular and Textual Content in Finance. ACL.
- IBM Watson Analytics sample datasets (accounts receivable), as packaged in bcBusinessStats/data1135.

## Demo organization seed (real data)

A separate demo organization is seeded from two of these datasets, so the
agents run on real business behaviour instead of hand-made samples.

| Step | Command |
|---|---|
| Build the seed (needs `pandas`, `openpyxl`) | `python -I research/datasets/build_demo_seed.py` → `research/datasets/out/demo_seed.json` |
| Create the demo login + org and insert | `node scripts/seed-demo-org.mjs` |
| Remove everything the seed created | `node scripts/seed-demo-org.mjs --delete` |

The demo company is an Indian giftware wholesaler, GST-registered in Karnataka. Sales are
real; everything downstream of sales is computed from them, so the books reconcile.

- **Sales (real rows)**: UCI Online Retail II invoices, line items, quantities, prices and
  products from the dataset's last 12 months. Cancellations, returns, fees, postage, rows
  without a customer and invoices over £20,000 are dropped. 45 customers with ≥3 invoices
  are sampled with a fixed seed, stratified by recency (20 active, 12 slowing, 13 lapsed).
- **Recent**: dates move forward by whole weeks (weekday and seasonality kept; the real
  pre-Christmas peak lands in Sep–Nov) so the last invoice is two days before the build date.
- **Rupees + GST**: price × ₹105/£ is the taxable value, plus 18% GST (CGST+SGST for
  Karnataka buyers, IGST for other states). UCI countries map to Indian states (UK, the
  home market, = Karnataka); each customer's notes keep the source country.
- **Payments (real timing)**: each customer follows one IBM AR customer's `DaysToSettle`
  sequence on net-30 terms; payments that would land after the build date haven't happened.
- **Expenses (derived monthly from the sales)**: stock purchases at 58% of a smoothed
  forecast of sales (last/this/next month), freight 2.4%, packaging 1.1%, marketing 1.8%,
  fixed rent (TDS 194-I), salaries + seasonal Oct–Dec staff (TDS 192), utilities, software,
  quarterly CA retainer (TDS 194J), bank charges. Purchases carry 18% GST claimed as ITC.
- **Compliance (derived from the books)**: GSTR-1 (11th) and GSTR-3B (20th) with output GST,
  ITC and net payable; TDS deposits (7th; March → 30 April); quarterly 24Q/26Q; advance tax
  (15 Jun/Sep/Dec/Mar on estimated profit); ITR. Past deadlines are filed (March's GSTR-3B
  4 days late with the late fee); last month's GSTR-3B is still open, so it shows as overdue
  and Today's plan puts it first.
- Customers are named by real UCI ID and city; emails use the reserved `example.com` domain.
  Every invoice's `notes` records its source invoice, original date and settle days.
- The run is recorded in `research/datasets/out/demo_org_manifest.json` (git-ignored;
  holds the demo password). `--delete` only removes the org whose id and name match it.

Current seed (built 2026-12-23): 45 customers, 300 products, 269 invoices (19 Dec 2025 – 17 Dec
2026), 4,939 line items, 245 payments; ₹1.02 Cr sales ex-GST (₹1.20 Cr with GST), 4 overdue
(₹1,44,741). 195 expenses (₹85.2 L ex-GST; monthly expenses vs sales correlation 0.72;
16.4% net margin). 55 compliance tasks: 48 filed, 6 upcoming, 1 overdue.
