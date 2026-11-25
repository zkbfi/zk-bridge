#!/usr/bin/env bash
# Fetches the finalized checkpoint of one beacon chain from at least two independent beacon APIs and prints it only
# when every one of them agrees on the slot, the header root and both sync committee hashes (and on the genesis
# validators root and the genesis time). It reads only; it sends no transaction.
#
# The values are what DeployBridge.s.sol writes into a new light client (initialSlot, initialHeaderRoot,
# initialSyncCommitteeHash, initialNextSyncCommitteeHash). They must be fetched at deploy time: a checkpoint ages,
# and the light client starts from it (known issue 1.13: no staleness limit on the starting head).
#
# Usage:
#   script/mainnet/checkpoint.sh <ethereum|pulsechain>                       # prints the agreed checkpoint as JSON
#   script/mainnet/checkpoint.sh fill <config> <out> <ethereum.json> <pulsechain.json>
#       writes a copy of the eth-pls bridge config with the checkpoint fields filled from two agreed checkpoints:
#       chainA.lightClient (Ethereum tracks PulseChain) and chainB.observation (PulseChain's own-chain light client)
#       from the PulseChain checkpoint, chainB.lightClient (PulseChain tracks Ethereum) from the Ethereum checkpoint.
#
# Beacon APIs: ETHEREUM_BEACON_URLS and PULSECHAIN_BEACON_URLS, separated by spaces. Defaults: the public keyless
# endpoints that answered on 2026-11-25 (two for Ethereum, one for PulseChain). With fewer than two the script refuses:
# PulseChain needs a second independent beacon API before mainnet (see script/mainnet/README.md).
# A URL may carry a key in its path or query. The script never prints a URL: messages name the host only, and the
# prover's output is passed through a filter that replaces each configured URL with its host.
#
# The prover binary: ZK_BRIDGE_PROVER (default prover/target/release/zk-bridge-prover; build it with
# `cargo build --release --bin zk-bridge-prover` in prover/). It runs `zk-bridge-prover checkpoint`, which checks the
# committee branches and the genesis and spec values of each node against lc-core.
#
# Exit codes: 0 agreed, 1 the sources disagree or a source failed, 2 usage or setup error.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly ROOT
readonly PROVER="${ZK_BRIDGE_PROVER:-$ROOT/prover/target/release/zk-bridge-prover}"
readonly MIN_SOURCES=2
readonly DEFAULT_ETHEREUM="https://ethereum-beacon-api.publicnode.com https://lodestar-mainnet.chainsafe.io"
readonly DEFAULT_PULSECHAIN="https://pulsechain-beacon-api.publicnode.com"
readonly AGREED_FIELDS='[.chain, .genesisValidatorsRoot, .genesisTime, .secondsPerSlot, .initialSlot, .initialHeaderRoot, .initialSyncCommitteeHash, .initialNextSyncCommitteeHash, .nextCommitteeKnown]'

die() { echo "checkpoint: $1" >&2; exit "${2:-1}"; }
usage() { sed -n '2,30p' "${BASH_SOURCE[0]}" >&2; exit 2; }

# The host of a URL: no scheme, no path, no query, no user info.
host_of() {
  local rest="${1#*://}"
  rest="${rest%%/*}"
  rest="${rest%%\?*}"
  echo "${rest##*@}"
}

# Replaces every configured URL in standard input with its host.
redact() {
  local script="" url
  for url in "$@"; do
    script+="s|$(printf '%s' "$url" | sed 's/[|&.*^$\[\]\\]/\\&/g')|$(host_of "$url")|g;"
  done
  if [[ -z "$script" ]]; then cat; else sed -e "$script"; fi
}

