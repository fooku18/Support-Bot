/** The explicit L2 assertion retains structure only. It never echoes remote text. */
export function mcpResultMarker(text: string): string {
  try {
    const reply = JSON.parse(text);
    if (reply.result?.ok !== true) return 'STUB_MCP_ERROR';
    const chart = JSON.parse(reply.result.output);
    if (!Array.isArray(chart) || chart.length !== 1 || typeof chart[0]?.tree !== 'string')
      return 'STUB_MCP_ERROR';
    const lines = chart[0].tree.split(/\r?\n/).filter((line: string) => line.trim());
    if (!lines.length) return 'STUB_MCP_ERROR';
    return 'STUB_MCP_RESULT get_org_chart tree_lines=' + lines.length;
  } catch {
    return 'STUB_MCP_ERROR';
  }
}
