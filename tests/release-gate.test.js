import {after, before, describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {addDaysISO, getCurrentLocalDateTime} from '../src/date.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const {port} = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startIsolatedServer({env = {}, dbPath: existingDbPath = null} = {}) {
  const ownsTempDir = !existingDbPath;
  const tempDir = ownsTempDir ? mkdtempSync(join(tmpdir(), 'release-gate-')) : null;
  const dbPath = existingDbPath || join(tempDir, 'gate.db');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: projectRoot,
    env: {...process.env, ...env, PORT: String(port), DB_PATH: dbPath},
    stdio: 'ignore',
  });

  const deadline = Date.now() + 5000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // wait for startup
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!healthy) {
    child.kill();
    throw new Error('Server did not become healthy within 5000ms');
  }

  const rawRequest = async (path, options = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: {'content-type': 'application/json', ...(options.headers || {})},
      ...options,
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON response
    }
    return {status: response.status, text, body: json};
  };

  const stop = async ({cleanup = ownsTempDir} = {}) => {
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill();
      });
    }
    if (cleanup && tempDir) {
      rmSync(tempDir, {recursive: true, force: true});
    }
  };

  return {
    baseUrl,
    dbPath,
    child,
    rawRequest,
    stop,
  };
}

describe('Gate 1: Máy chủ không tắt vì dữ liệu hỏng', () => {
  let server;

  before(async () => {
    server = await startIsolatedServer();
  });

  after(async () => {
    await server?.stop();
  });

  it('rejects malformed and non-object JSON on POST/PATCH endpoints without crashing', async () => {
    const brokenBodies = ['{bad-json', '{"title":', 'null', '[]', '"just-a-string"', '12345', 'true'];

    for (const body of brokenBodies) {
      const createRes = await server.rawRequest('/api/bookings', {method: 'POST', body});
      assert.equal(createRes.status, 400, `POST /api/bookings with ${body} must return 400`);
      assert.ok(createRes.body?.error);

      const rescheduleRes = await server.rawRequest('/api/bookings/1/reschedule', {method: 'PATCH', body});
      assert.equal(rescheduleRes.status, 400, `PATCH reschedule with ${body} must return 400`);
      assert.ok(rescheduleRes.body?.error);
    }

    for (const body of ['{bad-json', 'null', '[]', '"text"', '123']) {
      const cancelRes = await server.rawRequest('/api/bookings/1/cancel', {method: 'PATCH', body});
      assert.equal(cancelRes.status, 400, `PATCH cancel with ${body} must return 400`);
      assert.ok(cancelRes.body?.error);
    }

    assert.equal(server.child.exitCode, null, 'Server process must remain alive');
    const health = await server.rawRequest('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
  });

  it('rejects exotic/invalid field types (including array roomId) without crashing SQLite or server', async () => {
    const base = {
      roomId: 1,
      owner: 'Nam',
      title: 'Kiểm tra dữ liệu dị biệt',
      date: '2030-06-01',
      startTime: '09:00',
      endTime: '10:00',
    };

    const exoticPayloads = [
      {...base, roomId: [1]},
      {...base, roomId: {id: 1}},
      {...base, roomId: true},
      {...base, title: 12345},
      {...base, owner: ['Nam']},
      {...base, date: {y: 2030}},
      {...base, startTime: 900},
      {...base, endTime: null},
    ];

    for (const payload of exoticPayloads) {
      const res = await server.rawRequest('/api/bookings', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400, `Payload ${JSON.stringify(payload)} must return 400`);
      assert.ok(res.body?.error);
    }

    assert.equal(server.child.exitCode, null, 'Server process must remain alive after exotic payloads');
    const health = await server.rawRequest('/api/health');
    assert.equal(health.status, 200);

    // Server still accepts valid bookings normally after malformed inputs
    const validRes = await server.rawRequest('/api/bookings', {
      method: 'POST',
      body: JSON.stringify(base),
    });
    assert.equal(validRes.status, 201);
  });

  it('handles malformed percent-encoded URLs safely without crashing', async () => {
    const badUrlRes = await server.rawRequest('/%E0%A4%A', {method: 'GET', headers: {}});
    assert.equal(badUrlRes.status, 400);
    const health = await server.rawRequest('/api/health');
    assert.equal(health.status, 200);
  });
});

describe('Gate 2: Dữ liệu quá lớn bị từ chối', () => {
  let server;

  before(async () => {
    server = await startIsolatedServer();
  });

  after(async () => {
    await server?.stop();
  });

  it('rejects HTTP request bodies exceeding 16 KB with 413 Payload Too Large', async () => {
    const hugeTitle = 'A'.repeat(64 * 1024);
    const oversizedCreate = await server.rawRequest('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: hugeTitle,
        date: '2030-07-01',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    assert.equal(oversizedCreate.status, 413);
    assert.ok(oversizedCreate.body?.error);

    const oversizedCancel = await server.rawRequest('/api/bookings/1/cancel', {
      method: 'PATCH',
      body: JSON.stringify({scope: 'single', junk: 'B'.repeat(32 * 1024)}),
    });
    assert.equal(oversizedCancel.status, 413);
    assert.ok(oversizedCancel.body?.error);

    const oversizedReschedule = await server.rawRequest('/api/bookings/1/reschedule', {
      method: 'PATCH',
      body: JSON.stringify({startTime: '10:00', endTime: '11:00', junk: 'C'.repeat(32 * 1024)}),
    });
    assert.equal(oversizedReschedule.status, 413);
    assert.ok(oversizedReschedule.body?.error);

    const health = await server.rawRequest('/api/health');
    assert.equal(health.status, 200);
  });

  it('rejects overly long title (> 200 chars) and owner (> 100 chars) with 400', async () => {
    const longTitleRes = await server.rawRequest('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: 'T'.repeat(201),
        date: '2030-07-02',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    assert.equal(longTitleRes.status, 400);
    assert.ok(longTitleRes.body?.error);

    const longOwnerRes = await server.rawRequest('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'O'.repeat(101),
        title: 'Họp bình thường',
        date: '2030-07-02',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    assert.equal(longOwnerRes.status, 400);
    assert.ok(longOwnerRes.body?.error);

    const bookingsRes = await server.rawRequest('/api/bookings');
    assert.equal(
      bookingsRes.body.some((b) => b.date === '2030-07-02'),
      false,
      'Rejected oversized fields must not be saved to DB',
    );
  });
});

describe('Gate 3: Kết quả không phụ thuộc múi giờ máy chủ', () => {
  it('produces identical booking, cancel, reschedule, and weekly series results across UTC, America/New_York, and Asia/Ho_Chi_Minh', async () => {
    const zones = ['UTC', 'America/New_York', 'Asia/Ho_Chi_Minh'];
    const vnNow = getCurrentLocalDateTime();
    const yesterdayVN = addDaysISO(vnNow.date, -1);
    const todayVN = vnNow.date;
    const tomorrowVN = addDaysISO(vnNow.date, 2);

    const results = [];
    for (const tz of zones) {
      const server = await startIsolatedServer({env: {TZ: tz}});
      try {
        // 1. Past booking -> cancel & reschedule must be 409
        await server.rawRequest('/api/bookings', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 1,
            owner: 'Nam',
            title: 'TZ Past',
            date: yesterdayVN,
            startTime: '09:00',
            endTime: '10:00',
          }),
        });
        // 2. Ongoing booking -> cancel & reschedule must be 409
        await server.rawRequest('/api/bookings', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 2,
            owner: 'Nam',
            title: 'TZ Ongoing',
            date: todayVN,
            startTime: '00:00',
            endTime: '23:59',
          }),
        });
        // 3. Future booking -> reschedule & cancel must be 200
        await server.rawRequest('/api/bookings', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 3,
            owner: 'Nam',
            title: 'TZ Future',
            date: tomorrowVN,
            startTime: '10:00',
            endTime: '11:00',
          }),
        });

        const list = (await server.rawRequest('/api/bookings?owner=Nam')).body;
        const past = list.find((b) => b.title === 'TZ Past');
        const ongoing = list.find((b) => b.title === 'TZ Ongoing');
        const future = list.find((b) => b.title === 'TZ Future');

        const pastCancel = (await server.rawRequest(`/api/bookings/${past.id}/cancel`, {method: 'PATCH', body: '{}'})).status;
        const ongoingCancel = (await server.rawRequest(`/api/bookings/${ongoing.id}/cancel`, {method: 'PATCH', body: '{}'})).status;
        const ongoingReschedule = (
          await server.rawRequest(`/api/bookings/${ongoing.id}/reschedule`, {
            method: 'PATCH',
            body: JSON.stringify({startTime: '22:00', endTime: '23:00'}),
          })
        ).status;
        const futureReschedule = (
          await server.rawRequest(`/api/bookings/${future.id}/reschedule`, {
            method: 'PATCH',
            body: JSON.stringify({startTime: '11:00', endTime: '12:00'}),
          })
        ).status;
        const futureCancel = (await server.rawRequest(`/api/bookings/${future.id}/cancel`, {method: 'PATCH', body: '{}'})).status;

        // 4. Weekly series crossing year boundary
        const seriesRes = await server.rawRequest('/api/bookings', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 1,
            owner: 'Nam',
            title: 'TZ Weekly',
            date: '2030-12-28',
            startTime: '09:00',
            endTime: '10:00',
            repeatWeekly: true,
            weeks: 3,
          }),
        });

        results.push({
          tz,
          pastCancel,
          ongoingCancel,
          ongoingReschedule,
          futureReschedule,
          futureCancel,
          seriesStatus: seriesRes.status,
          seriesDates: seriesRes.body.dates,
        });
      } finally {
        await server.stop();
      }
    }

    const expected = {
      pastCancel: 409,
      ongoingCancel: 409,
      ongoingReschedule: 409,
      futureReschedule: 200,
      futureCancel: 200,
      seriesStatus: 201,
      seriesDates: ['2030-12-28', '2031-01-04', '2031-01-11'],
    };

    for (const r of results) {
      assert.deepEqual(
        {
          pastCancel: r.pastCancel,
          ongoingCancel: r.ongoingCancel,
          ongoingReschedule: r.ongoingReschedule,
          futureReschedule: r.futureReschedule,
          futureCancel: r.futureCancel,
          seriesStatus: r.seriesStatus,
          seriesDates: r.seriesDates,
        },
        expected,
        `Timezone ${r.tz} produced unexpected result`,
      );
    }
  });

  it('always converts UTC instant to Vietnam local date/time regardless of host TZ', () => {
    assert.deepEqual(getCurrentLocalDateTime(new Date('2030-12-11T17:30:00Z')), {
      date: '2030-12-12',
      time: '00:30',
    });
  });
});

