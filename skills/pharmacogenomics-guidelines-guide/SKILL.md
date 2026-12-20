---
name: pharmacogenomics-guidelines-guide
description: Turn a patient's pharmacogenomic results (star-allele diplotypes, HLA allele statuses, activity scores, phenotypes) into CPIC recommendations with the pgx_* tools, and find every drug a gene result affects. Use when a task gives a lab PGx result, names a gene–drug pair, or asks what CPIC says about a drug for a genotype.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.3"
---

## Scope

CPIC guideline data from the public CPIC Database, with ClinPGx testing labels: evaluated gene–drug pairs, guidelines, allele function and frequency, diplotype translation, recommendations, and example CDS alert text. Keyless.

- Resolve brand names to generic ingredients with an RxNorm source before searching. For example, a pair search for `Plavix` returns no matches. Use `clopidogrel` for that ingredient.
- The `genes` topic of `pgx_list_reference` lists every gene CPIC curates, including many that drive no recommendation: ABCB1 has evaluated pairs and none used for a recommendation. Which drugs a gene changes comes from `pgx_search_pairs` with `usedForRecommendation: "Yes"`.
- Supplied genotypes travel to the CPIC API inside request URLs, and those URLs come back in `provenance.requestUrls`. On a shared hosted endpoint they also pass through that server; for identifiable patient data, run a local instance.

## Identifiers

| Value | Where it comes from |
|:--|:--|
| Gene symbol | `pgx_list_reference` topic `genes`; case-insensitive, punctuation kept (`HLA-B`) |
| `lookupmethod` | The same `genes` row; it fixes the result kind a gene accepts |
| `drugId` | Copy `pgx_search_pairs` `drugid` verbatim. For an RxNorm ingredient, `rxnormId` also accepts the bare RxCUI |
| Exact `drugName` | `pgx_search_pairs` `drugname`. Recommendations and guideline lookups need the whole name; a fragment returns `no_match` or `found: false` |
| Gene result value | `pgx_list_reference` topic `phenotypes` (`result`, `activityscore`), or the `lookupkey` from `pgx_lookup_diplotype` |
| Source population | The `population` values of a drug-mode browse, or the notice a population mismatch returns |
| Allele name | `pgx_search_alleles` `name` |
| `dbsnpId` | The rsID from the panel or `definitionVariants[].sequence_location.dbsnpid` in an allele search with `includeDefinitionVariants: true` |

A diplotype's `lookupkey` is the value recommendations are keyed on, and its kind follows the gene's `lookupmethod`:

| `lookupmethod` | Examples | `lookupkey` from a diplotype |
|:--|:--|:--|
| `PHENOTYPE` | CYP2C19, TPMT, NUDT15 | `{"CYP2C19": "Intermediate Metabolizer"}` |
| `ACTIVITY_SCORE` | CYP2D6, CYP2C9, DPYD | `{"CYP2D6": "1.0"}`, the score as a string |
| `ALLELE_STATUS` | HLA-A, HLA-B | `{"HLA-B": "*57:01 positive"}`, one allele's status |

Diplotype notation, for `pgx_lookup_diplotype` and genotype mode:

| Lab report | Pass |
|:--|:--|
| `*17/*2` | As written; either allele order resolves |
| `*1x2/*4` | Copy number spelled out. `xN` does not resolve, and not every copy number is tabulated (`*1x3/*4` is absent) |
| `*1x>=3/*4` | `*1x≥3/*4` or as written. Keep the copy count as printed, without decimal padding. |
| `MT-RNR1 m.1555A>G` | As written with `geneSymbol: "MT-RNR1"`, or `m.1555A>G`. Separate the symbol from a non-star name with whitespace. |
| `HLA-B*57:01 Positive` | As written, or `*57:01 positive`; the gene prefix and the case of the status word are tolerated |
| DPYD `*1/*2A` | `c.1905+1G>A (*2A)/Reference`. DPYD alleles are HGVS-style names with the legacy star in parentheses, and the normal allele is `Reference`; star-only notation does not resolve |

A returned record has two slots, `function1`/`activityvalue1` and `function2`/`activityvalue2`. They follow CPIC's function combination, not the allele order in the diplotype or the lab report, and a slot's label can differ from the allele record's (`Unknown function` there, `Uncertain function` here). Never read slot 1 as the first allele. For one allele's own assignment, call `pgx_search_alleles` with its exact `name`.

CPIC's DPYD and RYR1 diplotype rows represent a genotype by its two functionally most affected variants; a person can carry more than two.

## Gates

- **Genotype mode is all or nothing.** One diplotype the table lacks turns the whole call `unresolved` with no items, even for the genes that resolved; `geneResolutions` names the failing gene. Do not drop that gene and rerun silently. Switch to results mode: the lab-reported phenotype or score for the unresolved gene, plus each resolved gene's `lookupkey` value. One `geneResults` map can mix kinds (a CYP2D6 `activityScore` beside a CYP2C19 `phenotype`). Never build a score from allele activity values yourself.

