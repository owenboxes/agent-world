export const REPORT_REQUEST = "마지막 메시지에 ① 하지 못한 것 ② 막힌 것과 이유 ③ 스스로 세운 가정을 각각 따로 적으세요. 없으면 '없음'이라고 적으세요.";

export function withReportRequest(text) {
  return text + '\n' + REPORT_REQUEST;
}

function reportItem(text) {
  const trimmed = text.replace(/^[\s:-]+|[\s:-]+$/g, '');
  const chars = [...trimmed];
  return chars.length > 500 ? chars.slice(0, 500).join('') + '…' : trimmed || '보고 없음';
}

export function extractReport(message) {
  const start = typeof message === 'string' ? message.lastIndexOf('①') : -1;
  const block = start < 0 ? '' : message.slice(start + 1);
  const second = block.indexOf('②');
  const third = block.indexOf('③', second + 1);

  return {
    notDone: reportItem(block.slice(0, second >= 0 ? second : third >= 0 ? third : undefined)),
    blocked: reportItem(second >= 0 ? block.slice(second + 1, third >= 0 ? third : undefined) : ''),
    assumptions: reportItem(third >= 0 ? block.slice(third + 1) : ''),
  };
}
