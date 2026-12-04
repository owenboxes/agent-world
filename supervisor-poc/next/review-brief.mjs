export const BRIEF_LIMIT = 8192;
export const NOTOK_LIMIT = 2048;

const bytes = text => Buffer.byteLength(text, 'utf8');
const diffOmitted = '(diff 일부 생략, 전체: run/review.diff)\n';
const failuresOmitted = '\n(실패 줄 2KB에서 잘림, 전체: summary.checks)';
const normalizedPath = file => file.replace(/ \(삭제\)$/, '').replaceAll('\\', '/');
const oneLine = text => String(text ?? '').replace(/\r?\n/g, ' ');
const short = text => [...text].slice(0, 300).join('');

function truncate(text, limit) {
  let end = 0;
  for (const char of text) {
    limit -= bytes(char);
    if (limit < 0) break;
    end += char.length;
  }
  return text.slice(0, end);
}

function gitPath(token) {
  const file = token.trimEnd();
  if (!file.startsWith('"')) return file.slice(2);
  // Git quotes non-ASCII path bytes with octal escapes by default.
  const escaped = {'\\': '\\', '"': '"', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v'};
  return file.slice(3, -1).replace(/((?:\\[0-7]{3})+)|\\(.)/g, (_, octal, code) =>
    octal ? Buffer.from(octal.slice(1).split('\\').map(byte => parseInt(byte, 8))).toString('utf8') : escaped[code]);
}

function readBlock(text, changedPaths) {
  const [header, ...lines] = text.split(/\r?\n/);
  const pair = /^diff --git (?:"(?:\\.|[^"\\])*"|a\/.*?) ("b\/.*"|b\/.*)$/.exec(header);
  const firstHunk = lines.findIndex(line => line.startsWith('@@ '));
  const headers = firstHunk < 0 ? lines : lines.slice(0, firstHunk);
  const after = headers.find(line => line.startsWith('+++ '))?.slice(4);
  const before = headers.find(line => line.startsWith('--- '))?.slice(4);
  const gitFile = gitPath((after === '/dev/null' ? before : after) ?? pair?.[1] ?? '');
  let file = gitFile;
  const relative = gitFile.replace(/^(?:\.\.?\/)+/, '');
  const matches = [...changedPaths].filter(path => path === relative || path.endsWith('/' + relative));
  if (matches.length === 1) file = matches[0];
  else if (matches.length === 0 && relative === gitFile) {
    // Projects inside the task directory can also prefix the project path in --no-index output.
    while (!changedPaths.has(file) && file.includes('/')) file = file.slice(file.indexOf('/') + 1);
    if (!changedPaths.has(file)) file = gitFile;
  }
  const changes = firstHunk < 0 ? lines.filter(line => !/^(?:\+\+\+|---) /.test(line)) : lines.slice(firstHunk);
  const added = changes.filter(line => line.startsWith('+')).length;
  const deleted = changes.filter(line => line.startsWith('-')).length;
  return {file, added, deleted, text};
}

function failureLines(failed) {
  const text = failed.flatMap(({outputTail}) => {
    const lines = (outputTail ?? '').split(/\r?\n/);
    const start = lines.findIndex(line => /\b(?:Error|AssertionError|error TS\d+)\b/.test(line));
    return lines.filter((line, i) => line.includes('not ok') || (start >= 0 && i >= start && i <= start + 10));
  }).join('\n');
  return bytes(text) <= NOTOK_LIMIT ? text
    : truncate(text, NOTOK_LIMIT - bytes(failuresOmitted)) + failuresOmitted;
}

export function buildReviewBrief({summary, diffText}) {
  const {task, status, rework, seconds, why, changedFiles = [], checks = [], codexReport, qa} = summary;
  const changedPaths = new Set(changedFiles.map(normalizedPath));
  const blocks = diffText.split(/(?=^diff --git )|^# .*\r?\n?/m)
    .filter(text => text.startsWith('diff --git ')).map(text => readBlock(text, changedPaths));
  const filesWithDiff = new Set(blocks.map(({file}) => file));
  const stats = blocks.map(({file, added, deleted}) => `- ${file} +${added} -${deleted}`);
  stats.push(...changedFiles.filter(file => !filesWithDiff.has(normalizedPath(file)))
    .map(file => `- ${file.replaceAll('\\', '/')}`));
  const failed = checks.filter(({pass}) => !pass);
  const sections = [
    ['', `# 리뷰 묶음 #${task}\n${status} · 재작업 ${rework}회 · ${seconds}초\n${short(oneLine(why))}`],
    ['## 변경 통계\n', stats.join('\n')],
    ['## 검사\n', checks.map(({name, pass}) => `- ${name}: ${pass ? 'PASS' : 'FAIL'}`).join('\n') || '- 없음'],
    ...(failed.length ? [['## 실패 줄\n', failureLines(failed)]] : []),
    ['## Codex 보고\n', codexReport
      ? ['notDone', 'blocked', 'assumptions'].map(key => `- ${key}: ${oneLine(codexReport[key])}`).join('\n')
      : '보고 없음'],
    ['## AGY\n', qa ? short(JSON.stringify(qa)) : '없음'],
  ];
  const render = () => sections.map(([heading, body]) => heading + body).join('\n\n') + '\n\n## 핵심 diff\n';
  const metadataLimit = BRIEF_LIMIT - (blocks.length ? bytes(diffOmitted) : 0);
  let excess = bytes(render()) - metadataLimit;
  // Keep the failure excerpt intact if change statistics or reports fill the brief.
  const trimOrder = [sections[1], ...sections.slice(-2), sections[2], sections[0], ...sections.slice(3, -2)];
  for (const section of trimOrder) {
    if (excess <= 0) break;
    const length = bytes(section[1]);
    section[1] = truncate(section[1], length - excess);
    excess -= length - bytes(section[1]);
  }
  const brief = render();

  const isTest = ({file}) => `/${file}`.includes('/test/') || file.includes('.test.');
  blocks.sort((a, b) => Number(isTest(a)) - Number(isTest(b)));
  const excerpts = blocks.map(({text}) => text.endsWith('\n') ? text : text + '\n');
  const available = BRIEF_LIMIT - bytes(brief);
  const fullDiff = excerpts.join('');
  if (bytes(fullDiff) <= available) return brief + fullDiff;
  let remaining = available - bytes(diffOmitted);
  let excerpt = '';
  for (const block of excerpts) {
    const length = bytes(block);
    if (length > remaining) {
      if (!excerpt && remaining > 0) excerpt = truncate(block, remaining - 1) + '\n';
      break;
    }
    excerpt += block;
    remaining -= length;
  }
  return brief + excerpt + diffOmitted;
}
