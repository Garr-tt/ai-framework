# AI Framework Examples

Every example below runs **100% offline** using free local SQLite storage (`local-vector` or `local-code-graph`), with zero hosted databases or API keys required.

| Example | Use Case | Backend | Data Source | License | One-Command Run |
|---|---|---|---|---|---|
| `codebase-intelligence` | Code search, symbol lookup & call-graph analysis | `local-code-graph` | AI Framework `src/` TypeScript codebase | MIT | `npm run example:codebase` |
| `legal-constitution` | Public legal & constitutional Q&A | `local-vector` | U.S. Constitution & Bill of Rights (National Archives) | Public Domain (17 U.S.C. § 105) | `npm run example:legal` |
| `product-support-faq` | Enterprise SaaS support & integration FAQ | `local-vector` | Self-authored FDE support knowledge base | MIT | `npm run example:support` |
| `research-papers` | AI/RAG research paper discovery | `local-vector` | arXiv bibliographic metadata & concise summaries | CC0 1.0 Public Domain Dedication | `npm run example:research` |
| `devops-runbooks` | SRE incident triage with `AgentHarness` | `local-vector` + Harness | Self-authored Kubernetes/Postgres/TLS runbooks | MIT | `npm run example:runbooks` |
| `culinary-recipes` | Culinary & pantry recipe Q&A | `local-vector` | *The Boston Cooking-School Cook Book* (1896) | Public Domain | `npm run example:recipes` |

Pass a custom question after `--` to query any example interactively:

```bash
npm run example:legal -- "What powers are reserved to the States?"
npm run example:runbooks -- "How do I fix PostgreSQL connection pool exhaustion?"
```
