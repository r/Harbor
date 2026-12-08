// Prints a run as a support matrix: one row per case, then the page APIs the
// host reported, so two hosts' reports can be read side by side.

// A host may hand a page tool's string answer to the agent as is, or
// JSON-encoded; either way the report is the JSON object after "apis:".
export function parseApis(text) {
  if (typeof text !== 'string') return null;
  let plain = text;
  try {
    const decoded = JSON.parse(text);
    if (typeof decoded === 'string') plain = decoded;
  } catch {
    // Not JSON-encoded.
  }
  const match = plain.match(/apis:(\{[^}]*\})/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export function printMatrix(report) {
  console.log(`\nConformance: ${report.host}, ${report.at}\n`);
  for (const result of report.cases) {
    console.log(`  ${result.status.padEnd(11)} ${result.title}`);
  }
  const apis = parseApis(report.cases.find((c) => c.id === 'page-apis')?.report);
  if (apis) {
    console.log('\n  Page APIs:');
    for (const [name, present] of Object.entries(apis)) {
      console.log(`    ${present ? 'yes' : 'no '} ${name}`);
    }
  }
  console.log('');
}
