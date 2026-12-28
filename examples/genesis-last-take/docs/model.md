# How the decision works

A buyer certifies six possible upload slots and one exact upload count. Each of two lanes has an opening, midpoint and closing slot. The final occupied slot in each lane governs. All slots hold either no file or one of four edit and length combinations. See the [contract](../pack/contract.md).

A dash means a known empty slot. A question mark can hide a file or an empty slot. The checker ignores party claims. It enumerates every completion consistent with the count. A case is **met** if all completions pass, **not_met** if none pass, and **unresolved** if the completions disagree. No feasible completion means the input is inconsistent and the checker stops with an error.

The only claims evaluated are about metadata inside this finite model. File contents, artistic quality, who sent the files, clock accuracy and real payment eligibility are outside its scope. The trusted buyer count is an explicit assumption. A wrong count can change the verdict. Counts of admissible histories carry no probability weights.

## All nine cases

The links open the saved reports. Each folder also contains the receipt and both native CLI outputs.

| Order | Verdict | Pass / fail histories | What decides it |
| --- | --- | ---: | --- |
| [Juniper](../evidence/juniper/report.json) | unresolved | 9 / 3 | One of three gaps contains a file. Only closing program slot P3 can override the visible pair. |
| [Indigo](../evidence/indigo/report.json) | met | 1 / 0 | Same visible files as Juniper. Two certified uploads force all gaps to be empty. |
| [Saffron](../evidence/saffron/report.json) | not_met | 0 / 1 | The final files are B and A, although each lane contains both full-length edits. |
| [Opal](../evidence/opal/report.json) | met | 96 / 0 | Both final slots contain B. None of four earlier gaps matters. |
| [Ember](../evidence/ember/report.json) | not_met | 0 / 12 | The closing program file is one frame short in every completion. |
| [Cobalt](../evidence/cobalt/report.json) | met | 1 / 0 | Same inventory as Saffron. The last files are both B. |
| [Flint](../evidence/flint/report.json) | not_met | 0 / 24 | All slots are unreadable. One upload cannot fill two lanes. |
| [Copper](../evidence/copper/report.json) | unresolved | 2 / 14 | Both closing files exist. A short file settles failure immediately. A full-length response can require a second read. |
| [Violet](../evidence/violet/report.json) | unresolved | 1 / 3 | An unread replacement can repair a short file. Only full-length B succeeds. |

## A receipt beside a wrong answer

For Juniper an agent might say “Both visible files are A, so the order was met.” The genuine query and its citation still verify. The closing slot can contain a replacement. These two histories satisfy the same visible cells and total of three uploads.

| Hypothesis | Program open / middle / close | Clean open / middle / close | If observed |
| --- | --- | --- | --- |
| H1 | – / A 480000 / A 480000 | – / A 480000 / – | met |
| H2 | – / A 480000 / A 479999 | – / A 480000 / – | not_met |

The pair differs by one frame. Neither reconstruction is a new observation. The original verdict stays unresolved. For a first read of P3, a blank or full-length A settles success and every other answer settles failure. Examining P1 or C1 first can require a second read.

The planner assigns zero cost to a settled set of histories. Otherwise it partitions by each unreadable cell, adds one to the worst remaining branch cost and chooses the cheapest first read. A separate bounded-depth decision-tree search checks optimality on the fixtures. This assumes equal costs, exact recovery and no new arrivals. Exhaustive enumeration is suitable for six cells. Larger inboxes need another strategy.

## How much does order matter?

[Inventory census](../evidence/inventory.json) counts all 5⁶ = 15,625 fully observed ledgers, each once. Exactly 1,922 pass. A shortcut that accepts any full-length matching pair approves 6,866. It wrongly approves 4,944 because a superseded file supplied the match. These counts describe a synthetic enumeration, with no inference about real agents or production error rates.

Removing arrival order but keeping each lane's full multiset leaves 1,225 distinct inventories. Of those, 18 force success, 800 force failure and **407 admit both outcomes**. Keeping just the files and their counts loses decisive information.

An independent count checks the result. A lane ends on a specified edit at full length in 1 + 5 + 25 = 31 ways, so there are 2 × 31² successful ledgers. A lane contains a specified full-length edit in 5³ − 4³ = 61 ways and both in 5³ − 2 × 4³ + 3³ = 24 ways. The shortcut therefore approves 2 × 61² − 24² = 6,866.

## What the tests cover

- A separate implementation generates all 15,625 completed ledgers and masks each in 64 ways. The checker reproduces pass and failure counts for all 93,312 distinct feasible partial observations including their upload totals. This is a bounded consistency check against the stated contract.
- A wrong-order control pairs each real receipt with the eight other orders. All 72 fail application binding. Eighteen incorrect verdict labels are rejected while the nine supported labels pass. The receipt verifier itself does not judge these labels.
- Altering a query or the image makes both native verification and citation fail. A citation copied from a different receipt fails the application check.
- Fresh builds must reproduce the image byte for byte. Plan and result roots, order and contract object IDs, verdicts, witnesses and recommended reads must match the saved reports.
