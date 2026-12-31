# Adaptive Agent Governor: offline benchmark

Run from the repository root with installed project dependencies and Node 24+:

```sh
node --import tsx benchmarks/governor-benchmark.ts
node --import tsx benchmarks/governor-benchmark.ts --json
```

No network, host service, model, or API key is required. Each workload replays the same calls, outputs and turn boundaries against three variants: no governor; the unchanged v1 `LoopGovernor`, `FactDistiller` and `CapabilityPruner` in a fresh database; and active v2 `ExecutionGovernor` in a fresh database, with the judge off. The v1 adapter exercises the original components, not a historical daemon binary. Explicit v2 context analysis is a **component probe**; generated text is not necessarily attached by the host. A separate discovery probe exercises real `CapabilityDiscoveryEngine.search()`.

## Runtime replay

Example run, Node v24.22.3. Time is the median of five in-process passes after one warm-up per row, with variant order rotated. It includes input iteration, payload estimation, applicable component calls and result aggregation; it excludes fixture generation, database initialization/close, compact discovery and external tool calls. Timing varies by machine and load.

| Fixture | Replayed calls per variant | First loop signal, v1 / v2 | Example replay ms, no governor / v1 / v2 |
| --- | ---: | --- | ---: |
| Simple productive turn | 8 | — / — | 0.030 / 0.517 / 0.984 |
| Complex productive turn | 28 | — / — | 0.055 / 1.317 / 2.490 |
| Edit churn | 26 | 20 / 4 | 0.032 / 1.482 / 3.308 |
| Read/shell retries | 12 | — / 4 | 0.019 / 0.968 / 1.846 |
| Discovery and experience, 8 sessions × 4 turns | 228 | — / — | 2.540 / 14.291 / 31.839 |

- No-governor emitted no signals. Neither implementation signaled a non-stuck turn in these fixtures; this is not a population-wide false-positive rate.
- Both proposed six restrictions on the multi-session fixture. These were **proposals**, not applied restrictions or savings. V1 retained the linked fact and one false fact after an unrelated success; v2 retained the linked fact only. This is a known-label fixture, not a production accuracy rate.
- V2 flagged 25, 11 and 168 duplicate payloads on edit churn, shell retries and the multi-session fixture respectively. Nothing was suppressed. On those same fixtures the benchmark estimated 966, 452 and 5,880 tokens of generated runtime text from the v2 loop and context probes, not verified host overhead or billed usage.
- If a caller stopped immediately at the first loop signal, v1's edit signal precedes six identical failing retries (90 estimated output tokens); v2's signals precede 22 edit retries (330) and eight shell retries (120). This is an upper-bound counterfactual on labeled fixtures. Every retry was still replayed. Do not subtract these values from measured or billed use.

## Actual compact discovery output

A separate v2 probe registers 12 local fixture capabilities. It holds the query constant and explicitly applies a restriction to one capability; replay proposals are not applied automatically. Sizes are measured from serialized compact results, not full tool schemas.

| Search configuration | Returned hits | Observed UTF-8 bytes | Estimated tokens |
| --- | ---: | ---: | ---: |
| No governor, broad query | 12 | 5,845 | 2,049 |
| V2, no restriction or context-only restriction | 12 | 5,845 | 2,049 |
| V2, manually applied discovery exclusion | 11 | 5,382 | 1,878 |
| Explicit server scope, with or without the exclusion | 1 | 529 | 188 |

This broad fixture returned 463 fewer serialized bytes after the manual discovery exclusion. The estimated 171-token difference is not a billable saving. Search ranking, limits, repeated queries and quality tradeoffs can change this result. No historical v1 compact search measurement is reported.

## Not measured

Token estimates use the repository's structural heuristic, not a model tokenizer. No paid judge, real agent or Antigravity host, model usage, task success, end-to-end latency, or actual token/credit savings were measured. TokenEconomizer is not measured: no compatible runner on the same fixtures was verified. The benchmark reports no synthetic TokenEconomizer comparison row.
