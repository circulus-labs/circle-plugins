# Mail evaluation — test split, deepseek-flash (private data)

81 labelled messages (1 marked unsure left out); gold triage {'ignore': 41, 'action': 40}; 40 dated items {'appointment': 26, 'deadline': 11, 'renewal': 3} in 27 messages.

Systems: circle = Circle's extractor (checks on); circle-raw = the same model answer before the checks; baseline = the same model with a plain prompt; v0 = Circle's mail watch before this work (headline-only, alert yes/no).

## A — triage and dated items

| system | triage acc. [95% CI] | macro-F1 | needs-attention F1 | item P | item R | item F1 [95% CI] | missed | wrong date | invented | invented on mail with no dates | errors |
|---|---|---|---|---|---|---|---|---|---|---|---|
| circle | 87.7% [80.2, 93.8] | 87.6% | 88.6% | 83.0% | 97.5% | 89.7% [80.0, 96.3] | 1 | 0 (0 off by one) | 8 | 7 | 0 |
| circle-raw | 87.7% [80.2, 93.8] | 87.6% | 88.6% | 83.3% | 100.0% | 90.9% [81.7, 97.3] | 0 | 0 (0 off by one) | 8 | 7 | 0 |
| baseline | 82.7% [74.1, 90.1] | 82.5% | 84.8% | 62.5% | 100.0% | 76.9% [65.0, 86.7] | 0 | 0 (0 off by one) | 24 | 11 | 0 |
| v0 | — | — | 76.3% | 87.5% | 52.5% | 65.6% [50.0, 80.8] | 19 | 0 (0 off by one) | 3 | 3 | 0 |

## E — reminders for bills, renewals and appointments

| system | gold | correct | missed | false | precision | recall | F1 [95% CI] |
|---|---|---|---|---|---|---|---|
| circle | 29 | 23 | 6 | 8 | 74.2% | 79.3% | 76.7% [60.7, 89.2] |
| circle-raw | 29 | 24 | 5 | 8 | 75.0% | 82.8% | 78.7% [63.2, 90.9] |
| baseline | 29 | 24 | 5 | 9 | 72.7% | 82.8% | 77.4% [62.0, 90.3] |
| v0 | 29 | 12 | 17 | 0 | 100.0% | 41.4% | 58.5% [38.5, 75.0] |

Circle − baseline, paired bootstrap 95% CI: triage accuracy [1.2, 9.9] points, item F1 [4.9, 22.1] points, reminder F1 [-6.2, 4.4] points, invented items [-26, -7].

## Breakdown

| system | group | messages | triage acc. | attention F1 | gold items | matched | missed | invented | item R |
|---|---|---|---|---|---|---|---|---|---|
| circle | pdf:no PDF | 78 | 87.2% | 87.8% | 38 | 37 | 1 | 8 | 97.4% |
| circle | pdf:with readable PDF | 3 | 100.0% | 100.0% | 2 | 2 | 0 | 0 | 100.0% |
| circle | stratum:admin | 22 | 90.9% | 94.1% | 15 | 15 | 0 | 0 | 100.0% |
| circle | stratum:deadline | 21 | 81.0% | 83.3% | 13 | 13 | 0 | 5 | 100.0% |
| circle | stratum:inbox | 38 | 89.5% | 86.7% | 12 | 11 | 1 | 3 | 91.7% |
| circle-raw | pdf:no PDF | 78 | 87.2% | 87.8% | 38 | 38 | 0 | 8 | 100.0% |
| circle-raw | pdf:with readable PDF | 3 | 100.0% | 100.0% | 2 | 2 | 0 | 0 | 100.0% |
| circle-raw | stratum:admin | 22 | 90.9% | 94.1% | 15 | 15 | 0 | 0 | 100.0% |
| circle-raw | stratum:deadline | 21 | 81.0% | 83.3% | 13 | 13 | 0 | 5 | 100.0% |
| circle-raw | stratum:inbox | 38 | 89.5% | 86.7% | 12 | 12 | 0 | 3 | 100.0% |
| baseline | pdf:no PDF | 78 | 83.3% | 83.7% | 38 | 38 | 0 | 24 | 100.0% |
| baseline | pdf:with readable PDF | 3 | 66.7% | 100.0% | 2 | 2 | 0 | 0 | 100.0% |
| baseline | stratum:admin | 22 | 90.9% | 91.4% | 15 | 15 | 0 | 11 | 100.0% |
| baseline | stratum:deadline | 21 | 76.2% | 83.3% | 13 | 13 | 0 | 5 | 100.0% |
| baseline | stratum:inbox | 38 | 81.6% | 78.8% | 12 | 12 | 0 | 8 | 100.0% |
| v0 | pdf:no PDF | 78 | — | 77.8% | 38 | 21 | 17 | 3 | 55.3% |
| v0 | pdf:with readable PDF | 3 | — | 50.0% | 2 | 0 | 2 | 0 | 0.0% |
| v0 | stratum:admin | 22 | — | 77.4% | 15 | 12 | 3 | 0 | 80.0% |
| v0 | stratum:deadline | 21 | — | 73.7% | 13 | 2 | 11 | 1 | 15.4% |
| v0 | stratum:inbox | 38 | — | 76.9% | 12 | 7 | 5 | 2 | 58.3% |

Triage confusion, circle (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 39 | 1 | 0 |
| ignore | 9 | 32 | 0 |

Triage confusion, circle-raw (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 39 | 1 | 0 |
| ignore | 9 | 32 | 0 |

Triage confusion, baseline (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 38 | 2 | 0 |
| ignore | 12 | 29 | 0 |
