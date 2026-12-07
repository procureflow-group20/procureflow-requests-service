# Purchase Request Service — owner: Youssef Ghazy (236220)

Part of **ProcureFlow** (Group 20). Employees create purchase requests with 1–3 vendor quotes, upload the quote files,
follow their requests, answer questions from the manager or finance, resubmit, edit or cancel.

| Function | Endpoints |
|---|---|
| F1 Submit a request (quotes converted to EGP, selected quote = total) | `POST /api/requests`, `GET /api/requests/fx-rate?currency=` |
| F2 Track own requests (list, search, detail, history, decision) | `GET /api/requests`, `GET /api/requests/{id}` |
| F3 Respond and resubmit | `POST /api/requests/{id}/messages`, `POST /api/requests/{id}/resubmit` |
| Other: edit, cancel, quote files | `PUT /api/requests/{id}`, `DELETE /api/requests/{id}`, `POST /api/requests/{id}/quotes/{quoteId}/upload`, `GET /api/requests/{id}/quotes/{quoteId}/file` |

**AWS services used by this component:** Lambda (`requests-service`), S3 (`procureflow-quotes`, private, presigned
POST/GET), DynamoDB (`fx-rate-cache` with TTL), EventBridge (publishes `RequestSubmitted`, `InfoAnswered`,
`RequestCancelled`), Secrets Manager (`procureflow/requests/db`), IAM role `requests-service-role`, CloudWatch
(log group, `Forbidden403`, `FxApiUnavailable`, `QuoteFileRejected` metric filters, 403 alarm).
**External API:** ExchangeRate-API (`src/fx.js`).

**Security in this service:** EMPLOYEE role on every route; requester and department taken from the JWT; ownership
check on every request (403); edit only while `PENDING_MANAGER` or `NEEDS_INFO` for the employee (409); server-side
validation of every field; totals recalculated on the server; quote files only PDF/PNG/JPEG ≤ 5 MB with a
file-signature check before any download link; database role `requests_svc` cannot set amounts or approve.

```
src/app.js     routes + business rules        src/fx.js     exchange-rate API + DynamoDB cache
src/files.js   S3 presigned upload/download   lambda.js     Lambda entry point
infra/deploy.sh  bucket, table, IAM, Lambda, routes, alarms on Floci  (npm run deploy)
```
Local run: `cp .env.example .env && npm install && npm run dev` (port 3001).
