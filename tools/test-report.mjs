export const testReportPrefix = 'qqj-test: ';

export default async function* report(source) {
  for await (const { type, data } of source) {
    let entry;
    if (type === 'test:summary') {
      entry = { type, counts: data.counts };
    } else if (type === 'test:fail' || (type === 'test:pass' && (data.skip || data.todo))) {
      const { name, file, line, skip, todo, details } = data;
      const error = details?.error?.cause ?? details?.error;
      const detail = error && String(error.stack ?? error.message ?? error).slice(0, 1400);
      entry = { type, name, file, line, skip, todo, detail };
    }
    if (entry) yield testReportPrefix + JSON.stringify(entry) + '\n';
  }
}
