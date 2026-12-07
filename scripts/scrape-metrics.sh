#!/bin/bash

scrape_metrics() {
  local -a trust=()
  local timeout="${METRICS_SCRAPE_TIMEOUT-1}"
  if [[ ! "$timeout" =~ ^[1-9][0-9]?$ ]] || (( timeout > 60 )); then
    echo 'observe: METRICS_SCRAPE_TIMEOUT must be an integer from 1 to 60' >&2
    return 2
  fi
  if [ -n "${METRICS_CA_BUNDLE:-}" ]; then
    trust=(--cacert "$METRICS_CA_BUNDLE")
  fi
  if ! curl --disable --fail --silent --show-error --max-time "$timeout" "${trust[@]}" \
    -H "X-Scrape-Token: $2" "$1"; then
    echo 'observe: metrics scrape failed; check connectivity, HTTP status and TLS trust' >&2
    return 1
  fi
}
