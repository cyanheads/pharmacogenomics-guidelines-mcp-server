# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-12-20

Search allele definitions by dbSNP rsID and follow CPIC links to full-text papers and supplements. Selector aliases preserve the original CPIC labels.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-12-15

One call now returns up to 1,000 pairs or 400 alleles, recommendations or alerts. Test alerts name their drugs, allele variants come with CPIC's definition notes and change history, and text containing U+0000 is refused instead of matching another record.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-12-13

Phenotype searches now find CPIC test alerts that record only an activity score and lookup key for a gene.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-11-20 · ⚠️ Breaking

Row-based allele and guideline paging and larger gene panels

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-28

Publishes a pharmacogenomics guide as an MCP skill resource and moves to mcp-ts-core 0.13.18, which stops the HTTP transport from retaining memory on every request.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-10-24

Retrieve source test alerts with consistent genetic matching.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-20 · ⚠️ Breaking

Match explicit genetic results across drugs and retrieve complete evidence in bounded pages.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-10-19

Six read-only tools for CPIC pharmacogenomics evidence and explicit genetic result matching.
