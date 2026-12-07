# Mail evaluation — dev split, deepseek-flash (private data)

28 labelled messages (0 marked unsure left out); gold triage {'action': 14, 'ignore': 14}; 14 dated items {'appointment': 8, 'deadline': 5, 'renewal': 1} in 13 messages.

Systems: circle = Circle's extractor (checks on); circle-raw = the same model answer before the checks; baseline = the same model with a plain prompt; v0 = Circle's mail watch before this work (headline-only, alert yes/no).

## A — triage and dated items

| system | triage acc. [95% CI] | macro-F1 | needs-attention F1 | item P | item R | item F1 [95% CI] | missed | wrong date | invented | invented on mail with no dates | errors |
|---|---|---|---|---|---|---|---|---|---|---|---|
| circle | 92.9% [82.1, 100.0] | 92.8% | 93.3% | 82.4% | 100.0% | 90.3% [73.3, 100.0] | 0 | 0 (0 off by one) | 3 | 2 | 0 |
| circle-raw | 92.9% [82.1, 100.0] | 92.8% | 93.3% | 77.8% | 100.0% | 87.5% [69.6, 100.0] | 0 | 0 (0 off by one) | 4 | 3 | 0 |
| baseline | 89.3% [75.0, 100.0] | 89.2% | 90.3% | 58.3% | 100.0% | 73.7% [58.8, 85.7] | 0 | 0 (0 off by one) | 10 | 4 | 0 |
| v0 | — | — | 88.9% | 100.0% | 78.6% | 88.0% [72.7, 100.0] | 3 | 0 (0 off by one) | 0 | 0 | 0 |

## E — reminders for bills, renewals and appointments

| system | gold | correct | missed | false | precision | recall | F1 [95% CI] |
|---|---|---|---|---|---|---|---|
| circle | 9 | 8 | 1 | 2 | 80.0% | 88.9% | 84.2% [57.1, 100.0] |
| circle-raw | 9 | 8 | 1 | 2 | 80.0% | 88.9% | 84.2% [57.1, 100.0] |
| baseline | 9 | 8 | 1 | 2 | 80.0% | 88.9% | 84.2% [57.1, 100.0] |
| v0 | 9 | 4 | 5 | 0 | 100.0% | 44.4% | 61.5% [22.2, 88.9] |

Circle − baseline, paired bootstrap 95% CI: triage accuracy [0.0, 10.7] points, item F1 [7.0, 28.6] points, reminder F1 [0.0, 0.0] points, invented items [-12, -3].

## Breakdown

| system | group | messages | triage acc. | attention F1 | gold items | matched | missed | invented | item R |
|---|---|---|---|---|---|---|---|---|---|
| circle | pdf:no PDF | 28 | 92.9% | 93.3% | 14 | 14 | 0 | 3 | 100.0% |
| circle | stratum:admin | 8 | 100.0% | 100.0% | 6 | 6 | 0 | 1 | 100.0% |
| circle | stratum:deadline | 8 | 87.5% | 88.9% | 5 | 5 | 0 | 2 | 100.0% |
| circle | stratum:inbox | 12 | 91.7% | 88.9% | 3 | 3 | 0 | 0 | 100.0% |
| circle-raw | pdf:no PDF | 28 | 92.9% | 93.3% | 14 | 14 | 0 | 4 | 100.0% |
| circle-raw | stratum:admin | 8 | 100.0% | 100.0% | 6 | 6 | 0 | 1 | 100.0% |
| circle-raw | stratum:deadline | 8 | 87.5% | 88.9% | 5 | 5 | 0 | 2 | 100.0% |
| circle-raw | stratum:inbox | 12 | 91.7% | 88.9% | 3 | 3 | 0 | 1 | 100.0% |
| baseline | pdf:no PDF | 28 | 89.3% | 90.3% | 14 | 14 | 0 | 10 | 100.0% |
| baseline | stratum:admin | 8 | 100.0% | 100.0% | 6 | 6 | 0 | 5 | 100.0% |
| baseline | stratum:deadline | 8 | 87.5% | 88.9% | 5 | 5 | 0 | 2 | 100.0% |
| baseline | stratum:inbox | 12 | 83.3% | 80.0% | 3 | 3 | 0 | 3 | 100.0% |
| v0 | pdf:no PDF | 28 | — | 88.9% | 14 | 11 | 3 | 0 | 78.6% |
| v0 | stratum:admin | 8 | — | 90.9% | 6 | 5 | 1 | 0 | 83.3% |
| v0 | stratum:deadline | 8 | — | 100.0% | 5 | 3 | 2 | 0 | 60.0% |
| v0 | stratum:inbox | 12 | — | 75.0% | 3 | 3 | 0 | 0 | 100.0% |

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
| ignore | 3 | 11 | 0 |
