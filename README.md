<div align="center">
  <h1>@cyanheads/pharmacogenomics-guidelines-mcp-server</h1>
  <p><b>Find pharmacogenomics guidelines, translate diplotypes, and retrieve prescribing recommendations via MCP. STDIO or Streamable HTTP.</b>
  <div>6 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.4.2-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/pharmacogenomics-guidelines-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/pharmacogenomics-guidelines-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/pharmacogenomics-guidelines-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/pharmacogenomics-guidelines-mcp-server/releases/latest/download/pharmacogenomics-guidelines-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22pharmacogenomics-guidelines-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fpharmacogenomics-guidelines-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://pharmacogenomics-guidelines.caseyjhand.com/mcp](https://pharmacogenomics-guidelines.caseyjhand.com/mcp)

</div>

---

## Overview

Clinical pharmacogenomics evidence from the public [CPIC Database API](https://api.cpicpgx.org/v1/): evaluated gene–drug pairs, guidelines, allele function and frequency, diplotype-to-phenotype translation, and prescribing recommendations, with ClinPGx testing labels and guideline links. You can discover pairs, translate a patient's diplotype, and browse recommendations or match them against explicitly supplied gene results. All six tools are read-only, need no API key, and run as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above.

### Tools

| Tool | Description |
|:---|:---|
| `pgx_search_pairs` | Search evaluated gene–drug pairs by gene, drug, RxNorm/ATC identifier, CPIC level or testing label |
| `pgx_get_guideline` | Retrieve guideline coverage, publications, drugs and pairs by ID, gene or drug |
| `pgx_lookup_diplotype` | Translate a diplotype or HLA allele status into its gene result, activity score and lookup key |
| `pgx_get_recommendations` | Browse or match source prescribing recommendations and opt-in example CDS test alerts |
| `pgx_search_alleles` | Search a gene by allele name or dbSNP rsID for function, defining variants and population frequencies |
| `pgx_list_reference` | List genes, gene-specific results, controlled vocabulary and input formats |

### Agent skill

[`skills/pharmacogenomics-guidelines-guide`](./skills/pharmacogenomics-guidelines-guide/SKILL.md) is a published Agent Skill for the agents calling these tools: where each identifier comes from, diplotype notation, and the gates between a lab result and a recommendation. Plugin installs and the `.mcpb` bundle load it directly; MCP clients read it as the `skill://pharmacogenomics-guidelines-guide/SKILL.md` resource.

## Capability reference

### `pgx_search_pairs` <sub>tool</sub>

- Combine `geneSymbol`, `drugName` (literal substring), `drugId`, `rxnormId`, `atcId`, `cpicLevel`, `provisional`, `pgxTesting` and `usedForRecommendation` with AND. RxNorm/ATC prefixes and ATC letters accept any casing. Blank free-text filters are unset. Omit unused enum filters (`cpicLevel`, `pgxTesting`, `usedForRecommendation`).
- Short `atcId` values match the class itself and codes starting with that prefix. For example, `N06AB` includes sertraline (`N06AB06`). Seven-character codes and the source placeholder `NA` match exactly. Searching `N` excludes `NA`. Check `effectiveQuery.atcMatch` for the applied rule.
- `limit` defaults to 25, up to 1,000 per call. Continue from `page.nextOffset`.
- Returns complete pair records, each with its drug record and guideline link. `Retired` pairs appear only with `includeRetired: true` or `cpicLevel: "Retired"`.

---

### `pgx_get_guideline` <sub>tool</sub>

- Three lookup modes; selectors from other modes are rejected:
  - `by: "id"` with `guidelineId`
  - `by: "gene"` with `geneSymbol`
  - `by: "drug"` with exactly one of `drugName` (exact, case-insensitive) or `drugId`
- Default `view: "summary"` pages complete guideline records with exact `drugCount` and `pairCount`, plus `retiredPairCount` when CPIC marks any linked pair Retired. `view: "drugs"` or `"pairs"` requires `by: "id"`, retains the guideline descriptor, and pages the selected top-level collection; the other collection is omitted.
- Each descriptor includes the guideline’s `publications` when available, newest year first. Use their PMID, PMCID, DOI and journal fields for citations. Check `fulltextfile` for the paper and `supplements` for supporting files even when `url` is null. The server returns links without downloading files. Missing or null publication data means the bibliography is unknown.
- `limit` defaults to 25, up to 100 per call. Follow `page.nextOffset`. Drug coverage includes direct guideline IDs and links from CPIC gene–drug pairs.
- No coverage returns `found: false`. An ambiguous drug name returns paged `candidates`; `page`, `shown` and `truncated` then describe those candidates. Retry with a `drugId` from that list.

---

### `pgx_lookup_diplotype` <sub>tool</sub>

- Takes `geneSymbol` plus a source-supported `diplotype`, in either allele order:
  - star alleles (`*1/*2`, `*1x2/*4`)
  - HLA allele status (`*57:01 positive`)
  - non-star notation (`c.1905+1G>A (*2A)/Reference`)
- Exact notation wins. On a miss, a matching gene prefix can precede a star allele or a single non-star value separated by whitespace, as in `MT-RNR1 m.1555A>G`. Copy numbers accept `>=` for `≥`, as in `*1x>=3/*4`.
- Returns `found`, `matchedDiplotype`, `guidance`, and every matching source record with its gene result, activity score, EHR priority and lookup key.
- Several matching records are left ambiguous, never resolved to one. No result is calculated.
- `function1`/`activityvalue1` and `function2`/`activityvalue2` follow CPIC's function combination, not the allele order in `diplotype` or your request. For one allele's assignment, call `pgx_search_alleles` with its exact `name`.

---

### `pgx_get_recommendations` <sub>tool</sub>

- Omit `view` or use `view: "recommendations"` for prescribing recommendations. `view: "test_alerts"` selects CPIC's example CDS language with the same drug, genotype, result, population and paging selectors; it does not fetch recommendations or join guidelines.
- `mode: "drug"` takes exactly one of `drugName` (exact, case-insensitive) or `drugId`.
  - On its own, or with `geneSymbol` or `population`, it browses (`exploratory`).
  - To match, add `phenotype` or `activityScore`. These need `geneSymbol` when the drug's recommendations involve several genes. A drug with no rows in the requested view returns its no-table notice without one.
  - Alternatively, add a `geneResults` map: 1–25 genes, each `{ kind: "phenotype" | "activityScore" | "alleleStatus", value }`.
- `mode: "genotype"` takes `genotype`: 1–25 gene → diplotype entries, each of which must resolve uniquely. An optional drug selector narrows the results.
- `mode: "results"` discovers across drugs from `geneResults`, or `geneSymbol` with one `phenotype`/`activityScore`. An optional drug selector narrows the results. Unrelated panel genes do not exclude a recommendation; conflicting results for its prerequisites do.
- Source gene `lookupmethod` determines accepted result kinds: `PHENOTYPE` permits `phenotype`; `ACTIVITY_SCORE` permits `phenotype` or `activityScore`; `ALLELE_STATUS` permits `alleleStatus`. Values are validated against source result/score fields. Phenotypes never become calculated scores. Inspect `pgx_list_reference` topics `genes` and `phenotypes` before matching.
- A matching `alleleStatus` gene prefix accepts any case and optional whitespace before `*`, as in `hla-b *57:01 positive`. For CYP2D6, `activityScore: ">=3"` and `"≥3"` match the CPIC threshold `≥3.0`. The score `3.0` stays distinct.
- For score genes in `test_alerts`, an explicit alert phenotype takes precedence. If the gene’s phenotype is absent, the alert’s activity score and lookup key must agree on a score CPIC lists for the supplied phenotype. All matching scores remain distinct.
- All modes match the whole `population` label ignoring case and outer whitespace. Returned rows retain CPIC’s spelling and spacing. Page with `limit` (default 10, up to 400) and `offset`. `incompleteLimit` (default 25, up to 2,000) is independent; `incompleteOffset` pages missing-gene diagnostics through `incompletePage.nextOffset`.
- `status` is `exploratory`, `matched`, `no_match`, `incomplete` or `unresolved`. Drug and results matching require at least one overlapping supplied gene, reject conflicts on overlapping prerequisites, and ignore unrelated validated panel genes. A row matches only when every gene in its lookup key has an explicit result. Inspect `incompleteDrugs` for the full per-drug summary across pages. Row diagnostics name the drug when available and list omitted genes and any untested named alleles in `missingAlleles`.
- Empty-result notices distinguish unresolved drugs, absent recommendation tables, population mismatches and past-end pages. Where source coverage exists, a no-table notice links the guideline for consultation and counts the drug's linked pairs CPIC marks Retired. When the check for an empty table fails, a genotype or results call stays `no_match` and its notice says so.
- Alert view returns complete source records in `alerts`, including ordered `alerttext`, singular `phenotype`, lookup keys, allele statuses, scores, populations and versions, plus `drugName` from the drug record of its `drugid`. If the name lookup fails, the alerts return without names and a notice says so. `No CDS`, `n/a`, sparse fields and explicit source `No Result` rows remain intact. Omitted genetics never become `No Result`. Missing prerequisites appear in `incompleteAlerts`, with a source alert ID, drug details and missing prerequisites, without alert text. `items` and `incompleteMatches` remain empty; `page` and `incompletePage` describe alerts and diagnostics. Default responses omit both alert fields.

---

### `pgx_search_alleles` <sub>tool</sub>

- Requires `geneSymbol`. Use `name` for an exact match or `nameContains` for a case-insensitive literal fragment. For DPYD, `*2A` finds `c.1905+1G>A (*2A)`. Only `name` retries a matching gene-prefixed star allele without the prefix after a miss. Combine either with `clinicalFunctionalStatus` for a case-insensitive exact status. Check `effectiveQuery` for the applied filters.
- `name` and `nameContains` accept `>=` for `≥` in copy numbers. Use `dbsnpId` (`rs` followed by digits, case-insensitive) to select definitions with an explicit call at a locus. For example, `rs4149056` on `SLCO1B1` includes the reference allele `*1`. The filter works with either name selector and the status filter. Requested variant lists still include every locus in each returned definition.
- `limit` defaults to 25, up to 400 per call. Nonpositive, fractional and unsafe limits fail before fetching. `offset` is a nonnegative safe integer.
- Set `includePopulationFrequencies: true` to join complete population-frequency evidence for the requested page. Follow `page.nextOffset` for the next page.
- Set `includeDefinitionVariants: true` independently to retrieve `definitionVariants` with source allele codes and sequence locations. Look up `chromosequenceid` in `pgx_list_reference` under `genes` for the chromosome accession. The same flag adds `definitionNotes` and `definitionChanges`: CPIC's complete allele-definition notes and change history for the whole gene, which can qualify a variant (for example as a proxy for another) and need not apply to any allele on the page. Both return on every page that has alleles, `[]` when CPIC has none. If one can't be retrieved, the page returns without it and a notice says so. The tool reports CPIC definitions and does not call alleles from variants.
- Returns allele function and evidence with definition metadata and the source `frequency` map. Frequencies stay as source fractions, missing values stay missing, and inferred frequencies are flagged as inferred.

---

### `pgx_list_reference` <sub>tool</sub>

- `topic` is one of:
  - `genes` — optional `geneSymbol` filter
  - `phenotypes` — requires `geneSymbol`
  - `cpic_levels`, `pgx_testing`, `classifications`, `input_formats`
- The two live topics (`genes`, `phenotypes`) page with `limit` (default 25, up to 1,000) and `offset`. They return full gene and gene-result records, including distinct activity scores, frequencies and consultation text.
- Static topics return their whole vocabulary without calling the CPIC API. They reject `geneSymbol` and carry a `verificationDate`.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

CPIC-specific:

- One lookup chain: reference values → pairs → guidelines → allele and diplotype evidence → recommendations
- CPIC evaluation levels, ClinPGx testing labels and recommendation classifications are kept separate. A testing label is not an FDA label, and an evaluated pair is not a recommendation.
- Matching uses only results you supply. An omitted gene is never assumed normal, negative or `Indeterminate`. Phenotypes, decimal activity scores and HLA allele statuses are each checked against CPIC's own values.
- Bounded workflows:
  - 45-second deadline, at most 100 HTTP attempts, three concurrent requests, two retries per request
  - Reads that only supplement an answer, such as definition notes or alert drug names, end after 10 seconds and leave a slot free for other calls
  - Related scans stop at 2,000 rows (drug resolution 500). The 2,000-row bound applies to each list of 100 allele names in the frequency join. Guideline counts use bounded scans to combine direct and pair-linked records before paging. Exceeding a scan cap fails with `query_too_broad`.

Agent-friendly output:

- **Provenance:** exact deduplicated request URLs, access timestamp, returned row versions, and license and policy links. Each version uses an RFC 6901 JSON Pointer into the result and a `requestIndex` into `requestUrls`. API `v1` names the interface, not a database release.
- **Explicit outcomes:** recommendation `status`, per-gene `geneResolutions`, `incompleteMatches`, and typed error reasons with recovery text. Text that CPIC would receive is refused before any request if it contains U+0000, since CPIC would match only the part before that character.
- **Lossless text output:** `content[]` carries the complete result as JSON with one clickable link per distinct destination in each rendered block, matching `structuredContent`. `effectiveQuery`, `notices` and `page` (`total`, `nextOffset`) explain every result.

### Source attribution and clinical limitations

Data comes from the [CPIC Database](https://api.cpicpgx.org/v1/) and [ClinPGx](https://www.clinpgx.org/). The [CPIC data license](https://github.com/cpicpgx/cpic-data/blob/master/LICENSE.md) and the [ClinPGx usage policy](https://www.clinpgx.org/page/dataUsagePolicy) cover the source data; this repository's Apache-2.0 license covers its code.

The database tables can omit guideline nuances or lag behind guideline updates, so check each linked guideline before clinical use. Results apply only to their stated genes, drugs, populations and indications, and treatment decisions remain with the clinician and patient. The server stores no patient records, but genetic queries are sent to the CPIC API, and the request URLs, which contain them, appear in responses.

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http pharmacogenomics-guidelines-mcp-server https://pharmacogenomics-guidelines.caseyjhand.com/mcp
```

Queries to the hosted instance pass through its server on the way to the CPIC API. For patient data, run your own instance.

Or run it locally:

```sh
claude mcp add pharmacogenomics-guidelines-mcp-server -- npx -y @cyanheads/pharmacogenomics-guidelines-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "pharmacogenomics-guidelines-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/pharmacogenomics-guidelines-mcp-server"]
    }
  }
}
```

No API key is needed. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

`PGX_LARGE_GENE_PANELS` defaults to `true`. Set it to `false` to restore a 10-entry cap on `genotype` and `geneResults`.

| Variable | Description | Default |
|:---|:---|:---|
| `PGX_CLAMP_LIMITS` | Reduce a page limit above its cap to the cap, with a notice. Set `false` to advertise the cap as the input's `maximum` and reject a larger value instead. A client holding a cached output schema with a 100-row maximum rejects pages above 100 rows until it lists tools again. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` | HTTP bind address. | `127.0.0.1` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | MCP endpoint path. | `/mcp` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful` or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt` or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. A nonblank `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` disables reports even if you opt in.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown. It includes tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+), and network access to `https://api.cpicpgx.org`.

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/pharmacogenomics-guidelines-mcp-server.git
  cd pharmacogenomics-guidelines-mcp-server && bun install
  cp .env.example .env   # optional: adjust transport, logging, or telemetry settings
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:

  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/pharmacogenomics-guidelines-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/pharmacogenomics-guidelines-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/pharmacogenomics-guidelines-mcp-server:latest"]`. To build locally, `docker build -t pharmacogenomics-guidelines-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/mcp-server/tools/definitions` | The six tool definitions and the `allToolDefinitions` registry. |
| `src/mcp-server/tools/shared` | Paging schemas, page limits and lossless Markdown rendering. |
| `src/services/cpic` | Fixed-host CPIC requests, source record schemas, discovery, evidence and recommendation matching. |
| `skills` | The published agent skill, served over MCP via `createApp({ skills })`. |
| `tests/unit` | Service, tool contract, boundary and formatter tests. |
| `tests/integration` | Stdio server check of the published skill resource. |
| `tests/scripts` | Bundle cleaner and packaging linter selector tests. |
| `docs` | Design contract and generated directory tree. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools in `allToolDefinitions` (`src/mcp-server/tools/definitions/index.ts`), which `src/index.ts` passes to `createApp()`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