- **HLA results are per allele, one allele per call.** `genotype` and `geneResults` hold one entry per gene, and a status for `*57:01` says nothing about `*15:02` or `*58:01`. Read `missingAlleles` on incomplete rows to identify which allele still needs a result. For example, a carbamazepine lookup can require HLA-B `*15:02` and HLA-A `*31:01`. Supply only statuses actually tested.

- **"Which drugs does this result affect" needs `pgx_search_pairs` too.** The matching modes see only drugs with tabulated recommendation rows. Warfarin has level-A CYP2C9, VKORC1 and CYP4F2 pairs used for recommendation, yet no rows: a CYP2C9 genotype query never mentions it, in `items` or in `incompleteMatches`. List the gene's pairs with `usedForRecommendation: "Yes"`. For each drug missing from the results, a drug-mode browse returns a "no tabulated recommendation rows" notice with the guideline link to consult instead, and says so when CPIC marks the pairs behind that link Retired.

- **Check incomplete drugs alongside matches.** `incompleteDrugs` summarizes the withheld rows for each drug across all pages. For CYP2C19 `*2/*17` alone, the tricyclics also need CYP2D6 and sertraline needs CYP2B6. Use the individual diagnostics to see which requirements belong to each source row.

- **Report every population row.** One drug splits into rows by `population`, each with its own classification. CYP2C19 Intermediate Metabolizer on clopidogrel is Strong for `CVI ACS PCI`, No Recommendation for `CVI non-ACS non-PCI`, and Moderate for `NVI`. Filter to the patient's population or present the rows separately; never merge them. The filter ignores case and outer whitespace. Preserve the full label, including distinctions such as `CVI ACS PCI` and `CVI non-ACS non-PCI`.

- **`no_match` does not mean CPIC has no guidance.** Read `notices` before concluding that. An inexact drug name or a population the drug lacks can return `no_match`. The population notice lists the source populations.

- **For score genes, prefer the score.** On an `ACTIVITY_SCORE` gene a phenotype matches every score in its band: codeine with CYP2D6 Intermediate Metabolizer returns four rows, scores 0.25 to 1.0. The score returns the one row for the patient, and `1` matches the source's `1.0`. Use the phenotype only when the lab reported no score or diplotype, and keep its per-score rows distinct.

For CYP2D6, keep the inequality from the report. `>=3` and `≥3` select the threshold `≥3.0`. Sending `3` instead selects the separate `3.0` result.

## Workflows

**Diplotypes to recommendations.** Resolve each gene with `pgx_lookup_diplotype` to confirm the notation and read its result and `lookupkey`, then call `pgx_get_recommendations` in genotype mode with all of them. Add a drug selector when the question is about one drug. Without one the call spans every drug, and each item embeds the full guideline and drug records: 50 rows for a nine-gene panel ran to hundreds of kilobytes, and one call can return up to 400. Keep the default limit and follow `page.nextOffset`, or narrow to the drugs in question.

**A gene's full drug picture.** Run the patient's result through genotype or results mode across drugs, then list the gene's pairs with `pgx_search_pairs` (`usedForRecommendation: "Yes"`). Check both `items` and `incompleteDrugs` for each drug. A drug can have matched rows and other rows that still require a gene or allele result. A drug in neither has no tabulated row for this result: its guideline has no tabulated rows (consult the link), or its rows skip this result. A drug-mode browse of it shows which.

**Finding a source allele name.** If a DPYD lab report says `*2A`, search that fragment with `pgx_search_alleles` using `nameContains`. Follow `page.nextOffset` and check the full names before passing one into a diplotype. Use exact `name` once you know the spelling. Narrow by `clinicalFunctionalStatus` such as `no function` or request population evidence with `includePopulationFrequencies: true`.

**Checking panel coverage.** In `pgx_search_alleles`, combine `geneSymbol` with `dbsnpId` to find definitions with an explicit call at the locus. For example, `SLCO1B1` and `rs4149056` return the reference allele `*1` as well as `*5`. Check `variantallele` at the matching location before distinguishing the calls. Request `includeDefinitionVariants: true` to inspect every locus in each matching definition. Read `definitionNotes` and `definitionChanges` in the same response: they cover the whole gene and can qualify a variant, for example as a proxy for another. Compare each `sequence_location.dbsnpid` with the panel. For a chromosome position, get the gene’s `chromosequenceid` from `pgx_list_reference` and confirm the reference sequence agrees with the panel before comparing coordinates. A missing rsID alone tells you nothing about coverage.

**Citing a guideline for a drug class.** Search `pgx_search_pairs` by ATC prefix, for example `N06AB`. Use the returned drug IDs with `pgx_get_guideline`. Check each guideline’s `publications` for the original and any updates, and its `retiredPairCount`, which counts the pairs CPIC marks Retired. A paper can have a null `url` and still link to a PDF in `fulltextfile`. Check that paper’s `supplements` for companion files, such as the calculator on guideline `100425`. The PMIDs on a pair describe that pair’s evidence and can differ from the guideline bibliography.
