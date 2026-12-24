#!/usr/bin/env bash
set -euo pipefail

# Validate the optional mode before creating any artifacts.
if [[ $# -lt 1 || $# -gt 2 || -z "$1" ]]; then
  printf 'Usage: capture-report-typescript-v5.sh <fresh-report-directory> [--diagnostics]\n' >&2
  exit 2
fi
if [[ $# -eq 2 && "$2" != --diagnostics ]]; then
  printf 'Expected the literal optional argument --diagnostics.\n' >&2
  exit 2
fi
scan_args=(--format json)
if [[ $# -eq 2 ]]; then
  scan_args+=("--diagnostics")
fi

# The caller supplies a fresh output path outside the scanned project.
report_dir="$1"
mkdir -- "$report_dir"
report_dir="$(cd -- "$report_dir" && pwd -P)"
evidence="$report_dir/depvitals-typescript-evidence.json"

set +e
./node_modules/.bin/depvitals-collect-typescript . --output "$evidence" \
  > "$report_dir/depvitals-report.json" \
  2> "$report_dir/depvitals-diagnostics.txt"
scan_status=$?
if [[ $scan_status -eq 0 ]]; then
  ./node_modules/.bin/depvitals "${scan_args[@]}" --typescript-evidence "$evidence" \
    > "$report_dir/depvitals-report.json" \
    2> "$report_dir/depvitals-diagnostics.txt"
  scan_status=$?
fi
set -e
printf '%s\n' "$scan_status" > "$report_dir/depvitals-status.txt"
