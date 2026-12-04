import fs from 'node:fs';
import path from 'node:path';

export function checkQaReport(reportPath, {projectRoot, taskId, startedMs}) {
  const result = {ok: false, items: 0, failed: [], errors: []};
  let report;
  try {
    const text = fs.readFileSync(reportPath, 'utf8');
    try { report = JSON.parse(text); }
    catch { result.errors.push('QA 리포트 JSON 오류'); return result; }
  } catch { result.errors.push('QA 리포트 없음'); return result; }
  if (!Array.isArray(report?.items) || !report.items.length) {
    result.errors.push('QA 리포트 items 없음'); return result;
  }
  result.items = report.items.length;
  const ids = new Set();
  for (const [index, item] of report.items.entries()) {
    const validId = typeof item?.id === 'string' && item.id.trim() !== '';
    const id = validId ? item.id : index;
    if (!validId || ids.has(id)) result.errors.push(`${id}: id 없음`);
    if (validId) ids.add(id);
    for (const field of ['expected', 'measured']) {
      if (item?.[field] === undefined || item[field] === null || item[field] === '') result.errors.push(`${id}: ${field} 없음`);
    }
    if (typeof item?.pass !== 'boolean') result.errors.push(`${id}: pass 없음`);
    if (item?.pass !== true) result.failed.push(id);
    if (!Array.isArray(item?.evidence) || !item.evidence.length ||
        item.evidence.some(file => typeof file !== 'string' || !file.trim())) {
      result.errors.push(`${id}: evidence 없음`); continue;
    }
    for (const file of item.evidence) {
      try {
        if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || file.includes('\\') || file.includes(':') ||
            file.split('/').includes('..') || path.posix.normalize(file) !== file || !file.startsWith('artifacts/')) throw new Error();
        const target = path.resolve(projectRoot, file);
        const relative = path.relative(fs.realpathSync(projectRoot), fs.realpathSync(target));
        if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error();
        const stat = fs.statSync(target);
        if (!stat.isFile() || !(stat.mtimeMs >= startedMs)) throw new Error();
      } catch { result.errors.push(`${id}: 증거 파일 문제 ${file}`); }
    }
  }
  result.ok = result.errors.length === 0 && result.failed.length === 0;
  return result;
}
