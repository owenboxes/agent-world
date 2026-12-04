import fs from 'node:fs';

const mode = process.argv[2];
if (mode === 'contains' || mode === 'missing') {
  const file = process.argv[3];
  const pass = mode === 'missing' ? !fs.existsSync(file) : fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(process.argv[4]);
  console.log('CHECK_OUTPUT_PRIVATE');
  process.exit(pass ? 0 : 1);
}
if (mode === 'pass' || mode === 'fail') {
  console.log('CHECK_OUTPUT_PRIVATE');
  process.exit(mode === 'fail' ? 1 : 0);
}
if (mode === 'total') {
  setInterval(() => console.error('CHECK_OUTPUT_PRIVATE' + 'x'.repeat(200)), 100);
}
// Finite even against the unfixed Supervisor, so a red test cannot hang the suite.
setTimeout(() => process.exit(0), 3500);
