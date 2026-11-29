# Allmars77 onboarding — 2026-11-30 (Asia/Bangkok)

## Owner-confirmed scope

- Creator: `allmars77`; TikTok Account ID supplied by the owner: `7195067210283515905`.
- Advertiser: `7677883232544768020`, API name `Allmars77`, THB / Asia/Bangkok.
- Exact enabled no-Shop LIVE GMV Max campaign observed: `1883212866504753` (`campaign_1795974212074`). Initial observed budget THB 300; preserve budget, ROI and schedule during onboarding.
- BC_AUTH_TT identity `77c3a034-7cf2-4816-8ad3-691e301aa1b7`, authorized BC `7627179356976201745`. `/identity/info/` confirmed the exact identity/type/BC and username `allmars77`; it omitted the numeric TikTok Account ID. Do not claim the API independently returned that numeric ID.
- Owner confirmed THB 3,000 creator daily ceiling and existing private Whale Buddy Ads chat. Apply the same amount as the campaign cap; never copy another creator's cap.
- Normal strategy remains threshold 80%, increase 20%, ceil to whole THB, bounded by creator/day and campaign ceilings.

## Safe deployment

- The old registry limit is eight extras. Never append the ninth extra before a compatible runtime is deployed with the change. Stage the exact old arrays plus this one new binding with no changes to existing entries, and deploy compatible code/config together.
- New runtime supports ten staggered checks at 0–18 second offsets, preserving each scope's 60-second cadence and existing in-flight guards.
- Additive health migration accepts only exact published 7/8/9-scope constraints and upgrades them to ten-scope v4. Handoff migration accepts only the exact published nine-scope guard and Bubpa-only cancellation constraint; the real PostgreSQL cross-column constraint name is `creator_budget_terminal_handoffs_check`.
- LINE health accepts the exact original nine plus optional Allmars77 for rolling compatibility. This is diagnostic metadata, never financial authority.
- Deploy the compatible API/config first; Allmars has no authorization session yet. Then deploy the Render scope and two opt-in flags; the dedicated initial-cap seed inserts only a missing Allmars policy and never overwrites edited caps or old scopes. Publish web controls afterward.
- Do not blindly roll back to a binary with the old registry limit or health catalog checks after migration. Prefer a compatible roll-forward; preserve all financial UNKNOWN records and the exact Bubpa quarantine.

## Activation and verification

- Actual Auto ARM additionally requires the owner's truthful confirmation that TikTok native Auto Budget is off and no other system writes concurrently. Never invent those attestations from a provider UNKNOWN state.
- Use the existing authenticated route/UI or an explicitly authorized, narrowly scoped administrative service action with real active-operator/allowlist checks and durable fresh campaign/budget/cap/LIVE proof. Never forge JWTs, insert sessions by raw SQL, or initialize a second financial runtime.
- Record authorization only for this exact campaign with existing auto-detect, exhausted-budget recovery and cross-room persistence semantics. Initial ARM itself must not send a TikTok budget write; the normal worker applies the strategy when eligible.
- Recheck actual LINE quota before promising delivery. Read at 2026-11-30 00:54 Asia/Bangkok: EXHAUSTED, 300 / 300. Recipient configuration can be ready while push delivery is blocked by quota. Never replay ended historical notices to test.
- Verify real policy cap 300,000 satang, exact metadata/binding, independent session/writer tables, all existing creators preserved, private health authentication, normal worker checks and notification acceptance when quota becomes available.
