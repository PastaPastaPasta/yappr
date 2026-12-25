#!/usr/bin/env bash
# Fetch the expectations recorded by the deploy that yap.pr is serving now.
# Read-only; needs an authenticated gh. Usage: download-expectations.sh [output.json]
set -euo pipefail
repo=${GITHUB_REPOSITORY:-dashpay/yappr}
output=${1:-monitoring-expectations.json}
# Never leave an earlier deploy's expectations behind a failed download.
rm -f "$output"

# A Pages deployment can succeed even if a later workflow step fails or the
# run is cancelled, so use deployment status, not run status.
run_id=
deployment_ids=$(gh api "repos/$repo/deployments?environment=github-pages&per_page=30" --jq '.[].id')
for deployment_id in $deployment_ids; do
  log_url=$(gh api "repos/$repo/deployments/$deployment_id/statuses" --jq '[.[] | select(.state == "success")][0].log_url // empty')
  if [[ "$log_url" =~ /actions/runs/([0-9]+) ]]; then
    run_id="${BASH_REMATCH[1]}"
    break
  fi
done
if [[ -z "$run_id" ]]; then
  echo "No successful github-pages deployment found in $repo" >&2
  exit 1
fi

directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
gh run download "$run_id" --repo "$repo" --name monitoring-expectations --dir "$directory"
mv "$directory/monitoring-expectations.json" "$output"
echo "Expectations of deploy run $run_id saved to $output"