checkpoint() {
  local chain="$1" urls_text
  case "$chain" in
    ethereum) urls_text="${ETHEREUM_BEACON_URLS:-$DEFAULT_ETHEREUM}" ;;
    pulsechain) urls_text="${PULSECHAIN_BEACON_URLS:-$DEFAULT_PULSECHAIN}" ;;
    *) usage ;;
  esac
  [[ -x "$PROVER" ]] || die "no prover binary at $PROVER (build it in prover/ or set ZK_BRIDGE_PROVER)" 2
  command -v jq >/dev/null || die "jq is missing" 2
  local -a urls
  read -r -a urls <<<"$urls_text"
  local -a hosts=()
  local url
  for url in "${urls[@]}"; do hosts+=("$(host_of "$url")"); done
  if (( ${#urls[@]} < MIN_SOURCES )); then
    die "$chain: ${#urls[@]} beacon API configured (${hosts[*]}); at least $MIN_SOURCES independent ones must agree" 2
  fi
  if [[ "$(printf '%s\n' "${hosts[@]}" | sort -u | wc -l | tr -d ' ')" -lt "${#hosts[@]}" ]]; then
    die "$chain: two configured beacon APIs share a host (${hosts[*]}); they are not independent" 2
  fi

  # Fix one root first: the finalized header with the lowest slot among the sources, so every source has finalized it.
  local lowest_slot="" root="" header slot i
  for i in "${!urls[@]}"; do
    header="$(curl -sS -m 30 -H 'Accept: application/json' "${urls[$i]}/eth/v1/beacon/headers/finalized" 2>&1 | redact "${urls[@]}")" \
      || die "$chain: ${hosts[$i]}: the finalized header did not load: $header"
    slot="$(jq -r '.data.header.message.slot // empty' <<<"$header" 2>/dev/null || true)"
    [[ "$slot" =~ ^[0-9]+$ ]] || die "$chain: ${hosts[$i]}: no finalized header in the answer"
    echo "checkpoint: $chain: ${hosts[$i]} finalized slot $slot" >&2
    if [[ -z "$lowest_slot" || "$slot" -lt "$lowest_slot" ]]; then
      lowest_slot="$slot"
      root="$(jq -r '.data.root' <<<"$header")"
    fi
  done
  echo "checkpoint: $chain: asking every source for the header at slot $lowest_slot, root $root" >&2

  local -a reports=()
  local report
  for i in "${!urls[@]}"; do
    if ! report="$("$PROVER" checkpoint --beacon-url "${urls[$i]}" --chain "$chain" --finalized-root "$root" 2>&1 | redact "${urls[@]}")"; then
      die "$chain: ${hosts[$i]}: zk-bridge-prover checkpoint failed: $report"
    fi
    report="$(tail -n 1 <<<"$report")"
    jq -e . >/dev/null <<<"$report" 2>&1 || die "$chain: ${hosts[$i]}: the prover printed no JSON"
    [[ "$(jq -r .nextCommitteeKnown <<<"$report")" == "true" ]] \
      || die "$chain: ${hosts[$i]}: the next sync committee is unknown (no state and no update for the period)"
    reports+=("$report")
    echo "checkpoint: $chain: ${hosts[$i]}: slot $(jq -r .initialSlot <<<"$report") header $(jq -r .initialHeaderRoot <<<"$report") source $(jq -r .source <<<"$report")" >&2
  done

  local first agreed
  first="$(jq -c "$AGREED_FIELDS" <<<"${reports[0]}")"
  for i in "${!reports[@]}"; do
    agreed="$(jq -c "$AGREED_FIELDS" <<<"${reports[$i]}")"
    if [[ "$agreed" != "$first" ]]; then
      echo "checkpoint: $chain: ${hosts[0]} says $first" >&2
      echo "checkpoint: $chain: ${hosts[$i]} says $agreed" >&2
      die "$chain: the sources disagree; nothing printed"
    fi
  done
  local sources_json
  sources_json="$(printf '%s\n' "${hosts[@]}" | jq -R . | jq -s -c .)"
  jq --argjson sources "$sources_json" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '. + {agreedBy: $sources, fetchedAt: $at}' <<<"${reports[0]}"
}

fill() {
  local config="$1" out="$2" eth="$3" pls="$4"
  [[ -f "$config" && -f "$eth" && -f "$pls" ]] || usage
  [[ "$(jq -r .chain "$eth")" == "ethereum" ]] || die "$eth is not an Ethereum checkpoint" 2
  [[ "$(jq -r .chain "$pls")" == "pulsechain" ]] || die "$pls is not a PulseChain checkpoint" 2
  local key
  for key in "$eth" "$pls"; do
    [[ "$(jq -r '.agreedBy | length' "$key")" -ge "$MIN_SOURCES" ]] || die "$key was not agreed by $MIN_SOURCES sources" 2
  done
  jq --slurpfile e "$eth" --slurpfile p "$pls" '
    def cp($c): {
      initialSlot: ($c.initialSlot | tostring),
      initialHeaderRoot: $c.initialHeaderRoot,
      initialSyncCommitteeHash: $c.initialSyncCommitteeHash,
      initialNextSyncCommitteeHash: $c.initialNextSyncCommitteeHash
    };
    .chainA.lightClient += cp($p[0])
    | .chainB.lightClient += cp($e[0])
    | .chainB.observation += cp($p[0])
  ' "$config" >"$out"
  echo "checkpoint: wrote $out (Ethereum slot $(jq -r .initialSlot "$eth"), PulseChain slot $(jq -r .initialSlot "$pls"))" >&2
}

case "${1:-}" in
  ethereum | pulsechain) checkpoint "$1" ;;
  fill) [[ $# -eq 5 ]] || usage; fill "$2" "$3" "$4" "$5" ;;
  *) usage ;;
esac