describe('Gate 4: Dữ liệu người dùng không bị mất khi hủy hoặc sửa', () => {
  it('preserves full booking record on cancel (no row deletion) and persists across server restart', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'release-gate-persist-'));
    const dbPath = join(tempDir, 'persist.db');
    let server = await startIsolatedServer({dbPath});

    try {
      const createRes = await server.rawRequest('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 1,
          owner: 'Nam',
          title: 'Họp giữ lịch sử',
          date: '2030-08-10',
          startTime: '09:00',
          endTime: '10:30',
        }),
      });
      assert.equal(createRes.status, 201);

      const beforeList = (await server.rawRequest('/api/bookings')).body;
      const beforeCount = beforeList.length;
      const target = beforeList.find((b) => b.title === 'Họp giữ lịch sử');
      assert.ok(target);

      const cancelRes = await server.rawRequest(`/api/bookings/${target.id}/cancel`, {
        method: 'PATCH',
        body: JSON.stringify({scope: 'single'}),
      });
      assert.equal(cancelRes.status, 200);

      // Restart server using the same SQLite DB file
      await server.stop({cleanup: false});
      server = await startIsolatedServer({dbPath});

      const afterList = (await server.rawRequest('/api/bookings')).body;
      assert.equal(afterList.length, beforeCount, 'Cancel must not delete rows');

      const persisted = afterList.find((b) => b.id === target.id);
      assert.ok(persisted, 'Cancelled booking must persist after restart');
      assert.equal(persisted.status, 'cancelled');
      assert.equal(persisted.title, target.title);
      assert.equal(persisted.owner, target.owner);
      assert.equal(persisted.roomId, target.roomId);
      assert.equal(persisted.date, target.date);
      assert.equal(persisted.startTime, target.startTime);
      assert.equal(persisted.endTime, target.endTime);

      // Slot is freed for re-booking
      const rebook = await server.rawRequest('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 1,
          owner: 'Hà',
          title: 'Đặt lại khung giờ trống',
          date: '2030-08-10',
          startTime: '09:00',
          endTime: '10:30',
        }),
      });
      assert.equal(rebook.status, 201);
    } finally {
      await server.stop({cleanup: false});
      rmSync(tempDir, {recursive: true, force: true});
    }
  });

  it('preserves user data on both successful and failed reschedule attempts', async () => {
    const server = await startIsolatedServer();
    try {
      await server.rawRequest('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 2,
          owner: 'Nam',
          title: 'Lịch cần đổi giờ',
          date: '2030-08-12',
          startTime: '09:00',
          endTime: '10:00',
        }),
      });
      await server.rawRequest('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 2,
          owner: 'Hà',
          title: 'Lịch chặn của Hà',
          date: '2030-08-12',
          startTime: '11:00',
          endTime: '12:00',
        }),
      });

      const listBefore = (await server.rawRequest('/api/bookings')).body;
      const target = listBefore.find((b) => b.title === 'Lịch cần đổi giờ');
      const other = listBefore.find((b) => b.title === 'Lịch chặn của Hà');

      // Failed reschedule (conflict) must keep original data intact
      const conflictRes = await server.rawRequest(`/api/bookings/${target.id}/reschedule`, {
        method: 'PATCH',
        body: JSON.stringify({startTime: '11:30', endTime: '12:30'}),
      });
      assert.equal(conflictRes.status, 409);

      // Failed reschedule (invalid time) must keep original data intact
      const invalidRes = await server.rawRequest(`/api/bookings/${target.id}/reschedule`, {
        method: 'PATCH',
        body: JSON.stringify({startTime: '14:00', endTime: '13:00'}),
      });
      assert.equal(invalidRes.status, 400);

      let afterFailures = (await server.rawRequest('/api/bookings')).body.find((b) => b.id === target.id);
      assert.deepEqual(afterFailures, target);

      // Successful reschedule updates only startTime & endTime, ignoring extra fields
      const okRes = await server.rawRequest(`/api/bookings/${target.id}/reschedule`, {
        method: 'PATCH',
        body: JSON.stringify({
          startTime: '14:00',
          endTime: '15:30',
          title: 'Không được ghi đè',
          owner: 'Người lạ',
        }),
      });
      assert.equal(okRes.status, 200);

      const listAfter = (await server.rawRequest('/api/bookings')).body;
      assert.equal(listAfter.length, listBefore.length);

      const updated = listAfter.find((b) => b.id === target.id);
      assert.equal(updated.startTime, '14:00');
      assert.equal(updated.endTime, '15:30');
      assert.equal(updated.title, target.title);
      assert.equal(updated.owner, target.owner);
      assert.equal(updated.roomId, target.roomId);
      assert.equal(updated.date, target.date);
      assert.equal(updated.status, 'booked');

      // Other user's booking is untouched
      const otherAfter = listAfter.find((b) => b.id === other.id);
      assert.deepEqual(otherAfter, other);
    } finally {
      await server.stop();
    }
  });
});
