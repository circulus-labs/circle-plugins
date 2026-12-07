# Mail evaluation — dev split, gpt-6-luna (private data)

28 labelled messages (0 marked unsure left out); gold triage {'action': 14, 'ignore': 14}; 14 dated items {'appointment': 8, 'deadline': 5, 'renewal': 1} in 13 messages.

Systems: circle = Circle's extractor (checks on); circle-raw = the same model answer before the checks; baseline = the same model with a plain prompt; v0 = Circle's mail watch before this work (headline-only, alert yes/no).

## A — triage and dated items

| system | triage acc. [95% CI] | macro-F1 | needs-attention F1 | item P | item R | item F1 [95% CI] | missed | wrong date | invented | invented on mail with no dates | errors |
|---|---|---|---|---|---|---|---|---|---|---|---|
| circle | 92.9% [82.1, 100.0] | 92.8% | 93.3% | 100.0% | 92.9% | 96.3% [85.7, 100.0] | 1 | 0 (0 off by one) | 0 | 0 | 0 |
| circle-raw | 92.9% [82.1, 100.0] | 92.8% | 93.3% | 92.9% | 92.9% | 92.9% [78.6, 100.0] | 1 | 0 (0 off by one) | 1 | 1 | 0 |
| baseline | 75.0% [57.1, 89.3] | 73.3% | 80.0% | 46.7% | 100.0% | 63.6% [42.9, 81.8] | 0 | 0 (0 off by one) | 16 | 10 | 0 |
| v0 | — | — | 72.0% | 87.5% | 50.0% | 63.6% [37.5, 82.8] | 7 | 0 (0 off by one) | 1 | 1 | 0 |

## E — reminders for bills, renewals and appointments

| system | gold | correct | missed | false | precision | recall | F1 [95% CI] |
|---|---|---|---|---|---|---|---|
| circle | 9 | 8 | 1 | 0 | 100.0% | 88.9% | 94.1% [77.8, 100.0] |
| circle-raw | 9 | 8 | 1 | 0 | 100.0% | 88.9% | 94.1% [77.8, 100.0] |
| baseline | 9 | 8 | 1 | 6 | 57.1% | 88.9% | 69.6% [37.5, 100.0] |
| v0 | 9 | 1 | 8 | 0 | 100.0% | 11.1% | 20.0% [0.0, 53.3] |

Circle − baseline, paired bootstrap 95% CI: triage accuracy [3.6, 35.7] points, item F1 [13.2, 53.5] points, reminder F1 [0.0, 52.0] points, invented items [-29, -7].

## Breakdown

| system | group | messages | triage acc. | attention F1 | gold items | matched | missed | invented | item R |
|---|---|---|---|---|---|---|---|---|---|
| circle | pdf:no PDF | 28 | 92.9% | 93.3% | 14 | 13 | 1 | 0 | 92.9% |
| circle | stratum:admin | 8 | 100.0% | 100.0% | 6 | 6 | 0 | 0 | 100.0% |
| circle | stratum:deadline | 8 | 87.5% | 88.9% | 5 | 5 | 0 | 0 | 100.0% |
| circle | stratum:inbox | 12 | 91.7% | 88.9% | 3 | 2 | 1 | 0 | 66.7% |
| circle-raw | pdf:no PDF | 28 | 92.9% | 93.3% | 14 | 13 | 1 | 1 | 92.9% |
| circle-raw | stratum:admin | 8 | 100.0% | 100.0% | 6 | 6 | 0 | 0 | 100.0% |
| circle-raw | stratum:deadline | 8 | 87.5% | 88.9% | 5 | 5 | 0 | 0 | 100.0% |
| circle-raw | stratum:inbox | 12 | 91.7% | 88.9% | 3 | 2 | 1 | 1 | 66.7% |
| baseline | pdf:no PDF | 28 | 75.0% | 80.0% | 14 | 14 | 0 | 16 | 100.0% |
| baseline | stratum:admin | 8 | 87.5% | 92.3% | 6 | 6 | 0 | 5 | 100.0% |
| baseline | stratum:deadline | 8 | 75.0% | 80.0% | 5 | 5 | 0 | 7 | 100.0% |
| baseline | stratum:inbox | 12 | 66.7% | 66.7% | 3 | 3 | 0 | 4 | 100.0% |
| v0 | pdf:no PDF | 28 | — | 72.0% | 14 | 7 | 7 | 1 | 50.0% |
| v0 | stratum:admin | 8 | — | 28.6% | 6 | 1 | 5 | 0 | 16.7% |
| v0 | stratum:deadline | 8 | — | 100.0% | 5 | 3 | 2 | 0 | 60.0% |
| v0 | stratum:inbox | 12 | — | 80.0% | 3 | 3 | 0 | 1 | 100.0% |

Triage confusion, circle (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 14 | 0 | 0 |
| ignore | 2 | 12 | 0 |

Triage confusion, circle-raw (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 14 | 0 | 0 |
| ignore | 2 | 12 | 0 |

Triage confusion, baseline (rows gold, columns predicted):

| gold \ pred | action | ignore | none |
|---|---|---|---|
| action | 14 | 0 | 0 |
| ignore | 7 | 7 | 0 |
