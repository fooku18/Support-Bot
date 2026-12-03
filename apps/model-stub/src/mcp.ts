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
    // At depth one there are no connectors. Require a directory record
    // ending in an email field, optionally followed by parenthesized metadata.
    const rootRecord =
      /^[^\s│├└|+*\x60-].*?[ <(][\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}[>)]?(?: \([^()\r\n]+\))*$/u;
    let depth = 0,
      previous = 0;
    for (const [index, line] of lines.entries()) {
      const child = branch.exec(line);
      const level = child ? 2 + child[1]!.length / 4 : 1;
      if (!child && !rootRecord.test(line)) {
        // A unit label without a person field is identifiable as a root
        // only if its immediate child has an actual tree connector.
        if (!/^[\p{L}\p{N}][^\r\n]*$/u.test(line) || !branch.test(lines[index + 1] ?? ''))
          return invalid;
      }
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
