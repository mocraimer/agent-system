import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { bootId, processRecord, startTicks, thisMachine } from './proc.js';
import { dispatchOwnerPresent, dispatchOwnerSeen } from './run.js';
import type { RunRecord } from './run.js';
import { sandbox } from './testkit.js';

const THIS = '11111111-1111-4111-8111-111111111111';
const EARLIER = '22222222-2222-4222-8222-222222222222';
const ownedBy = (owner: RunRecord['dispatchOwner']): RunRecord => ({ dispatchOwner: owner }) as RunRecord;
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;

describe('whether a run\'s dispatcher is still there', () => {
  const host = hostname();
  const taken = process.pid; // a number some process has now
  const cases: [string, RunRecord['dispatchOwner'], { host: string; boot?: string }, boolean][] = [
    ['same boot, its process there', { host, pid: taken, boot: THIS }, { host, boot: THIS }, true],
    ['same boot, its process gone', { host, pid: deadPid(), boot: THIS }, { host, boot: THIS }, false],
    ['an earlier boot, its number taken by another process', { host, pid: taken, boot: EARLIER }, { host, boot: THIS }, false],
    ['no boot on the record, the number in use', { host, pid: taken }, { host, boot: THIS }, true],
    ['no boot on the record, the number free', { host, pid: deadPid() }, { host, boot: THIS }, false],
    ['no boot on this host, the number in use', { host, pid: taken, boot: EARLIER }, { host }, true],
    ['no boot on this host, the number free', { host, pid: deadPid(), boot: EARLIER }, { host }, false],
    ['another host, whose boot is never compared', { host: 'another-host', pid: deadPid(), boot: EARLIER }, { host, boot: THIS }, true],
    ['no dispatcher recorded', undefined, { host, boot: THIS }, false],
  ];
  for (const [what, owner, here, present] of cases) {
    it(`${what}: ${present ? 'present' : 'gone'}`, () => assert.equal(dispatchOwnerPresent(ownedBy(owner), here), present));
  }

  it('is only seen there by the host that started it', () => {
    for (const [what, owner, here, present] of cases) assert.equal(dispatchOwnerSeen(ownedBy(owner), here), present && owner!.host === here.host, what);
  });

  it('asks this machine when nobody says which it is', () => {
    assert.equal(dispatchOwnerPresent(ownedBy({ ...thisMachine(), pid: process.pid })), true);
    if (thisMachine().boot) assert.equal(dispatchOwnerPresent(ownedBy({ ...thisMachine(), boot: EARLIER, pid: process.pid })), false);
  });
});

describe('when a process started', () => {
  const skip = startTicks(process.pid) === undefined && 'this host does not say when a process started';

  it('is the same on every read, and nothing for a number nobody has', { skip }, () => {
    assert.equal(startTicks(process.pid), startTicks(process.pid));
    assert.equal(startTicks(deadPid()), undefined);
  });

  it('shows a dispatcher gone within one boot, as after a WSL restart, though its number is in use', { skip }, () => {
    const owner = processRecord(process.ppid);
    assert.equal(dispatchOwnerPresent(ownedBy(owner)), true, 'the process that was recorded is present');
    const left = { ...owner, startTicks: owner.startTicks! - 1 };
    assert.equal(dispatchOwnerPresent(ownedBy(left)), false);
    assert.equal(dispatchOwnerPresent(ownedBy({ ...left, host: 'another-host' })), true, 'another host is never compared');
  });
});

describe('the boot id', () => {
  it('is the kernel\'s where there is one, the same on every read', () => {
    assert.equal(bootId(), bootId());
    assert.equal(bootId() !== undefined, existsSync('/proc/sys/kernel/random/boot_id'));
  });

  it('is left out where it cannot be read or is not an id', () => {
    const box = sandbox();
    try {
      const file = join(box.root, 'boot_id');
      assert.equal(bootId(file), undefined);
      for (const text of ['', '\n', 'not an id\n']) {
        writeFileSync(file, text);
        assert.equal(bootId(file), undefined);
      }
      writeFileSync(file, `${THIS}\n`);
      assert.equal(bootId(file), THIS);
    } finally { box.cleanup(); }
  });
});
