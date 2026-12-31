/**
 * Look up Arcjet bot identifiers so you can extend the allow/deny lists instead of
 * weakening the rule mode:
 *
 *   npm run arcjet:bots                 # list categories
 *   npm run arcjet:bots -- curl httpie  # find ids matching those words
 *
 * The names you print here go straight into ARCJET_ALLOW_BOTS /
 * ARCJET_BASE_ALLOW_BOTS (.env.development / .env.production).
 * Ids come from the bot catalogue bundled with @arcjet/protocol, so they always
 * match the version the SDK actually enforces.
 */
const { categories, catalogSha } = await import('@arcjet/protocol/well-known-bots.js');

const query = process.argv.slice(2).map((word) => word.toLowerCase().replace(/^category:/, ''));
const entries = Object.entries(categories);

if (query.length === 0) {
  console.log(`Arcjet bot catalogue ${catalogSha.slice(0, 12)} — ${entries.length} categories\n`);
  for (const [category, ids] of entries) {
    console.log(`${category.padEnd(24)} ${ids.length} bots   e.g. ${ids.slice(0, 4).join(', ')}`);
  }
  console.log('\nSearch: npm run arcjet:bots -- <word> …   (e.g. curl postman scrapy monitor)');
  process.exit(0);
}

let hits = 0;
for (const word of query) {
  const matches = [];
  for (const [category, ids] of entries) {
    if (category.toLowerCase().includes(word)) matches.push(`${category}  (whole category, ${ids.length} bots)`);
    for (const id of ids) if (id.toLowerCase().includes(word)) matches.push(`${id}  → ${category}`);
  }
  console.log(`\n"${word}" — ${matches.length} match(es)`);
  for (const m of matches.slice(0, 20)) console.log(`  ${m}`);
  if (matches.length > 20) console.log(`  … ${matches.length - 20} more`);
  hits += matches.length;
}

if (hits === 0) {
  console.log(
    '\nNo catalogue entry matched. Options:\n' +
      '  • search a different word (e.g. "node", "python", "inspect", "monitor")\n' +
      '  • allow/deny a whole category: CATEGORY:TOOL, CATEGORY:MONITOR, CATEGORY:AI\n' +
      '  • check what Arcjet called this client: docker compose logs app | grep -i "denied request"\n' +
      '    (the log includes the User-Agent, so you can copy the exact product name)'
  );
}
