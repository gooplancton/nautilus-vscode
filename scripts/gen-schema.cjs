// Regenerates schema/walkthrough.schema.json from the zod source of truth.
const fs = require('node:fs');
const path = require('node:path');
const { walkthroughJsonSchema } = require('../dist/core.js');
const out = path.join(__dirname, '..', 'schema', 'walkthrough.schema.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(walkthroughJsonSchema(), null, 2) + '\n');
console.log(`wrote ${path.relative(process.cwd(), out)}`);
