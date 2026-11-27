# Creator Auto Budget reliability — 2026-11-27

## Preserve financial authority

- Never replay a TikTok POST to repair a LINE notification or a lost control-plane response.
- Keep budgets, ROI, ceilings, operator ON/OFF settings, and campaign bindings unchanged during maintenance.
- `OUTCOME_UNKNOWN` stays fenced. In particular Myushop4 operation `8841611d-cd8c-4169-9015-20585c32c027` was still UNKNOWN with an operator-stopped session at this audit; this release does not recover it.
- Bubpa's audited historical quarantine and exact successor-campaign restriction remain in force. Follow `BUBPA_RECOVERY_RUNBOOK.md`; never roll back to a pre-quarantine binary.

## Separate the three outcomes

1. PostgreSQL writer records whether TikTok was called and whether exact readback verified the target.
2. `creator_budget_terminal_handoffs` durably records the exact terminal result for Render. INTENT commits before requesting a lease; terminal result and PENDING handoff commit together. The independent worker retries only `/finish` or `/cancel-not-sent`, never TikTok.
3. Render owns notification claims, immutable retry keys, bounded send windows, and LINE acceptance. Acceptance does not prove delivery or reading on the phone.

New NOT_SENT cancellations persist immutable operation/revision/scope tombstones, including when acquisition acknowledgement was lost. Delayed acquisition cannot resurrect that operation. Existing UNKNOWN/APPLIED/quarantined results cannot be cancelled.

## Diagnose notifications

- Authorized operators can read `GET /automation/budget/line-health`; the backend calls the fixed private Render health endpoint using the existing isolated bridge key.
- Health includes quota, worker completion, per-scope recipient readiness and aggregate delivery counts, never tokens, recipient IDs or message bodies.
- Audit at 2026-11-27 12:30 UTC: LINE quota was EXHAUSTED, usage 300 / limit 300; all nine scoped recipients were configured. Historical UNCONFIRMED items are not automatically requeued.
- Monthly quota failures defer new durable notices until a newer capacity check succeeds. Rate/transport/provider outages use bounded durable retries with the same recipient, payload and retry key. Expired notices are not refreshed into new success messages.
- A LINE quota failure does not itself turn off financial Auto. Investigate active-campaign evidence and exact financial fences separately.

## Rollout and verification

- Deploy Render first (additive tables and cancellation/health endpoints), then API, then web.
- Avoid deploying while any writer is PROCESSING. Keep only the normal production runtime running; maintenance scripts must not initialize a second runtime or financial timer.
- Continuous scopes check every 60 seconds at deterministic 0–16 second offsets; each service retains its existing in-flight guard.
- Post-deploy: verify health authentication, current quota and worker completion, handoff schema/queue, existing UNKNOWN and quarantine preservation, and natural scheduled checks. Do not force a real budget change merely to test notifications.

## Remaining operator-reviewed work

- Restore LINE message capacity through the OA account; package changes require owner choice.
- Review old UNKNOWN operations individually before any recovery. Do not infer old success from a current budget or send an old provider request again.
- Persistent room-following is for the authorized campaign. A missing/disabled campaign or a different newly created campaign is not new write authority.
