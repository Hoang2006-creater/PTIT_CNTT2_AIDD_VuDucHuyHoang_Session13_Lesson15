import {spawnSync} from 'node:child_process';
import {existsSync, statSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const realDbPath = resolve(projectRoot, 'server/data.db');

function snapshotFile(filePath) {
  if (!existsSync(filePath)) return {exists: false};
  const stat = statSync(filePath);
  return {exists: true, size: stat.size, mtimeMs: stat.mtimeMs};
}

const checks = [
  {
    id: 'Gate 1',
    name: 'Máy chủ không tắt vì dữ liệu hỏng',
    args: ['--test', '--test-name-pattern=Gate 1', 'tests/release-gate.test.js'],
  },
  {
    id: 'Gate 2',
    name: 'Dữ liệu quá lớn bị từ chối',
    args: ['--test', '--test-name-pattern=Gate 2', 'tests/release-gate.test.js'],
  },
  {
    id: 'Gate 3',
    name: 'Kết quả không phụ thuộc múi giờ máy chủ',
    args: ['--test', '--test-name-pattern=Gate 3', 'tests/release-gate.test.js'],
  },
  {
    id: 'Gate 4',
    name: 'Dữ liệu người dùng không bị mất khi hủy hoặc sửa',
    args: ['--test', '--test-name-pattern=Gate 4', 'tests/release-gate.test.js'],
  },
  {
    id: 'Gate 5',
    name: 'Bộ kiểm thử hồi quy hiện có (date + booking + safety)',
    args: ['--test', 'tests/date.test.js', 'tests/booking.api.test.js', 'tests/safety.api.test.js'],
  },
];

console.log('============================================================');
console.log('  CỔNG PHÁT HÀNH (RELEASE GATE) - ỨNG DỤNG ĐẶT PHÒNG HỌP');
console.log('============================================================');

const dbBefore = snapshotFile(realDbPath);
const results = [];

for (const check of checks) {
  console.log(`\n▶ Đang chạy [${check.id}] ${check.name}...`);
  const startedAt = Date.now();
  const proc = spawnSync(process.execPath, check.args, {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  const durationMs = Date.now() - startedAt;
  const passed = proc.status === 0;
  results.push({...check, passed, durationMs, stdout: proc.stdout, stderr: proc.stderr});

  if (passed) {
    console.log(`  ✅ ĐẠT (${durationMs} ms)`);
  } else {
    console.log(`  ❌ TRƯỢT (${durationMs} ms)`);
    if (proc.stdout) console.log(proc.stdout.trim());
    if (proc.stderr) console.error(proc.stderr.trim());
  }
}

const dbAfter = snapshotFile(realDbPath);
const dbUntouched = JSON.stringify(dbBefore) === JSON.stringify(dbAfter);

console.log('\n============================================================');
console.log('  TỔNG HỢP KẾT QUẢ CỔNG PHÁT HÀNH');
console.log('============================================================');
for (const r of results) {
  console.log(`- ${r.passed ? 'PASS' : 'FAIL'} | ${r.id}: ${r.name} (${r.durationMs} ms)`);
}
console.log(`- ${dbUntouched ? 'PASS' : 'FAIL'} | Cô lập dữ liệu thật (server/data.db không bị đụng)`);

const allPassed = results.every((r) => r.passed) && dbUntouched;
console.log('------------------------------------------------------------');
console.log(`QUYẾT ĐỊNH CỔNG: ${allPassed ? 'CHO LÊN (PASS)' : 'CHƯA CHO LÊN (FAIL)'}`);
console.log('============================================================');

process.exit(allPassed ? 0 : 1);
