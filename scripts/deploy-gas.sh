#!/usr/bin/env bash
# LabMana — Đẩy mã nguồn GAS và cập nhật đúng deployment hiện tại (giữ nguyên URL Web App).
# Cách dùng:
#   DEPLOYMENT_ID="AKfycb..." ./scripts/deploy-gas.sh [mo-ta-ban-build]
#   hoặc: ./scripts/deploy-gas.sh <DEPLOYMENT_ID> [mo-ta-ban-build]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

CLASP_PROJECT=""
if [[ -f "$REPO_ROOT/.clasp.json" ]]; then
  CLASP_PROJECT="$REPO_ROOT/.clasp.json"
elif [[ -f "$REPO_ROOT/GAS/.clasp.json" ]]; then
  CLASP_PROJECT="$REPO_ROOT/GAS/.clasp.json"
else
  echo "LỖI: Không tìm thấy file .clasp.json (ở gốc repo hoặc GAS/.clasp.json)." >&2
  echo "Hướng dẫn: sao chép GAS/.clasp.json.example -> .clasp.json và điền scriptId của project Apps Script." >&2
  exit 1
fi

if grep -Eq 'YOUR_APPS_SCRIPT_PROJECT_ID|<DÁN_SCRIPT_ID>|""' "$CLASP_PROJECT"; then
  echo "LỖI: scriptId trong $CLASP_PROJECT vẫn đang là giá trị mẫu hoặc rỗng." >&2
  exit 1
fi

DEP_ID="${DEPLOYMENT_ID:-${1:-}}"
if [[ -n "${DEPLOYMENT_ID:-}" ]]; then
  DESC="${1:-}"
else
  DESC="${2:-}"
fi

if [[ -z "$DEP_ID" || "$DEP_ID" == "<"* || "$DEP_ID" == *"YOUR_"* ]]; then
  echo "LỖI: Thiếu DEPLOYMENT_ID (cần có để giữ nguyên Web App URL trong js/drive.js)." >&2
  echo "Lấy ID hiện tại bằng lệnh: npx clasp deployments" >&2
  echo "Sau đó chạy: DEPLOYMENT_ID=<ID_HIỆN_TẠI> ./scripts/deploy-gas.sh \"mo-ta-build\"" >&2
  exit 1
fi

if [[ -z "$DESC" ]]; then
  DESC="LabMana $(date -u +%Y-%m-%dT%H:%M:%SZ)"
fi

if ! command -v clasp >/dev/null 2>&1; then
  echo "LỖI: Chưa cài đặt lệnh 'clasp' (npm i -g @google/clasp && clasp login)." >&2
  exit 1
fi

if [[ "$CLASP_PROJECT" == "$REPO_ROOT/GAS/.clasp.json" ]] && grep -Eq '"rootDir"\s*:\s*"\."' "$CLASP_PROJECT"; then
  cd "$REPO_ROOT/GAS"
fi

echo "==> Đang đẩy mã nguồn GAS lên Apps Script..."
clasp push --force --project "$CLASP_PROJECT"

echo "==> Đang cập nhật deployment $DEP_ID ($DESC)..."
clasp deploy --deploymentId "$DEP_ID" --description "$DESC" --project "$CLASP_PROJECT"

echo "==> Hoàn tất. Kiểm tra phiên bản đang chạy bằng action 'ping'."
