---
"@hevy-mcp/hevy-client": patch
"@hevy-mcp/operations": patch
"@hevy-mcp/core": patch
"hevy-mcp": patch
"@hevy-mcp/worker": patch
"@chrisdoc/hevy-cli": patch
---

Refresh the Hevy OpenAPI specification from the new developer portal
(developers.hevy.com). The generated client now uses the spec's global API-key
security scheme instead of a per-operation `api-key` header, and includes the
new workout media and body-measurement picture fields and image upload
endpoints. MCP tool inputs are unchanged.
