/**
 * Copyright 2025 F5, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

'use strict';

const moduleCache = require('@f5-telemetry-tests/unit-shared/requireCache')();
const assert = require('@f5-telemetry-tests/unit-shared/assert');
const rootDir = require('@f5-telemetry-tests/common/rootdir');
const sinon = require('sinon');
const stubs = require('@f5-telemetry-tests/unit-shared/stubs');

const CpuMonitor = rootDir.appImport('lib/resourceMonitor/cpuMonitor');

moduleCache.remember();

describe('Resource Monitor / CPU Monitor', () => {
    const OK = 'CPU_USAGE_BELOW_THRESHOLD';
    const NOT_OK = 'CPU_USAGE_ABOVE_THRESHOLD';

    // /proc/stat from a 4 vCPU host
    const PROC_STAT = [
        'cpu  4705 356 584 3699176 23060 0 277 0 0 0',
        'cpu0 1393 280 384 924143 7215 0 168 0 0 0',
        'cpu1 1103 32 59 924940 5247 0 42 0 0 0',
        'cpu2 1159 22 82 925082 5199 0 41 0 0 0',
        'cpu3 1050 22 59 925011 5399 0 26 0 0 0',
        'intr 1462898 31 9 0 0 0 0 0 0 0 0 0 0 125 0 0',
        'ctxt 7128467',
        'btime 1700000000',
        'processes 25891',
        'procs_running 1',
        'procs_blocked 0',
        'softirq 2196224 0 450542 9 210574 66813 0 6013 712823 0 749450'
    ].join('\n');

    /**
     * Build /proc/stat content from cumulative per-core counters
     *
     * @param {Array<{busy: number, idle: number}>} cores
     *
     * @returns {string} /proc/stat content
     */
    function makeProcStat(cores) {
        const line = (name, c) => `${name} ${c.busy} 0 0 ${c.idle} 0 0 0 0 0 0`;
        const total = cores.reduce(
            (acc, c) => ({ busy: acc.busy + c.busy, idle: acc.idle + c.idle }),
            { busy: 0, idle: 0 }
        );
        return [line('cpu ', total)]
            .concat(cores.map((c, idx) => line(`cpu${idx}`, c)))
            .concat(['intr 1 2 3', 'ctxt 100'])
            .join('\n');
    }

    /**
     * Simulated host: each core accumulates `perCheck` jiffies per check, split by busy percent
     */
    function makeHost(numCores) {
        const host = {
            cores: Array.from({ length: numCores }, () => ({ busy: 0, idle: 0 })),
            /**
             * @param {number[] | number} busyPct - busy percent per core (or one value for all cores)
             */
            advance(busyPct) {
                host.cores.forEach((core, idx) => {
                    const pct = Array.isArray(busyPct) ? busyPct[idx] : busyPct;
                    core.busy += pct;
                    core.idle += 100 - pct;
                });
            },
            read: () => makeProcStat(host.cores)
        };
        return host;
    }

    let clock;
    let coreStub;
    let cpuMon;
    let extraLag;
    let results;

    const callback = (status) => results.push(status);
    const now = () => Date.now() + extraLag;

    /** move clock to the next check and return its status */
    function nextCheck() {
        const count = results.length;
        clock.fakeClock.tick(cpuMon.checkInterval * 1000);
        assert.lengthOf(results, count + 1, 'should run exactly one check');
        return results[results.length - 1];
    }

    before(() => {
        moduleCache.restore();
    });

    beforeEach(() => {
        coreStub = stubs.default.coreStub({ logger: true });
        clock = stubs.clock();
        cpuMon = null;
        extraLag = 0;
        results = [];
    });

    afterEach(async () => {
        if (cpuMon) {
            await cpuMon.destroy();
        }
        sinon.restore();
    });

    describe('parseProcStat()', () => {
        it('should parse aggregate and per-core counters and ignore other lines', () => {
            const parsed = CpuMonitor.parseProcStat(PROC_STAT);
            assert.deepStrictEqual(Object.keys(parsed).sort(), ['cpu', 'cpu0', 'cpu1', 'cpu2', 'cpu3']);
            // busy = user + nice + system + irq + softirq + steal, idle = idle + iowait
            assert.deepStrictEqual(parsed.cpu, {
                busy: 4705 + 356 + 584 + 277,
                total: 4705 + 356 + 584 + 3699176 + 23060 + 277
            });
            assert.deepStrictEqual(parsed.cpu0, {
                busy: 1393 + 280 + 384 + 168,
                total: 1393 + 280 + 384 + 924143 + 7215 + 168
            });
        });

        it('should accept Buffer', () => {
            assert.deepStrictEqual(
                CpuMonitor.parseProcStat(Buffer.from(PROC_STAT)),
                CpuMonitor.parseProcStat(PROC_STAT)
            );
        });

        it('should skip malformed lines', () => {
            const parsed = CpuMonitor.parseProcStat([
                'cpu 10 0 10 80',
                'cpu0 10 0 10',
                'cpu1 a b c d',
                'cpufreq 1 2 3 4',
                'cpu2 1 1 1 1',
                '',
                'garbage'
            ].join('\n'));
            assert.deepStrictEqual(parsed, {
                cpu: { busy: 20, total: 100 },
                cpu2: { busy: 3, total: 4 }
            });
        });

        it('should support old kernels without iowait/irq/softirq/steal columns', () => {
            assert.deepStrictEqual(
                CpuMonitor.parseProcStat('cpu 30 0 20 50'),
                { cpu: { busy: 50, total: 100 } }
            );
        });
    });

    describe('busyPercent()', () => {
        const prev = CpuMonitor.parseProcStat(makeProcStat([
            { busy: 0, idle: 0 }, { busy: 0, idle: 0 }, { busy: 0, idle: 0 }, { busy: 0, idle: 0 }
        ]));
        // cores 0 and 2 pegged (like TMM-pinned cores), cores 1 and 3 idle-ish
        const curr = CpuMonitor.parseProcStat(makeProcStat([
            { busy: 100, idle: 0 }, { busy: 10, idle: 90 }, { busy: 100, idle: 0 }, { busy: 30, idle: 70 }
        ]));

        it('should compute whole-system busy percent when no cores excluded', () => {
            assert.approximately(CpuMonitor.busyPercent(prev, curr, []), 60, 1e-9);
        });

        it('should compute busy percent over non-excluded cores only', () => {
            assert.approximately(CpuMonitor.busyPercent(prev, curr, [0, 2]), 20, 1e-9);
            assert.approximately(CpuMonitor.busyPercent(prev, curr, [1, 3]), 100, 1e-9);
        });

        it('should ignore cores missing from one of the snapshots', () => {
            const currNoCore3 = Object.assign({}, curr);
            delete currNoCore3.cpu3;
            assert.approximately(CpuMonitor.busyPercent(prev, currNoCore3, [0, 2]), 10, 1e-9);
        });

        it('should return -1 when not computable', () => {
            assert.deepStrictEqual(CpuMonitor.busyPercent(prev, prev, []), -1);
            assert.deepStrictEqual(CpuMonitor.busyPercent({}, curr, []), -1);
            assert.deepStrictEqual(CpuMonitor.busyPercent(prev, curr, [0, 1, 2, 3]), -1);
        });
    });

    describe('.constructor()', () => {
        it('should use default parameters', () => {
            cpuMon = new CpuMonitor(callback);

            assert.deepStrictEqual(cpuMon.checkInterval, 5);
            assert.deepStrictEqual(cpuMon.eventLoopLagThreshold, 1000);
            assert.deepStrictEqual(cpuMon.excludeCores, []);
            assert.deepStrictEqual(cpuMon.hostCpuThreshold, 85);
            assert.deepStrictEqual(cpuMon.releasePercent, 90);
            assert.deepStrictEqual(cpuMon.sustainedChecks, 3);
        });

        it('should use non-default parameters', () => {
            const excludeCores = [0, 2];
            cpuMon = new CpuMonitor(callback, {
                checkInterval: 10,
                eventLoopLagThreshold: 500,
                excludeCores,
                hostCpuThreshold: 70,
                releasePercent: 50,
                sustainedChecks: 1
            });
            excludeCores.push(4);

            assert.deepStrictEqual(cpuMon.checkInterval, 10);
            assert.deepStrictEqual(cpuMon.eventLoopLagThreshold, 500);
            assert.deepStrictEqual(cpuMon.excludeCores, [0, 2], 'should copy the list');
            assert.isFrozen(cpuMon.excludeCores);
            assert.deepStrictEqual(cpuMon.hostCpuThreshold, 70);
            assert.deepStrictEqual(cpuMon.releasePercent, 50);
            assert.deepStrictEqual(cpuMon.sustainedChecks, 1);
        });
    });

    describe('service activity', () => {
        let host;

        function createMonitor(options) {
            cpuMon = new CpuMonitor(callback, Object.assign({
                eventLoopLagThreshold: 0,
                logger: coreStub.logger.logger,
                now,
                readProcStat: host.read
            }, options || {}));
            return cpuMon.start();
        }

        beforeEach(() => {
            host = makeHost(4);
        });

        it('should report host CPU usage, event loop lag and process CPU usage every check interval', async () => {
            await createMonitor({ checkInterval: 2 });

            host.advance(40);
            clock.fakeClock.tick(1999);
            assert.isEmpty(results);

            clock.fakeClock.tick(1);
            assert.lengthOf(results, 1);

            const status = results[0];
            assert.isNumber(status.hrtimestamp);
            assert.deepStrictEqual(status.thresholdStatus, OK);
            assert.approximately(status.usage.hostCpu, 40, 1e-9);
            assert.deepStrictEqual(status.usage.eventLoopLag, 0);
            assert.isNumber(status.usage.processCpu);
            assert.isAtLeast(status.usage.processCpu, 0);

            host.advance(10);
            assert.approximately(nextCheck().usage.hostCpu, 10, 1e-9);
        });

        it('should flip state only after sustained checks above threshold', async () => {
            await createMonitor({ hostCpuThreshold: 80, sustainedChecks: 3 });

            host.advance(90);
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
            host.advance(90);
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
            host.advance(50); // streak broken
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
            host.advance(80); // equal to threshold counts as above
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
            host.advance(95);
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
            host.advance(95);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
        });

        it('should release state only after sustained checks below threshold * releasePercent', async () => {
            await createMonitor({ hostCpuThreshold: 80, releasePercent: 90, sustainedChecks: 2 });

            host.advance(100);
            nextCheck();
            host.advance(100);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);

            // release threshold is 72%: values between 72 and 80 keep the alert
            host.advance(75);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            host.advance(75);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            host.advance(72);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            host.advance(70);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            host.advance(90); // streak broken
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            host.advance(70);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            host.advance(10);
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
        });

        it('should ignore excluded cores (e.g. TMM-pinned cores)', async () => {
            await createMonitor({ excludeCores: [0, 2], hostCpuThreshold: 80, sustainedChecks: 1 });

            host.advance([100, 5, 100, 15]);
            const status = nextCheck();
            assert.approximately(status.usage.hostCpu, 10, 1e-9);
            assert.deepStrictEqual(status.thresholdStatus, OK);

            host.advance([100, 85, 100, 95]);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
        });

        it('should not use host CPU signal when threshold is 0', async () => {
            await createMonitor({ hostCpuThreshold: 0, sustainedChecks: 1 });

            for (let i = 0; i < 5; i += 1) {
                host.advance(100);
                assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
            }
        });

        it('should flip state when event loop lag is above threshold', async () => {
            await createMonitor({ eventLoopLagThreshold: 1000, hostCpuThreshold: 0, sustainedChecks: 2 });

            extraLag += 999;
            let status = nextCheck();
            assert.deepStrictEqual(status.usage.eventLoopLag, 999);
            assert.deepStrictEqual(status.thresholdStatus, OK);

            extraLag += 1500;
            status = nextCheck();
            assert.deepStrictEqual(status.usage.eventLoopLag, 1500);
            assert.deepStrictEqual(status.thresholdStatus, OK);

            extraLag += 1000;
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);

            // release threshold is 900ms
            extraLag += 900;
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            extraLag += 899;
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);
            status = nextCheck(); // no lag
            assert.deepStrictEqual(status.usage.eventLoopLag, 0);
            assert.deepStrictEqual(status.thresholdStatus, OK);
        });

        it('should not use event loop lag signal when threshold is 0', async () => {
            await createMonitor({ eventLoopLagThreshold: 0, hostCpuThreshold: 0, sustainedChecks: 1 });

            extraLag += 60000;
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
        });

        it('should release state only when every enabled signal is below its release threshold', async () => {
            await createMonitor({ eventLoopLagThreshold: 1000, hostCpuThreshold: 80, sustainedChecks: 1 });

            host.advance(100);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);

            // CPU is fine, but restnoded is still starved
            host.advance(10);
            extraLag += 1200;
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);

            host.advance(10);
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
        });

        it('should report hostCpu = -1 and rely on other signals when unable to read /proc/stat', async () => {
            host.read = () => {
                throw new Error('ENOENT');
            };
            await createMonitor({ eventLoopLagThreshold: 1000, hostCpuThreshold: 80, sustainedChecks: 1 });

            let status = nextCheck();
            assert.deepStrictEqual(status.usage.hostCpu, -1);
            assert.deepStrictEqual(status.thresholdStatus, OK);

            extraLag += 2000;
            status = nextCheck();
            assert.deepStrictEqual(status.usage.hostCpu, -1);
            assert.deepStrictEqual(status.thresholdStatus, NOT_OK);
            assert.includeMatch(coreStub.logger.messages.debug, /Unable to read \/proc\/stat/);
        });

        it('should keep running when callback throws error', async () => {
            cpuMon = new CpuMonitor(() => {
                results.push(1);
                throw new Error('expected error');
            }, {
                logger: coreStub.logger.logger,
                now,
                readProcStat: host.read
            });
            await cpuMon.start();

            clock.fakeClock.tick(5000);
            clock.fakeClock.tick(5000);
            assert.lengthOf(results, 2);
            assert.includeMatch(coreStub.logger.messages.error, /Uncaught error on attempt to call CPU Monitor callback[\s\S]*expected error/);
        });

        it('should stop checks once stopped and reset state on restart', async () => {
            await createMonitor({ hostCpuThreshold: 80, sustainedChecks: 1 });

            host.advance(100);
            assert.deepStrictEqual(nextCheck().thresholdStatus, NOT_OK);

            await cpuMon.stop();
            clock.fakeClock.tick(60000);
            assert.lengthOf(results, 1, 'should not run checks once stopped');

            await cpuMon.start();
            // 75% is between release (72%) and threshold (80%) - would keep NOT_OK if state was not reset
            host.advance(75);
            assert.deepStrictEqual(nextCheck().thresholdStatus, OK);
        });
    });
});
