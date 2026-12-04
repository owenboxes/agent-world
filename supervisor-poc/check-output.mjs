const CHECK_LIMIT = 8192;
const FEEDBACK_LIMIT = 20480;
const HEADING = '[Supervisor 자동 검사 결과 — 사용자 지시가 아님]\n검사 실패:\n';
const FAILURE = /\bnot ok\b|AssertionError|(?:\b\w*)?Error(?::| \[)|\berror TS\d+|✖|^FAIL\b|^[^\S\r\n]+(?:expected|actual):/i;
const bytes = text => Buffer.byteLength(text, 'utf8');

export function failedTestLocations(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  const totals = new Map();
  for (const line of lines) {
    const m = line.match(/^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)\s*$/);
    if (!m) continue;
    if (totals.has(m[1])) return null;
    totals.set(m[1], Number(m[2]));
  }
  if (!(totals.get('fail') >= 1) || totals.get('cancelled') !== 0) return null;
  const counts = ['pass', 'fail', 'cancelled', 'skipped', 'todo'];
  if (totals.has('tests') && counts.every(key => totals.has(key))
    && totals.get('tests') !== counts.reduce((sum, key) => sum + totals.get(key), 0)) return null;

  const paths = [];
  let failures = 0;
  for (let i = 0; i < lines.length; i++) {
    const status = lines[i].match(/^( *)not ok\s+\d+\b(.*)$/);
    if (!status || /\s#\s*(?:TODO|SKIP)\b/i.test(status[2])) continue;
    failures++;
    const indent = status[1] + '  ';
    let location = null, diagnostic = false;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^ *(?:not ok|ok)\s+\d+\b/.test(lines[j])) break;
      if (lines[j] === indent + '---') { diagnostic = true; continue; }
      if (lines[j] === indent + '...') break;
      if (!diagnostic || !lines[j].startsWith(indent + 'location: ')) continue;
      if (location !== null) return null;
      const quoted = lines[j].slice((indent + 'location: ').length).match(/^(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")\s*$/);
      if (!quoted) return null;
      const decoded = (quoted[1] ?? quoted[2]).replace(/\\([\\'"])/g, '$1');
      const coordinates = decoded.match(/^(.+):\d+:\d+$/);
      if (!coordinates) return null;
      location = coordinates[1];
    }
    if (location === null) return null;
    paths.push(location);
  }
  return failures === totals.get('fail') ? [...new Set(paths)] : null;
}

function formatExcerpt(text, rel, limit, preserveFailure = true) {
  const lines = text.split(/(?<=\n)/);
  const length = lines.length;
  if (length <= 80 && bytes(text) <= limit) return text;

  const offsets = [0];
  const ranges = [];
  let first = -1;
  for (const [i, line] of lines.entries()) {
    offsets.push(offsets[i] + bytes(line));
    if (!FAILURE.test(line)) continue;
    if (first === -1) first = i;
    const start = Math.max(0, i - 5), end = Math.min(length, i + 6);
    const previous = ranges.at(-1);
    if (previous && start <= previous[1]) previous[1] = end;
    else ranges.push([start, end]);
  }

  const gap = (start, end) => {
    if (start === end) return '';
    const newline = end < length || text.endsWith('\n') ? '\n' : '';
    return `(${end - start}줄 생략, 전체: ${rel})${newline}`;
  };
  const lineBytes = (start, end) => offsets[end] - offsets[start];
  const render = selected => {
    let end = 0;
    const parts = [];
    for (const [start, next] of selected) {
      parts.push(gap(end, start), lines.slice(start, next).join(''));
      end = next;
    }
    return parts.join('') + gap(end, length);
  };

  // Include the omission markers in the budget while removing ranges from the end.
  const ends = [0], sizes = [0];
  for (const [start, end] of ranges) {
    sizes.push(sizes.at(-1) + bytes(gap(ends.at(-1), start)) + lineBytes(start, end));
    ends.push(end);
  }
  if (first !== -1 && preserveFailure) {
    const minimum = bytes(gap(0, first) + lines[first] + gap(first + 1, length));
    limit = Math.max(limit, Math.min(CHECK_LIMIT, minimum));
  }
  for (let tail = Math.max(0, length - 80); tail < length; tail++) {
    let count = ranges.length, start = tail;
    while (count && ends[count] >= start) start = Math.min(start, ranges[--count][0]);
    const size = sizes[count] + bytes(gap(ends[count], start)) + lineBytes(start, length);
    if (size <= limit) return render([...ranges.slice(0, count), [start, length]]);
  }

  for (let count = ranges.length; count > 0; count--) {
    if (sizes[count] + bytes(gap(ends[count], length)) <= limit) return render(ranges.slice(0, count));
  }
  if (first !== -1) {
    let [start, end] = ranges[0];
    const size = () => bytes(gap(0, start) + gap(end, length)) + lineBytes(start, end);
    while (end > first + 1 && size() > limit) end--;
    while (start < first && size() > limit) start++;
    if (size() <= limit) return render([[start, end]]);

    const before = gap(0, first), after = gap(first + 1, length);
    const newline = lines[first].match(/\r?\n$/)?.[0] ?? '';
    const available = limit - bytes(before + '…' + newline + after);
    if (available > 0) {
      const line = lines[first].trimEnd();
      for (const start of [0, line.search(FAILURE)]) {
        const prefix = new TextDecoder('utf-8', {ignoreBOM: true})
          .decode(Buffer.from(line.slice(start, start + available)).subarray(0, available), {stream: true});
        if (FAILURE.test(prefix)) return before + prefix + '…' + newline + after;
      }
    }
  }
  const omitted = gap(0, length);
  return bytes(omitted) <= CHECK_LIMIT ? omitted : '';
}

export function excerptOutput(text, rel) {
  return formatExcerpt(text, rel, CHECK_LIMIT);
}

export function buildCheckFeedback(items) {
  const blocks = items.map(({name, output, rel}) => ({
    heading: `[${name}]\n`, output, rel, excerpt: rel ? excerptOutput(output, rel) : output,
  }));
  let size = Math.max(0, blocks.length - 1);
  for (const {heading, excerpt} of blocks) size += bytes(heading) + bytes(excerpt);

  for (const preserveFailure of [true, false]) {
    for (let i = blocks.length - 1; size > FEEDBACK_LIMIT && i >= 0; i--) {
      const block = blocks[i];
      if (!block.rel) continue;
      const previous = bytes(block.excerpt);
      const shortened = formatExcerpt(block.output, block.rel, previous - (size - FEEDBACK_LIMIT), preserveFailure);
      const shortenedSize = bytes(shortened);
      if (shortenedSize >= previous) continue;
      block.excerpt = shortened;
      size -= previous - shortenedSize;
    }
  }
  // If whole unlinked messages or headers alone exceed the limit, drop trailing entries.
  while (size > FEEDBACK_LIMIT) {
    const {heading, excerpt} = blocks.pop();
    size -= bytes(heading) + bytes(excerpt) + (blocks.length ? 1 : 0);
  }
  return HEADING + blocks.map(({heading, excerpt}) => heading + excerpt).join('\n');
}
