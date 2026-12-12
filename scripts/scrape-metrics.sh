#!/bin/bash

scrape_metrics() {
  local -a trust=()
  local LC_ALL=C
  local label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
  local endpoint="^https://$label(\\.$label)*(:[0-9]{1,5})?/metrics$"
  if [[ ! "$1" =~ $endpoint || "$2" == *[[:cntrl:]]* ]]; then
    echo 'observe: invalid metrics origin or token' >&2
    return 2
  fi
  local timeout="${METRICS_SCRAPE_TIMEOUT-1}"
  if [[ ! "$timeout" =~ ^[1-9][0-9]?$ ]] || (( timeout > 60 )); then
    echo 'observe: METRICS_SCRAPE_TIMEOUT must be an integer from 1 to 60' >&2
    return 2
  fi
  if [ -n "${METRICS_CA_BUNDLE:-}" ]; then
    trust=(--cacert "$METRICS_CA_BUNDLE")
  fi
  # Connect locally even when the public name points elsewhere. Keep the
  # configured hostname for TLS and Host, and never follow redirects.
  if ! curl --disable --fail --silent --show-error --max-time "$timeout" "${trust[@]}" \
    --noproxy '*' --connect-to '::127.0.0.1:' --header @- "$1" <<< "X-Scrape-Token: $2"; then
    echo 'observe: metrics scrape failed; check connectivity, HTTP status and TLS trust' >&2
    return 1
  fi
}
