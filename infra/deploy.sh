#!/usr/bin/env bash
# Deploys the Purchase Request Service to Floci (owner: Youssef Ghazy).
#   npm run deploy        (from the procureflow-requests-service folder)
# Needs: procureflow-shared cloned next to this folder, and its setup-shared.sh already run.
source "$(dirname "$0")/../../procureflow-shared/infra/common.sh"
cd "$(dirname "$0")/.."
FN=requests-service

say "S3 bucket procureflow-quotes (private)"
aws s3 mb s3://procureflow-quotes >/dev/null 2>&1 || true
aws s3api put-public-access-block --bucket procureflow-quotes --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true >/dev/null 2>&1 || true
aws s3api put-bucket-encryption --bucket procureflow-quotes --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}' >/dev/null 2>&1 || true
aws s3api put-bucket-cors --bucket procureflow-quotes --cors-configuration \
  "{\"CORSRules\":[{\"AllowedOrigins\":[\"$WEB_ORIGIN\"],\"AllowedMethods\":[\"POST\",\"GET\"],\"AllowedHeaders\":[\"*\"],\"MaxAgeSeconds\":600}]}" >/dev/null 2>&1 || true
ok "procureflow-quotes: public access blocked, SSE-S3, CORS for the website only"

say "DynamoDB table fx-rate-cache (TTL)"
aws dynamodb create-table --table-name fx-rate-cache \
  --attribute-definitions AttributeName=currency,AttributeType=S --key-schema AttributeName=currency,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST >/dev/null 2>&1 || true
aws dynamodb update-time-to-live --table-name fx-rate-cache \
  --time-to-live-specification Enabled=true,AttributeName=ttl >/dev/null 2>&1 || true
ok "fx-rate-cache"

say "Lambda $FN"
npm run zip --silent >/dev/null
ensure_lambda_role "$FN-role" infra/policy.json
deploy_lambda "$FN" lambda.zip "$FN-role" \
  "$(common_env "$FN" procureflow/requests/db),FX_TABLE=fx-rate-cache,QUOTES_BUCKET=procureflow-quotes,S3_PUBLIC_ENDPOINT=$FLOCI_URL"
register_routes "$FN" infra/routes.txt

say "Monitoring"
metric_filter "/aws/lambda/$FN" Forbidden403 HTTP_403
metric_filter "/aws/lambda/$FN" FxApiUnavailable FX_API_UNAVAILABLE
metric_filter "/aws/lambda/$FN" QuoteFileRejected QUOTE_FILE_SIGNATURE_MISMATCH
alarm procureflow-requests-403 Forbidden403 10

echo; echo "Purchase Request Service deployed: $(api_url)/api/requests/health"
