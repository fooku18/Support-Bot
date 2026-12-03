/** Parse the reference chart without copying any node text to the result. Depth
 * counts the unindented roots as level one, as in the upstream input schema. */
export function mcpResultMarker(text: string, requested: string): string {
  const invalid = 'STUB_MCP_ERROR';
  try {
    const maxDepth = JSON.parse(requested).max_depth;
    const reply = JSON.parse(text);
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || reply.result?.ok !== true)
      return invalid;
    const chart = JSON.parse(reply.result.output);
    if (!Array.isArray(chart) || chart.length !== 1 || typeof chart[0]?.tree !== 'string')
      return invalid;
    const lines: string[] = chart[0].tree.trimEnd().split(/\r?\n/);
    const branch = /^((?:│ {3}| {4}|\| {3})*)(?:[├└]── |[+\x60]-- )([^\s].*)$/u;
    // Person records have a person glyph, one email field and an optional label.
    const personRecord =
      /^👤 [\w%+-]+(?:\.[\w%+-]+)*@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}(?: \([^()\r\n]+\))?$/u;
    let depth = 0,
      previous = 0;
    for (const line of lines) {
      const child = branch.exec(line);
      const level = child ? 2 + child[1]!.length / 4 : 1;
      if (!personRecord.test(child?.[2] ?? line)) return invalid;
      if (level > previous + 1 || level > maxDepth) return invalid;
      depth = Math.max(depth, level);
      previous = level;
    }
    const nodes = lines.length;
    return 'STUB_MCP_RESULT get_org_chart depth=' + depth + ' nodes=' + nodes;
  } catch {
    return invalid;
  }
}
