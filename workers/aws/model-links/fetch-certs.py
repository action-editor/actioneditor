#!/usr/bin/env python3
"""certs.json for aws/model-links: AWS's RSA certificate per Region for the instance
identity document's base64 signature, read from the EC2 User Guide page
"AWS public certificates for instance identity document signatures":

    curl -sf https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/regions-certs.md | python3 fetch-certs.py > certs.json

Every certificate is parsed with openssl before it is written.
"""
import json, re, subprocess, sys, textwrap

md = sys.stdin.read()
out = {}
for sec in re.split(r"\n## ", md)[1:]:
    m = re.match(r".*?[—-]\s*([a-z]{2}(?:-gov)?-[a-z]+-\d)\s*\n", sec)
    if not m:
        continue
    region = m.group(1)
    rsa = re.search(r"#### \[ RSA \]\s*\n(.*?)(?=\n#### |\Z)", sec, re.S)
    if not rsa:
        continue
    body = re.sub(r"-----(BEGIN|END) CERTIFICATE-----", "", rsa.group(1))
    b64 = "".join(line.strip() for line in body.splitlines() if re.fullmatch(r"[A-Za-z0-9+/=]+", line.strip()))
    pem = "-----BEGIN CERTIFICATE-----\n" + "\n".join(textwrap.wrap(b64, 64)) + "\n-----END CERTIFICATE-----\n"
    check = subprocess.run(["openssl", "x509", "-noout", "-subject"], input=pem.encode(), capture_output=True)
    if check.returncode != 0:
        sys.exit(f"{region}: the RSA certificate does not parse")
    out[region] = pem
if len(out) < 8:
    sys.exit(f"only {len(out)} Regions found; the page layout may have changed")
json.dump(out, sys.stdout, indent=1, sort_keys=True)
print(file=sys.stderr, end=f"{len(out)} Regions: {', '.join(sorted(out))}\n")
