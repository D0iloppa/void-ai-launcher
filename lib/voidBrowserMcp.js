'use strict';

// void-browser MCP — 읽기 전용: 프로필 목록/실행 상태/CDP 주소. 프로필은 암호화 저장이고 패스프레이즈는
// void 프로세스 메모리에만 있으므로 start/stop/remove 는 의도적으로 노출하지 않는다(사람이 void 에서 실행).
// CDP 가 소유자에 의해 켜진 프로필이 실행 중이면 chrome-devtools MCP 를 `--browserUrl <cdp>` 로 붙일 수 있다.
const vb = require('./voidBrowser');

async function main() {
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const server = new McpServer({ name: 'void-browser', version: '1.0.0' });
  const wrap = (fn) => async (a) => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await fn(a || {})) }] }; }
    catch (e) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e.message }) }] }; }
  };
  server.registerTool('browser_list', { description: '브라우저 프로필 목록과 실행 상태/CDP 주소', inputSchema: {} }, wrap(() => vb.list()));
  await server.connect(new StdioServerTransport());
}

if (require.main === module) main().catch(e => { process.stderr.write(`void-browser MCP: ${e.message}\n`); process.exit(1); });
module.exports = { main };
