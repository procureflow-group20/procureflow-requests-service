
ProcureFlow stress test - GET /api/requests (Floci on a laptop)

| Target req/s | Achieved req/s | Failed % | Median ms | p95 ms | Max ms |
|---|---|---|---|---|---|
| 5 | 5.0 | 0.0 | 75 | 82 | 470 |
| 10 | 10.0 | 0.0 | 73 | 142 | 4975 |
| 20 | 20.0 | 0.0 | 72 | 82 | 2730 |
| 30 | 30.0 | 1.0 | 75 | 102 | 9138 |
| 40 | 40.0 | 12.2 | 72 | 202 | 11567 |
| 60 | 60.0 | 17.2 | 71 | 130 | 15283 |
| 80 | 80.0 | 31.8 | 69 | 116 | 16801 |

Highest level with < 1% errors and p95 < 2 s: 20 req/s
