# Product analytics and exports

Analytics features use the shared metric catalog and warehouse adapters. The runtime can be Cloudflare-native for supported query workloads. Client-specific external SQL dialects and model providers follow their own integration contracts. See the [matrix conventions](README.md).

## Exploration, dashboards, and analyst tools

| ID | Capability | Cloudflare feasibility | Prerequisites | Complexity | Size | Start → modify → finish | Frontend | Workers | Stores, flows, and schema |
|---|---|---|---|---:|---|---|---|---|---|
| A01 | Metric Explorer with reusable metrics and dimensions | B — typed query planning plus charts | D16 D15 P24 | 4 | L | Prototype → MVP → Production | Admin | API, JOB | CAT metric config → WH grouped query → REPORT series |
| A02 | Fact Table Explorer | B — field/predicate selection from governed fact schemas | D12 D13 P24 | 4 | L | Prototype → MVP → Production | Admin | API, JOB | CAT fact schemas → WH scoped columns and aggregate results |
| A03 | Data Source Explorer and raw table preview | B — source capability and sampling with tenant restrictions | D12 P03 P24 | 4 | L | Prototype → MVP → Production | Admin | API, JOB, INT | CAT schema cache → WH bounded previews and result metadata |
| A04 | Custom SQL Explorer and saved queries | B — enforce read-only scope, dialect and query quotas per adapter | D13 D28 P03 | 5 | XL | PoC → Prototype → Production | Admin | API, JOB, INT | CAT saved SQL and permissions → WH bounded query → temporary results |
| A05 | Saved explorations, custom charts and visualizations | B — typed chart and drill-down settings | A01 A02 P24 | 3 | M | Prototype → MVP → Production | Admin | API, JOB | CAT chart/series definitions and filters → REPORT data |
| A06 | Interactive funnel builder, breakdowns and drop-off | B — typed sequence logic and interactive charts | D21 D15 A05 | 4 | L | Prototype → MVP → Production | Admin | API, JOB | WH event stream → ordered funnel and step summaries → REPORT |
| A07 | User journeys and paths before/after events | B — warehouse path/window queries, bounded volumes and display | D05 D10 A05 | 5 | XL | PoC → Prototype → Production | Admin | API, JOB | WH session/unit event sequences → REPORT path graph and frequencies |
| A08 | Private and scheduled analytics dashboards | B — saved blocks, queries, filters and job reuse | A05 E02 P03 | 4 | L | Prototype → MVP → Production | Admin | API, JOB | CAT dashboard owner, layout, saved queries and schedule → REPORT cached results |
| A09 | Shared analytics dashboards with links and access rules | B — dashboard grants and Share workflow | A08 E18 | 3 | M | Prototype → MVP → Production | Admin | API | CAT dashboard share grants, expiry and viewer scope → REPORT |
| A10 | Conversational AI Data Analyst and chart creation | B — Workers AI can support equivalent workflow with constrained query execution | A04 A05 P03 I35 | 5 | XL | PoC → Prototype → Production | Admin | AI, API, JOB | CAT conversation + authorized schema → model plan → WH query → saved chart |
| A11 | SQL visibility, CSV and Jupyter notebook exports | B — generate downloadable files. Notebook execution belongs to the customer's runtime. | E18 A04 | 3 | M | Prototype → MVP → Production | Admin | API, JOB | REPORT query manifest/results → R2 CSV or ipynb artefacts |
| A12 | Analytics explorations through REST or MCP | B — expose common query contracts to authorized tools | A01 A04 P06 I33 | 4 | L | Prototype → MVP → Production | — | API, JOB, AI | CAT API/MCP scopes → job plan and REPORT result cursor |

[GrowthBook Product Analytics](https://www.growthbook.io/products/product-analytics) · [GrowthBook Cloud and self-hosted capability matrix](https://www.growthbook.io/pricing) · [GrowthBook API families](https://docs.growthbook.io/api/introduction) · [GrowthBook product updates](https://www.growthbook.io/product-updates) · [Basin SQL limits](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) · [Workers AI](https://developers.cloudflare.com/workers-ai/)
