# Product GMV Max: web connection pilot (read only)

The report site's backend is this repository; the frontend is gmv-max-report-web. This is separate from the LIVE budget guard. No database migration, ad mutation, background polling, Grok account connection or report-sync setting change is part of this slice.

- On an isolated preview, set `ADS_INTEGRATION_READINESS_ENABLED=true` on the API only. Mounts GET `/ads/integration-readiness/shop?advertiserId=…&storeId=…` and `/ads/integration-readiness/mcp`. Both revalidate the website session, require admin and return no-store. The browser reads only normalized statuses via its existing authenticated API client.
- The Shop check calls the existing GMV Max store listing with the selected advertiser's existing Marketing API credential. A match must be unique and identify the same ad account as the primary, with a Business Center ID. A catalog row or a successful read is not a launch permission.
- The MCP check uses a separate approved MCP discovery bearer via server secret `TIKTOK_MCP_DISCOVERY_ACCESS_TOKEN`. Without it, shows not configured. Use the approved TikTok MCP authorization flow and the narrowest access available, for a dedicated pilot. Do not use an existing Marketing token, send credentials through chat, add them to the website bundle, or save them in Git. Discovery checks only `tools/list`; tool visibility does not imply permission for any account. This diagnostic expects the 2026-07-28 transport; live OAuth/transport compatibility remains an acceptance check. It does not implement token onboarding/refresh.
- Preview acceptance: verify disabled by default, viewer cannot call, exact shop + advertiser versus an incorrect pair, MCP missing/denied/configured. Do not reuse production database/write permissions for preview. Keep write/automation off. Check actual Product GMV Max tool visibility separately from Shop/Ad Account authorization.
- Next slice: add a tenant-bound draft queue. Site backend is the only TikTok writer after human confirmation. Before any real launch, confirm exact Product IDs, primary ad account, active overlaps and provider create scopes. Store an operation before dispatch, reconcile indeterminate outcomes, never retry creation blindly. Grok should only call a separate draft-only WB MCP tool with scoped auth, not hold broad TikTok write credentials.

## Official sources

- [TikTok MCP authorization](https://business-api.tiktok.com/portal/docs/mcp-authorization/v1.3)
- [TikTok MCP endpoint and discovery modes](https://business-api.tiktok.com/portal/docs/how-to-connect-chatgpt-to-tiktok-for-business-mcp-server/v1.3)
- [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- [TikTok Product GMV Max campaign creation](https://business-api.tiktok.com/portal/docs/create-a-gmv-max-campaign/v1.3)
- [Grok Bot MCP support](https://docs.grok.com/grok-bot/mcp)
