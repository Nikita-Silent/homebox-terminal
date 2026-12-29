/** MCP clients look for OAuth here; the terminal's page with code 200 would confuse them. */
export default defineEventHandler(() => new Response(null, { status: 404 }))
