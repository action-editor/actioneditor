#!/bin/bash
# Deploy (or update) the ec-model-links Lambda from AWS CloudShell, in us-east-1.
# First time: the ec-model-links IAM role (s3:GetObject on ec-models-*-<acct>/models/*,
# plus AWSLambdaBasicExecutionRole) and the eight ec-models-<region>-<acct> buckets exist.
#
#   bash deploy.sh                        # create or update code, certificates and settings
#   PRODUCT_CODES=abc123 bash deploy.sh   # once the Marketplace listing has its product code
set -euo pipefail
cd "$(dirname "$0")"
ACCT="$(aws sts get-caller-identity --query Account --output text)"
REGIONS="us-east-1 us-east-2 us-west-2 eu-west-2 eu-central-1 ap-northeast-1 ap-southeast-2 ap-south-1"
# AWS's RSA certificates for the identity document's base64 signature, from the EC2 User Guide.
curl -sf https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/regions-certs.md | python3 fetch-certs.py > certs.json
buckets="{"
for r in $REGIONS; do buckets+="\"$r\":\"ec-models-$r-$ACCT\","; done
buckets="${buckets%,}}"
env_json="$(python3 -c 'import json,sys; print(json.dumps({"Variables": {"BUCKETS": sys.argv[1], "TEST_ACCOUNTS": sys.argv[2], "PRODUCT_CODES": sys.argv[3], "LINK_SECONDS": "21600"}}))' "$buckets" "${TEST_ACCOUNTS-$ACCT}" "${PRODUCT_CODES:-}")"
rm -f model-links.zip && zip -q model-links.zip handler.mjs certs.json
if aws lambda get-function --function-name ec-model-links >/dev/null 2>&1; then
	aws lambda update-function-code --function-name ec-model-links --zip-file fileb://model-links.zip >/dev/null
	aws lambda wait function-updated-v2 --function-name ec-model-links
	aws lambda update-function-configuration --function-name ec-model-links --environment "$env_json" >/dev/null
else
	aws lambda create-function --function-name ec-model-links --runtime nodejs22.x --handler handler.handler \
		--role "arn:aws:iam::$ACCT:role/ec-model-links" --zip-file fileb://model-links.zip \
		--timeout 15 --memory-size 256 --environment "$env_json" >/dev/null
	aws lambda wait function-active-v2 --function-name ec-model-links
	aws lambda create-function-url-config --function-name ec-model-links --auth-type NONE >/dev/null
	aws lambda add-permission --function-name ec-model-links --statement-id public-url \
		--action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE >/dev/null
	aws lambda add-permission --function-name ec-model-links --statement-id public-invoke \
		--action lambda:InvokeFunction --principal '*' --invoked-via-function-url >/dev/null
fi
aws lambda wait function-updated-v2 --function-name ec-model-links
echo "ec-model-links: $(aws lambda get-function-url-config --function-name ec-model-links --query FunctionUrl --output text)"
