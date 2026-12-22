import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, fstatSync, globSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { testReportPrefix } from './test-report.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const reporter = fileURLToPath(new URL('./test-report.mjs', import.meta.url));
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  verbose: { type: 'boolean' },
  fast: { type: 'boolean' },
  'test-name-pattern': { type: 'string', multiple: true },
  'test-skip-pattern': { type: 'string', multiple: true },
} });
const namePatterns = values['test-name-pattern'] ?? [];
const skipPatterns = values['test-skip-pattern'] ?? [];
if (values.fast) skipPatterns.push('^慢速：');
for (const pattern of [...namePatterns, ...skipPatterns]) {
  const literal = /^\/(.*)\/([a-z]*)$/su.exec(pattern);
  try { new RegExp(literal?.[1] ?? pattern, literal?.[2]); }
  catch (error) {
    console.error(`无效的测试名称表达式 ${pattern}（${error.message}）`);
    process.exit(1);
  }
}
const paths = globSync('tests/**/*.test.mjs', { cwd: root }).map(path => path.split(sep).join('/')).sort();
const selected = new Set();
for (const name of positionals) {
  const path = relative(root, resolve(root, name)).split(sep).join('/');
  const matches = paths.filter(file => {
    if (path.endsWith('.test.mjs')) return file === path || basename(file) === path;
    const stem = basename(file, '.test.mjs');
    return [stem, stem.replace(/^v3-/u, '')].some(group => group === name || group.startsWith(`${name}-`));
  });
  if (!matches.length) {
    console.error(`找不到测试文件或模块 ${name}`);
    process.exit(1);
  }
  for (const file of matches) selected.add(file);
}
const files = paths.filter(file => !positionals.length || selected.has(file));

let child;
let interrupted;
let printedFailures = 0;
let hiddenFailures = 0;
const output = mkdtempSync(join(tmpdir(), 'qqj-tests-'));
const reportPath = join(output, 'test-events.jsonl');
const stderrPath = join(output, 'test-stderr.log');
const signals = ['SIGINT', 'SIGTERM'];
for (const signal of signals) process.on(signal, interrupt);
function interrupt(signal) {
  interrupted = signal;
  child?.kill(signal);
}

function printFailure(text) {
  if (values.verbose || printedFailures < 12) {
    console.error(text);
    printedFailures++;
  } else hiddenFailures++;
}

function stderrTail() {
  const fd = openSync(stderrPath, 'r');
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 1200));
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, size - buffer.length)).toString('utf8').trim();
  } finally { closeSync(fd); }
}

async function run(file) {
  rmSync(reportPath, { force: true });
  const args = ['--experimental-vm-modules', '--test', '--test-isolation=none'];
  if (values.verbose) args.push('--test-reporter=spec', '--test-reporter-destination=stdout');
  args.push(`--test-reporter=${reporter}`, `--test-reporter-destination=${reportPath}`,
    ...namePatterns.map(pattern => `--test-name-pattern=${pattern}`),
    ...skipPatterns.map(pattern => `--test-skip-pattern=${pattern}`), file);
  const stderr = values.verbose ? 'inherit' : openSync(stderrPath, 'w');
  try { child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', values.verbose ? 'inherit' : 'ignore', stderr] }); }
  finally { if (typeof stderr === 'number') closeSync(stderr); }
  const [code, signal] = await once(child, 'close');
  child = undefined;
  if (interrupted) return { failed: true };
  let counts;
  let reportedFailure = false;
  const lines = existsSync(reportPath) ? readFileSync(reportPath, 'utf8').split('\n') : [];
  for (const line of lines) {
    if (!line.startsWith(testReportPrefix)) continue;
    const event = JSON.parse(line.slice(testReportPrefix.length));
    if (event.type === 'test:summary') counts = event.counts;
    else if (event.type === 'test:fail' && !event.todo) {
      reportedFailure = true;
      if (!values.verbose) {
        const location = event.file ? relative(root, event.file) : file;
        printFailure(`失败 ${location}${event.line ? `:${event.line}` : ''} ${event.name}${event.detail ? `\n${event.detail}` : ''}`);
      }
    } else if (!values.verbose) {
      const note = event.skip || event.todo;
      console.log(`${event.skip ? '跳过' : '待办'} ${file} ${event.name}${typeof note === 'string' ? `（${note}）` : ''}`);
    }
  }
  const failed = code !== 0 || reportedFailure || !counts || counts.failed > 0 || counts.cancelled > 0
    || !counts.tests && !namePatterns.length && !skipPatterns.length;
  if (failed && !reportedFailure) {
    const reason = signal ? `收到 ${signal}` : code ? `进程退出 ${code}` : counts?.tests ? '用例失败或取消' : counts ? '未注册测试' : '缺少测试结果';
    const details = values.verbose ? '' : stderrTail();
    printFailure(`失败 ${file} ${reason}${details ? `\n${details}` : ''}`);
  }
  return { counts, failed };
}

const started = performance.now();
const totals = { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
let ran = 0;
let failedFiles = 0;
try {
  for (const file of files) {
    if (interrupted) break;
    const result = await run(file);
    ran++;
    if (result.failed) failedFiles++;
    for (const key of Object.keys(totals)) totals[key] += result.counts?.[key] ?? 0;
  }
} finally {
  for (const signal of signals) process.off(signal, interrupt);
  rmSync(output, { recursive: true, force: true });
}
if (!totals.tests && !failedFiles && !interrupted) console.error('没有匹配的测试用例');
if (hiddenFailures) console.error(`还有 ${hiddenFailures} 条失败详情，可用 --verbose 查看`);
const elapsed = ((performance.now() - started) / 1000).toFixed(2);
console.log(`${ran}/${files.length} 个文件，${totals.passed}/${totals.tests} 通过，失败 ${totals.failed}，取消 ${totals.cancelled}，跳过 ${totals.skipped}，待办 ${totals.todo}，${elapsed}s${failedFiles ? `，失败文件 ${failedFiles}` : ''}${values.fast ? '（已筛除慢速用例）' : ''}`);
process.exitCode = interrupted ? 128 + constants.signals[interrupted] : Number(Boolean(failedFiles || !totals.tests));
