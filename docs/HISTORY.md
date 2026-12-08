# Where the development history went

On 2026-12-07 the planning notes, design specs of finished work and dated run reports were removed from `main`, so that
`main` holds what describes and runs the system as it is. Nothing was deleted from history.

- Tag `archive/dev-history-2026-12-07` and branch `legacy/dev-history` keep the repository exactly as it was before.
- A reference written `archive/dev-history-2026-12-07:<path>` names a file at that tag:
  `git show archive/dev-history-2026-12-07:<path>`, or on GitHub
  `https://github.com/zkbfi/zk-bridge/blob/archive/dev-history-2026-12-07/<path>`.

What moved:

- `docs/superpowers/plans/` and most of `docs/superpowers/specs/`: build plans and the designs of finished work.
- Dated reports and run logs: the GPU trial of 2026-11-01, the off-chain red team of 2026-10-29, the local attack report,
  the testnet redeploy runbooks of 2026-11 and 2026-12-05, the mainnet dry run of 2026-11, the light-client layout helper
  brief, and the reviews of the zkBridge paper and the PulseChain AMB.

What stayed, in `docs/decisions/`, because the audit documents cite them: the forgery bound design and its decision
(2026-11-25, 2026-12-04), the outflow cap and fork/seal options (2026-11-22), and the mainnet readiness plan (2026-11-10).

The specification imported in the first commit is "proposal v0"; it is in history only.
