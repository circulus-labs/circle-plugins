# Mail evaluation — test split, gpt-6-luna (private data)

81 labelled messages (1 marked unsure left out); gold triage {'ignore': 41, 'action': 40}; 40 dated items {'appointment': 26, 'deadline': 11, 'renewal': 3} in 27 messages.

Systems: circle = Circle's extractor (checks on); circle-raw = the same model answer before the checks; baseline = the same model with a plain prompt; v0 = Circle's mail watch before this work (headline-only, alert yes/no).

## A — triage and dated items

| system | triage acc. [95% CI] | macro-F1 | needs-attention F1 | item P | item R | item F1 [95% CI] | missed | wrong date | invented | invented on mail with no dates | errors |
|---|---|---|---|---|---|---|---|---|---|---|---|
| circle | 81.5% [72.8, 88.9] | 80.9% | 84.2% | 92.5% | 92.5% | 92.5% [84.7, 97.6] | 3 | 0 (0 off by one) | 3 | 3 | 0 |
| circle-raw | 81.5% [72.8, 88.9] | 80.9% | 84.2% | 92.7% | 95.0% | 93.8% [86.7, 98.6] | 2 | 0 (0 off by one) | 3 | 3 | 0 |
| baseline | 72.8% [63.0, 82.7] | 72.5% | 75.6% | 63.6% | 87.5% | 73.7% [59.5, 84.4] | 5 | 0 (0 off by one) | 20 | 14 | 0 |
| v0 | — | — | 61.5% | 80.0% | 20.0% | 32.0% [15.8, 48.8] | 32 | 0 (0 off by one) | 2 | 2 | 0 |

## E — reminders for bills, renewals and appointments

| system | gold | correct | missed | false | precision | recall | F1 [95% CI] |
|---|---|---|---|---|---|---|---|
| circle | 29 | 23 | 6 | 3 | 88.5% | 79.3% | 83.6% [68.7, 95.7] |
| circle-raw | 29 | 24 | 5 | 3 | 88.9% | 82.8% | 85.7% [71.0, 97.3] |
| baseline | 29 | 20 | 9 | 9 | 69.0% | 69.0% | 69.0% [51.1, 83.1] |
| v0 | 29 | 3 | 26 | 0 | 100.0% | 10.3% | 18.8% [0.0, 37.5] |

Circle − baseline, paired bootstrap 95% CI: triage accuracy [-2.5, 19.8] points, item F1 [10.6, 29.8] points, reminder F1 [5.8, 26.1] points, invented items [-26, -9].

## Breakdown

| system | group | messages | triage acc. | attention F1 | gold items | matched | missed | invented | item R |
|---|---|---|---|---|---|---|---|---|---|
| circle | pdf:no PDF | 78 | 80.8% | 83.1% | 38 | 35 | 3 | 3 | 92.1% |
| circle | pdf:with readable PDF | 3 | 100.0% | 100.0% | 2 | 2 | 0 | 0 | 100.0% |
| circle | stratum:admin | 22 | 86.4% | 91.9% | 15 | 13 | 2 | 0 | 86.7% |
| circle | stratum:deadline | 21 | 81.0% | 83.3% | 13 | 13 | 0 | 2 | 100.0% |
| circle | stratum:inbox | 38 | 78.9% | 76.5% | 12 | 11 | 1 | 1 | 91.7% |
| circle-raw | pdf:no PDF | 78 | 80.8% | 83.1% | 38 | 36 | 2 | 3 | 94.7% |
| circle-raw | pdf:with readable PDF | 3 | 100.0% | 100.0% | 2 | 2 | 0 | 0 | 100.0% |
| circle-raw | stratum:admin | 22 | 86.4% | 91.9% | 15 | 13 | 2 | 0 | 86.7% |
| circle-raw | stratum:deadline | 21 | 81.0% | 83.3% | 13 | 13 | 0 | 2 | 100.0% |
| circle-raw | stratum:inbox | 38 | 78.9% | 76.5% | 12 | 12 | 0 | 1 | 100.0% |
| baseline | pdf:no PDF | 78 | 71.8% | 73.8% | 38 | 33 | 5 | 20 | 86.8% |
| baseline | pdf:with readable PDF | 3 | 100.0% | 100.0% | 2 | 2 | 0 | 0 | 100.0% |
| baseline | stratum:admin | 22 | 68.2% | 77.4% | 15 | 11 | 4 | 7 | 73.3% |
| baseline | stratum:deadline | 21 | 81.0% | 83.3% | 13 | 13 | 0 | 6 | 100.0% |
| baseline | stratum:inbox | 38 | 71.1% | 68.6% | 12 | 11 | 1 | 7 | 91.7% |
| v0 | pdf:no PDF | 78 | — | 62.3% | 38 | 8 | 30 | 2 | 21.1% |
| v0 | pdf:with readable PDF | 3 | — | 50.0% | 2 | 0 | 2 | 0 | 0.0% |
| v0 | stratum:admin | 22 | — | 20.0% | 15 | 1 | 14 | 0 | 6.7% |
| v0 | stratum:deadline | 21 | — | 94.7% | 13 | 2 | 11 | 0 | 15.4% |
| v0 | stratum:inbox | 38 | — | 69.2% | 12 | 5 | 7 | 2 | 41.7% |

Triage confusion, circle (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 40 | 0 | 0 |
| ignore | 15 | 26 | 0 |

Triage confusion, circle-raw (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 40 | 0 | 0 |
| ignore | 15 | 26 | 0 |

Triage confusion, baseline (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 34 | 6 | 0 |
| ignore | 16 | 25 | 0 |
