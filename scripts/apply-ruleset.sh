#!/usr/bin/env bash
set -euo pipefail

# Idempotently apply repository settings and branch ruleset for RaiderWang/power-editor.
# Usage: bash scripts/apply-ruleset.sh [owner/repo]

REPO="${1:-RaiderWang/power-editor}"
RULESET_NAME="main-protection"

echo "==> Applying repository merge & branch deletion settings on ${REPO}..."
gh api -X PATCH "repos/${REPO}" \
  -F allow_squash_merge=true \
  -F allow_merge_commit=false \
  -F allow_rebase_merge=false \
  -F delete_branch_on_merge=true \
  >/dev/null

echo "==> Enabling Dependabot vulnerability alerts & automated security fixes..."
gh api -X PUT "repos/${REPO}/vulnerability-alerts" >/dev/null
gh api -X PUT "repos/${REPO}/automated-security-fixes" >/dev/null

PAYLOAD=$(cat <<'EOF'
{
  "name": "main-protection",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": {
      "include": ["~DEFAULT_BRANCH"],
      "exclude": []
    }
  },
  "bypass_actors": [
    {
      "actor_id": 5,
      "actor_type": "RepositoryRole",
      "bypass_mode": "pull_request"
    }
  ],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false,
        "allowed_merge_methods": ["squash"]
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": false,
        "required_status_checks": [
          { "context": "lint" },
          { "context": "test-rust" },
          { "context": "build · windows-x64" },
          { "context": "build · macos-arm64" },
          { "context": "build · linux-x64" }
        ]
      }
    }
  ]
}
EOF
)

EXISTING_ID=$(gh api "repos/${REPO}/rulesets" --jq ".[] | select(.name == \"${RULESET_NAME}\") | .id" | head -n1 || true)

if [[ -n "${EXISTING_ID}" ]]; then
  echo "==> Updating existing ruleset '${RULESET_NAME}' (id=${EXISTING_ID})..."
  gh api -X PUT "repos/${REPO}/rulesets/${EXISTING_ID}" \
    --input - <<<"${PAYLOAD}" >/dev/null
else
  echo "==> Creating ruleset '${RULESET_NAME}'..."
  gh api -X POST "repos/${REPO}/rulesets" \
    --input - <<<"${PAYLOAD}" >/dev/null
fi

echo "==> Done. Current rulesets on ${REPO}:"
gh api "repos/${REPO}/rulesets" --jq '.[] | {id, name, target, enforcement}'
