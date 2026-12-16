---
"@hevy-mcp/worker": minor
"@hevy-mcp/hevy-client": patch
"@hevy-mcp/operations": patch
"@hevy-mcp/core": patch
"hevy-mcp": patch
"@chrisdoc/hevy-cli": patch
---

Sign in to the hosted Worker with Hevy OAuth. When the Worker has a Hevy OAuth app (`HEVY_OAUTH_CLIENT_ID` and `HEVY_OAUTH_CLIENT_SECRET`), its `/authorize` page asks for consent and sends the user to hevy.com instead of asking for a Hevy API key. The Worker exchanges Hevy's code at `/oauth/callback`, keeps the Hevy tokens encrypted in the grant, expires MCP access tokens just before the Hevy token, and rotates the Hevy tokens when the client refreshes. Existing API-key grants and direct API-key bearer requests keep working. The Hevy client can now authenticate with an OAuth access token (`createHevyClient({ accessToken })`), sent as `Authorization: Bearer`.
