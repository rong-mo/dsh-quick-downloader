#!/bin/bash
# Publish dsh-quick-downloader v1.0.0 to GitHub.
# Usage: GH_PAT=<token with repo scope> ./publish-github.sh
set -euo pipefail
cd "$(dirname "$0")"
: "${GH_PAT:?set GH_PAT to a valid personal access token with repo scope}"
OWNER=rong-mo
REPO=dsh-quick-downloader

echo "== 1/3 verify token =="
curl -sf -H "Authorization: Bearer $GH_PAT" https://api.github.com/user >/dev/null || {
  echo "token rejected (401): it is expired or revoked; create a new one"; exit 1; }

echo "== 2/3 create repository if missing =="
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $GH_PAT" "https://api.github.com/repos/$OWNER/$REPO")
if [ "$code" = "404" ]; then
  curl -sf -X POST -H "Authorization: Bearer $GH_PAT" -H "Accept: application/vnd.github+json" \
    https://api.github.com/user/repos \
    -d "{\"name\":\"$REPO\",\"description\":\"High-speed multi-connection downloader for DeepSeek Harness; downloads whole folders and repositories too.\",\"private\":false}" >/dev/null
  echo "created $OWNER/$REPO"
else
  echo "repository exists ($code)"
fi

echo "== 3/3 push =="
git remote remove origin 2>/dev/null || true
git remote add origin "https://$OWNER:$GH_PAT@github.com/$OWNER/$REPO.git"
git push -u origin HEAD:main --force
echo "done: https://github.com/$OWNER/$REPO"
