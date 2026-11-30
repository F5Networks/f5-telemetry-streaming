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

const APP_THRESHOLDS = rootDir.appImport('lib/constants').APP_THRESHOLDS;
const ResourceMonitor = rootDir.appImport('lib/resourceMonitor');

moduleCache.remember();

describe('Resource Monitor / Resource Monitor', () => {
    let appEvents;
    let clock;
    let configWorker;
    let coreStub;
    let resourceMonitor;
    let events;
    let psEvents;

    function eraseEvents() {
        events = {
            all: [],
            check: [],
            notOk: [],
            ok: []
        };
    }

    function processDeclaration(decl, sleepOpts, waitForConfig) {
        return Promise.all([
            configWorker.processDeclaration(decl),
            sleepOpts !== false
                ? clock.clockForward(
                    (sleepOpts || {}).time || 3000,
                    Object.assign({ promisify: true, delay: 1, repeat: 10 }, sleepOpts || {})
                )
                : Promise.resolve(),
            waitForConfig !== false
                ? appEvents.waitFor('resmon.config.applied')
                : Promise.resolve()
        ]);
    }

    before(() => {
        moduleCache.restore();
    });

    beforeEach(async () => {
        eraseEvents();
        psEvents = [];

        resourceMonitor = new ResourceMonitor();
        resourceMonitor.ee.on(APP_THRESHOLDS.MEMORY.STATE.NOT_OK, (stats) => {
            const evt = { name: 'notOk', stats };
            events.notOk.push(evt);
            events.all.push(evt);
        });
        resourceMonitor.ee.on(APP_THRESHOLDS.MEMORY.STATE.OK, (stats) => {
            const evt = { name: 'ok', stats };
            events.ok.push(evt);
            events.all.push(evt);
        });
        resourceMonitor.ee.on('memoryCheckStatus', (stats) => {
            const evt = { name: 'check', stats };
            events.check.push(evt);
            events.all.push(evt);
        });

        coreStub = stubs.default.coreStub({}, { logger: { ignoreLevelChange: false } });
        coreStub.utilMisc.generateUuid.numbersOnly = false;
        Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
            external: 10 * 1024 * 1024,
            heapTotal: 10 * 1024 * 1024,
            heapUsed: 10 * 1024 * 1024,
            rss: 10 * 1024 * 1024
        });
        coreStub.resourceMonitorUtils.osAvailableMem.free = 500;

        appEvents = coreStub.appEvents.appEvents;
        configWorker = coreStub.configWorker.configWorker;

        resourceMonitor.initialize(appEvents);
        appEvents.on('resmon.pstate', (getPState) => psEvents.push(getPState));

        await coreStub.startServices();
        await configWorker.cleanup();
    });

    afterEach(async () => {
        await resourceMonitor.destroy();
        await coreStub.destroyServices();

        appEvents.stop();
        sinon.restore();
    });

    describe('constructor', () => {
        it('should create a new instance', () => {
            assert.isTrue(resourceMonitor.restartsEnabled);
            assert.isFalse(resourceMonitor.isMemoryMonitorActive);
            assert.isNull(resourceMonitor.memoryState);
            assert.isTrue(resourceMonitor.isProcessingEnabled());
            assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                config: {},
                enabled: false,
                logging: {
                    freq: 10 * 1000,
                    lastMessage: 0,
                    level: 'debug'
                }
            });
        });
    });

    describe('lifecycle', () => {
        beforeEach(() => {
            clock = stubs.clock();
        });

        it('should ignore changes in configuration when destroyed', () => resourceMonitor.start()
            .then(() => {
                assert.lengthOf(psEvents, 1);
                assert.isTrue(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                return resourceMonitor.destroy();
            })
            .then(() => {
                assert.isTrue(resourceMonitor.isDestroyed());
                assert.isFalse(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                return processDeclaration({
                    class: 'Telemetry',
                    listener: {
                        class: 'Telemetry_Listener'
                    }
                }, {}, false);
            })
            .then(() => {
                assert.lengthOf(psEvents, 1);
                assert.isTrue(resourceMonitor.isDestroyed());
                assert.isFalse(resourceMonitor.isRunning());
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
            }));

        it('should start service without a configuration', () => resourceMonitor.start()
            .then(() => {
                assert.isTrue(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isNull(resourceMonitor.memoryState);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {},
                    enabled: false,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 0,
                        level: 'debug'
                    }
                });

                return clock.clockForward(30000, { promisify: true, once: true });
            })
            .then(() => {
                assert.isTrue(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isNull(resourceMonitor.memoryState);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                assert.isEmpty(events.all);
            }));

        it('should not generate log messages when log level is not debug or verbose', () => processDeclaration({
            class: 'Telemetry',
            listener: {
                class: 'Telemetry_Listener'
            }
        })
            .then(() => {
                assert.lengthOf(psEvents, 1);
                coreStub.logger.setLogLevel('verbose');
                coreStub.logger.removeAllMessages();

                return clock.clockForward(3000, { promisify: true, delay: 10, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(coreStub.logger.messages.warning);
                assert.isEmpty(coreStub.logger.messages.info);
                assert.isNotEmpty(coreStub.logger.messages.verbose);
                assert.isNotEmpty(coreStub.logger.messages.debug);
                assert.includeMatch(coreStub.logger.messages.verbose, /MEMORY_USAGE_BELOW_THRESHOLD/);
                assert.includeMatch(coreStub.logger.messages.debug, /MEMORY_USAGE_BELOW_THRESHOLD/);

                coreStub.logger.setLogLevel('debug');
                coreStub.logger.removeAllMessages();
                return clock.clockForward(3000, { promisify: true, delay: 10, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(coreStub.logger.messages.verbose);
                assert.isAbove(coreStub.logger.messages.debug.length, 2);
                assert.notIncludeMatch(coreStub.logger.messages.verbose, /MEMORY_USAGE_BELOW_THRESHOLD/);
                assert.includeMatch(coreStub.logger.messages.debug, /MEMORY_USAGE_BELOW_THRESHOLD/);

                coreStub.logger.setLogLevel('info');
                coreStub.logger.removeAllMessages();

                return clock.clockForward(3000, { promisify: true, delay: 10, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(coreStub.logger.messages.verbose);
                assert.isEmpty(coreStub.logger.messages.debug);
                coreStub.logger.setLogLevel('error');
                coreStub.logger.removeAllMessages();
                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        memoryMonitor: {
                            logLevel: 'error',
                            logFrequency: 30
                        }
                    },
                    listener: {
                        class: 'Telemetry_Listener'
                    }
                });
            })
            .then(() => {
                coreStub.logger.removeAllMessages();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 11 });
            })
            .then(() => {
                assert.lengthOf(psEvents, 1);
                assert.lengthOf(coreStub.logger.messages.error, 1);
                assert.isEmpty(coreStub.logger.messages.verbose);
                assert.isEmpty(coreStub.logger.messages.debug);

                assert.includeMatch(coreStub.logger.messages.error, /MEMORY_USAGE_BELOW_THRESHOLD/);
            }));

        it('should work according to declaration content', () => processDeclaration({
            class: 'Telemetry'
        })
            .then(() => {
                assert.isFalse(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isNull(resourceMonitor.memoryState);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {},
                    enabled: false,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 0,
                        level: 'debug'
                    }
                });

                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isNull(resourceMonitor.memoryState);
                assert.isEmpty(events.all);

                return processDeclaration({
                    class: 'Telemetry',
                    listener: {
                        class: 'Telemetry_Listener'
                    }
                });
            })
            .then(() => {
                assert.isTrue(resourceMonitor.isRunning());
                assert.isTrue(resourceMonitor.isMemoryMonitorActive);
                assert.isNotNull(resourceMonitor.memoryState);
                assert.isAbove(events.check.length, 15);
                assert.deepStrictEqual(
                    events.check[events.check.length - 1].stats,
                    resourceMonitor.memoryState
                );
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 30,
                        intervals: [
                            { interval: 1.5, usage: 50 },
                            { interval: 1, usage: 60 },
                            { interval: 0.8, usage: 70 },
                            { interval: 0.5, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 4096,
                        releasePercent: 90,
                        thresholdPercent: 90
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 85501,
                        level: 'debug'
                    }
                });

                return processDeclaration({
                    class: 'Telemetry'
                });
            })
            .then(() => {
                assert.isTrue(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isNull(resourceMonitor.memoryState);
                assert.isTrue(resourceMonitor.isProcessingEnabled());

                eraseEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isNull(resourceMonitor.memoryState);
                assert.isEmpty(events.all);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
            }));

        it('should use `warning` level when status changed', () => processDeclaration({
            class: 'Telemetry',
            listener: {
                class: 'Telemetry_Listener'
            }
        })
            .then(() => {
                assert.isNotEmpty(events.ok);
                assert.isEmpty(events.notOk);
                assert.isTrue(resourceMonitor.isProcessingEnabled());

                coreStub.logger.setLogLevel('info');
                coreStub.logger.removeAllMessages();
                eraseEvents();

                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 10000 * 1024 * 1024,
                    heapTotal: 10000 * 1024 * 1024,
                    heapUsed: 10000 * 1024 * 1024,
                    rss: 10000 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(events.ok);
                assert.isNotEmpty(events.notOk);
                assert.isFalse(resourceMonitor.isProcessingEnabled());

                assert.notIncludeMatch(coreStub.logger.messages.all, /MEMORY_USAGE_BELOW_THRESHOLD/);
                assert.includeMatch(coreStub.logger.messages.warning, /MEMORY_USAGE_ABOVE_THRESHOLD/);
                assert.notIncludeMatch(coreStub.logger.messages.info, /MEMORY_USAGE_ABOVE_THRESHOLD/);

                assert.deepStrictEqual(coreStub.logger.messages.all.reduce(
                    (a, v) => a + (/MEMORY_USAGE_ABOVE_THRESHOLD/.test(v) ? 1 : 0),
                    0
                ), 1);

                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 10 * 1024 * 1024,
                    heapTotal: 10 * 1024 * 1024,
                    heapUsed: 10 * 1024 * 1024,
                    rss: 10 * 1024 * 1024
                });

                coreStub.logger.removeAllMessages();
                eraseEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isNotEmpty(events.ok);
                assert.isTrue(resourceMonitor.isProcessingEnabled());

                assert.notIncludeMatch(coreStub.logger.messages.all, /MEMORY_USAGE_ABOVE_THRESHOLD/);
                assert.notIncludeMatch(coreStub.logger.messages.warning, /MEMORY_USAGE_BELOW_THRESHOLD/);
                assert.includeMatch(coreStub.logger.messages.info, /MEMORY_USAGE_BELOW_THRESHOLD/);

                assert.deepStrictEqual(coreStub.logger.messages.all.reduce(
                    (a, v) => a + (/MEMORY_USAGE_BELOW_THRESHOLD/.test(v) ? 1 : 0),
                    0
                ), 1);
            }));

        it('should apply custom configuration from declaration', () => processDeclaration({
            class: 'Telemetry'
        })
            .then(() => processDeclaration({
                class: 'Telemetry',
                controls: {
                    class: 'Controls',
                    memoryThresholdPercent: 90,
                    memoryMonitor: {
                        provisionedMemory: 500
                    }
                }
            }))
            .then(() => {
                assert.isFalse(resourceMonitor.isRunning());
                assert.isFalse(resourceMonitor.isMemoryMonitorActive);
                assert.isNull(resourceMonitor.memoryState);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
            })
            .then(() => processDeclaration({
                class: 'Telemetry',
                listener: {
                    class: 'Telemetry_Listener'
                },
                controls: {
                    class: 'Controls',
                    memoryThresholdPercent: 90,
                    memoryMonitor: {
                        provisionedMemory: 500,
                        thresholdReleasePercent: 80
                    }
                }
            }))
            .then(() => {
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 30,
                        intervals: [
                            { interval: 1.5, usage: 50 },
                            { interval: 1, usage: 60 },
                            { interval: 0.8, usage: 70 },
                            { interval: 0.5, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 500,
                        releasePercent: 80,
                        thresholdPercent: 90
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 85501,
                        level: 'debug'
                    }
                });
                eraseEvents();
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 400 * 1024 * 1024,
                    heapTotal: 400 * 1024 * 1024,
                    heapUsed: 400 * 1024 * 1024,
                    rss: 400 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isEmpty(events.ok);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 460 * 1024 * 1024,
                    heapTotal: 460 * 1024 * 1024,
                    heapUsed: 460 * 1024 * 1024,
                    rss: 460 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isNotEmpty(events.notOk);
                assert.isEmpty(events.ok);
                assert.isFalse(resourceMonitor.isProcessingEnabled());
                eraseEvents();
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 400 * 1024 * 1024,
                    heapTotal: 400 * 1024 * 1024,
                    heapUsed: 400 * 1024 * 1024,
                    rss: 400 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isEmpty(events.ok);
                assert.isFalse(resourceMonitor.isProcessingEnabled());
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 300 * 1024 * 1024,
                    heapTotal: 300 * 1024 * 1024,
                    heapUsed: 300 * 1024 * 1024,
                    rss: 300 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isNotEmpty(events.ok);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                eraseEvents();
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 400 * 1024 * 1024,
                    heapTotal: 400 * 1024 * 1024,
                    heapUsed: 400 * 1024 * 1024,
                    rss: 400 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isEmpty(events.ok);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                return processDeclaration({
                    class: 'Telemetry',
                    listener: {
                        class: 'Telemetry_Listener'
                    },
                    controls: {
                        class: 'Controls',
                        memoryThresholdPercent: 90,
                        memoryMonitor: {
                            provisionedMemory: 500,
                            memoryThresholdPercent: 70
                        }
                    }
                });
            })
            .then(() => {
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 30,
                        intervals: [
                            { interval: 1.5, usage: 50 },
                            { interval: 1, usage: 60 },
                            { interval: 0.8, usage: 70 },
                            { interval: 0.5, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 500,
                        releasePercent: 90,
                        thresholdPercent: 70
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 264001,
                        level: 'debug'
                    }
                });
                assert.isNotEmpty(events.notOk);
                assert.isEmpty(events.ok);
                assert.isFalse(resourceMonitor.isProcessingEnabled());
                eraseEvents();
            })
            .then(() => processDeclaration({
                class: 'Telemetry',
                listener: {
                    class: 'Telemetry_Listener'
                },
                controls: {
                    class: 'Controls',
                    memoryThresholdPercent: 50,
                    memoryMonitor: {
                        provisionedMemory: 500
                    }
                }
            }))
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isEmpty(events.ok);
                assert.isFalse(resourceMonitor.isProcessingEnabled());
            })
            .then(() => processDeclaration({
                class: 'Telemetry',
                listener: {
                    class: 'Telemetry_Listener'
                },
                controls: {
                    class: 'Controls',
                    memoryThresholdPercent: 90,
                    memoryMonitor: {
                        provisionedMemory: 500
                    }
                }
            }))
            .then(() => {
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 30,
                        intervals: [
                            { interval: 1.5, usage: 50 },
                            { interval: 1, usage: 60 },
                            { interval: 0.8, usage: 70 },
                            { interval: 0.5, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 500,
                        releasePercent: 90,
                        thresholdPercent: 90
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 323201,
                        level: 'debug'
                    }
                });
                assert.isEmpty(events.notOk);
                assert.isNotEmpty(events.ok);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
            }));

        it('should log a message when provisioned is more that configured', () => {
            coreStub.utilMisc.getRuntimeInfo.maxHeapSize = 1000;
            return processDeclaration({
                class: 'Telemetry',
                listener: {
                    class: 'Telemetry_Listener'
                },
                controls: {
                    class: 'Controls',
                    memoryThresholdPercent: 100,
                    memoryMonitor: {
                        provisionedMemory: 1300,
                        interval: 'aggressive'
                    }
                }
            })
                .then(() => {
                    assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                        config: {
                            freeMemoryLimit: 30,
                            intervals: [
                                { interval: 0.5, usage: 50 },
                                { interval: 0.4, usage: 60 },
                                { interval: 0.3, usage: 70 },
                                { interval: 0.2, usage: 80 },
                                { interval: 0.2, usage: 90 },
                                { interval: 0.1, usage: 100 }
                            ],
                            provisioned: 1000,
                            releasePercent: 90,
                            thresholdPercent: 100
                        },
                        enabled: false,
                        logging: {
                            freq: 10 * 1000,
                            lastMessage: 0,
                            level: 'debug'
                        }
                    });
                    assert.includeMatch(coreStub.logger.messages.all, /Please, adjust memory limit/);
                    assert.includeMatch(coreStub.logger.messages.all, /More frequent Memory Monior checks are enabled/);
                    assert.includeMatch(coreStub.logger.messages.all, /Disabling Memory Monitor due high threshold percent value/);
                    assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig.config.provisioned, 1000);
                    assert.isTrue(resourceMonitor.isProcessingEnabled());
                    return processDeclaration({
                        class: 'Telemetry',
                        listener: {
                            class: 'Telemetry_Listener'
                        },
                        controls: {
                            class: 'Controls',
                            memoryMonitor: {
                                provisionedMemory: 1300,
                                memoryThresholdPercent: 100
                            }
                        }
                    });
                })
                .then(() => {
                    assert.includeMatch(coreStub.logger.messages.all, /Please, adjust memory limit/);
                    assert.includeMatch(coreStub.logger.messages.all, /Disabling Memory Monitor due high threshold percent value/);
                    assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig.config.provisioned, 1000);
                    assert.isTrue(resourceMonitor.isProcessingEnabled());
                });
        });

        it('should notify when not enough OS free memory', () => processDeclaration({
            class: 'Telemetry',
            listener: {
                class: 'Telemetry_Listener'
            },
            controls: {
                class: 'Controls',
                memoryMonitor: {
                    osFreeMemory: 50,
                    interval: 'aggressive',
                    memoryThresholdPercent: 80
                }
            }
        })
            .then(() => {
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 50,
                        intervals: [
                            { interval: 0.5, usage: 50 },
                            { interval: 0.4, usage: 60 },
                            { interval: 0.3, usage: 70 },
                            { interval: 0.2, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 4096,
                        releasePercent: 90,
                        thresholdPercent: 80
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 23501,
                        level: 'debug'
                    }
                });
                assert.isEmpty(events.notOk);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                eraseEvents();
                coreStub.resourceMonitorUtils.osAvailableMem.free = 40;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isNotEmpty(events.notOk);
                assert.isFalse(resourceMonitor.isProcessingEnabled());
                eraseEvents();
                coreStub.resourceMonitorUtils.osAvailableMem.free = 400;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isNotEmpty(events.ok);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                eraseEvents();
                return processDeclaration({
                    class: 'Telemetry',
                    listener: {
                        class: 'Telemetry_Listener'
                    },
                    controls: {
                        class: 'Controls',
                        memoryMonitor: {
                            interval: 'aggressive',
                            memoryThresholdPercent: 80
                        }
                    }
                });
            })
            .then(() => {
                assert.isEmpty(events.notOk);
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isNotEmpty(events.notOk);
                assert.isFalse(resourceMonitor.isProcessingEnabled());
                eraseEvents();
                coreStub.resourceMonitorUtils.osAvailableMem.free = 400;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(resourceMonitor.isProcessingEnabled());
                assert.isEmpty(events.notOk);
                assert.isNotEmpty(events.ok);
            }));

        it('should update check intervals according to declaration', () => processDeclaration({
            class: 'Telemetry',
            listener: {
                class: 'Telemetry_Listener'
            },
            controls: {
                class: 'Controls',
                logLevel: 'verbose'
            }
        })
            .then(() => {
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 30,
                        intervals: [
                            { interval: 1.5, usage: 50 },
                            { interval: 1, usage: 60 },
                            { interval: 0.8, usage: 70 },
                            { interval: 0.5, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 4096,
                        releasePercent: 90,
                        thresholdPercent: 90
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 25501,
                        level: 'debug'
                    }
                });
                eraseEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                // default interval is 1.5 for low pressure. for 30seconds we should have at least 10
                assert.isBelow(events.check.length, 25);
                eraseEvents();
                return processDeclaration({
                    class: 'Telemetry',
                    listener: {
                        class: 'Telemetry_Listener'
                    },
                    controls: {
                        class: 'Controls',
                        logLevel: 'verbose',
                        memoryMonitor: {
                            interval: 'aggressive'
                        }
                    }
                });
            })
            .then(() => {
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 30,
                        intervals: [
                            { interval: 0.5, usage: 50 },
                            { interval: 0.4, usage: 60 },
                            { interval: 0.3, usage: 70 },
                            { interval: 0.2, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 4096,
                        releasePercent: 90,
                        thresholdPercent: 90
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 87001,
                        level: 'debug'
                    }
                });
                eraseEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                // default interval is 0.5 for low pressure. for 30seconds we should have at least 20
                assert.isAbove(events.check.length, 35);
                eraseEvents();
                return processDeclaration({
                    class: 'Telemetry',
                    listener: {
                        class: 'Telemetry_Listener'
                    },
                    controls: {
                        class: 'Controls',
                        logLevel: 'verbose',
                        memoryMonitor: {
                            interval: 'default'
                        }
                    }
                });
            })
            .then(() => {
                assert.deepStrictEqual(resourceMonitor.memoryMonitorConfig, {
                    config: {
                        freeMemoryLimit: 30,
                        intervals: [
                            { interval: 1.5, usage: 50 },
                            { interval: 1, usage: 60 },
                            { interval: 0.8, usage: 70 },
                            { interval: 0.5, usage: 80 },
                            { interval: 0.2, usage: 90 },
                            { interval: 0.1, usage: 100 }
                        ],
                        provisioned: 4096,
                        releasePercent: 90,
                        thresholdPercent: 90
                    },
                    enabled: true,
                    logging: {
                        freq: 10 * 1000,
                        lastMessage: 148501,
                        level: 'debug'
                    }
                });
                eraseEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                // default interval is 0.5 for low pressure. for 30seconds we should have at least 20
                assert.isBelow(events.check.length, 25);
            }));
    });

    describe('ProcessingState', () => {
        let cbEvents;
        let onDisableCb;
        let onEnableCb;
        let ps;

        function eraseCbEvents() {
            cbEvents = {
                onDisable: [],
                onEnable: []
            };
        }

        beforeEach(() => {
            clock = stubs.clock();
            ps = null;

            onDisableCb = () => {
                const memState = ps.memoryState;
                assert.deepStrictEqual(memState.thresholdStatus, APP_THRESHOLDS.MEMORY.STATE.NOT_OK);
                cbEvents.onDisable.push(memState);
            };
            onEnableCb = () => {
                const memState = ps.destroyed === false && ps.memoryState;
                if (memState) {
                    assert.deepStrictEqual(memState.thresholdStatus, APP_THRESHOLDS.MEMORY.STATE.OK);
                }
                cbEvents.onEnable.push(memState);
            };

            appEvents.on('resmon.pstate', (getPState) => {
                assert.isNull(ps, 'should not raise event more than once');
                ps = getPState(onEnableCb, onDisableCb);
                assert.isFalse(ps.destroyed);
            });

            eraseCbEvents();
            return resourceMonitor.start();
        });

        it('should allow processing once created', () => {
            assert.lengthOf(psEvents, 1);
            assert.isTrue(ps.enabled);

            return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 })
                .then(() => {
                    assert.isTrue(ps.enabled);
                    assert.isEmpty(cbEvents.onDisable);
                    assert.lengthOf(cbEvents.onEnable, 1);
                });
        });

        it('should change state according to memory usage', () => processDeclaration({
            class: 'Telemetry',
            controls: {
                class: 'Controls',
                memoryMonitor: {
                    provisionedMemory: 300,
                    memoryThresholdPercent: 90
                }
            },
            listener: {
                class: 'Telemetry_Listener'
            }
        })
            .then(() => {
                assert.isTrue(ps.enabled);
                // should not call callbacks if enabled already
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isEmpty(cbEvents.onDisable);
                assert.isNotEmpty(events.all);
                eraseCbEvents();

                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 290 * 1024 * 1024,
                    heapTotal: 290 * 1024 * 1024,
                    heapUsed: 290 * 1024 * 1024,
                    rss: 290 * 1024 * 1024
                });

                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            }));

        it('should change state according to memory usage', () => processDeclaration({
            class: 'Telemetry',
            controls: {
                class: 'Controls',
                memoryMonitor: {
                    provisionedMemory: 300,
                    memoryThresholdPercent: 90
                }
            },
            listener: {
                class: 'Telemetry_Listener'
            }
        })
            .then(() => {
                assert.isTrue(ps.enabled);
                // should not call callbacks if enabled already
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isEmpty(cbEvents.onDisable);
                assert.isNotEmpty(events.all);
                eraseCbEvents();
            })
            .then(() => {
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 290 * 1024 * 1024,
                    heapTotal: 290 * 1024 * 1024,
                    heapUsed: 290 * 1024 * 1024,
                    rss: 290 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 100 * 1024 * 1024,
                    heapTotal: 100 * 1024 * 1024,
                    heapUsed: 100 * 1024 * 1024,
                    rss: 100 * 1024 * 1024
                });
                eraseCbEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onDisable);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onDisable);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isNotEmpty(events.all);

                eraseCbEvents();
                coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                coreStub.resourceMonitorUtils.osAvailableMem.free = 500;
                eraseCbEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onDisable);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onDisable);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            }));

        it('should enable processing when memory monitor deactivated', () => processDeclaration({
            class: 'Telemetry',
            controls: {
                class: 'Controls',
                memoryMonitor: {
                    provisionedMemory: 300,
                    memoryThresholdPercent: 90
                }
            },
            listener: {
                class: 'Telemetry_Listener'
            }
        })
            .then(() => {
                assert.isTrue(ps.enabled);
                // should not call callbacks if enabled already
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isEmpty(cbEvents.onDisable);
                assert.isNotEmpty(events.all);
                eraseCbEvents();

                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        memoryMonitor: {
                            provisionedMemory: 300,
                            memoryThresholdPercent: 90
                        }
                    }
                });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.isEmpty(cbEvents.onDisable);
                assert.isNotEmpty(events.all);
                eraseEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.isEmpty(cbEvents.onDisable);
                assert.isEmpty(events.all);
                coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.isEmpty(cbEvents.onDisable);
                assert.isEmpty(events.all);

                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        memoryMonitor: {
                            provisionedMemory: 300,
                            memoryThresholdPercent: 90
                        }
                    },
                    listener: {
                        class: 'Telemetry_Listener'
                    }
                });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);

                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        memoryMonitor: {
                            provisionedMemory: 300,
                            memoryThresholdPercent: 90
                        }
                    }
                });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
            }));

        it('should enable processing when memory monitor deactivated (high mem usage)', () => processDeclaration({
            class: 'Telemetry',
            controls: {
                class: 'Controls',
                memoryMonitor: {
                    provisionedMemory: 300,
                    memoryThresholdPercent: 90
                }
            },
            listener: {
                class: 'Telemetry_Listener'
            }
        })
            .then(() => {
                assert.lengthOf(psEvents, 1);
                assert.isTrue(ps.enabled);
                // should not call callbacks if enabled already
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isEmpty(cbEvents.onDisable);
                assert.isNotEmpty(events.all);
                eraseCbEvents();
                coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);

                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        memoryMonitor: {
                            provisionedMemory: 300,
                            memoryThresholdPercent: 90
                        }
                    }
                });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
                eraseEvents();
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isEmpty(events.all);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isEmpty(events.all);
                eraseCbEvents();

                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        memoryMonitor: {
                            provisionedMemory: 300,
                            memoryThresholdPercent: 90
                        }
                    },
                    listener: {
                        class: 'Telemetry_Listener'
                    }
                });
            })
            .then(() => {
                assert.lengthOf(psEvents, 1);
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                assert.isNotEmpty(events.all);
            }));

        it('should enable processing once resource monitor destroyed', () => {
            coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
            return processDeclaration({
                class: 'Telemetry',
                controls: {
                    class: 'Controls',
                    logLevel: 'verbose',
                    memoryMonitor: {
                        provisionedMemory: 300,
                        memoryThresholdPercent: 90
                    }
                },
                listener: {
                    class: 'Telemetry_Listener'
                }
            })
                .then(() => {
                    assert.lengthOf(psEvents, 1);
                    assert.isFalse(ps.enabled);
                    assert.lengthOf(cbEvents.onEnable, 1);
                    assert.lengthOf(cbEvents.onDisable, 1);
                    assert.isNotEmpty(events.all);
                    eraseCbEvents();
                    return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
                })
                .then(() => {
                    assert.isFalse(ps.enabled);
                    assert.isEmpty(cbEvents.onEnable);
                    assert.isEmpty(cbEvents.onDisable);
                    assert.isNotEmpty(events.all);
                    return resourceMonitor.destroy();
                })
                .then(() => clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 }))
                .then(() => {
                    assert.isTrue(ps.enabled);
                    assert.lengthOf(cbEvents.onEnable, 1);
                    assert.isEmpty(cbEvents.onDisable);
                    assert.isNotEmpty(events.all);
                });
        });

        it('should enable/disable processing according to the state', () => processDeclaration({
            class: 'Telemetry',
            controls: {
                class: 'Controls',
                logLevel: 'verbose',
                memoryMonitor: {
                    provisionedMemory: 300,
                    memoryThresholdPercent: 90
                }
            }
        })
            .then(() => clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 }))
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.isEmpty(cbEvents.onDisable);
                eraseCbEvents();
                coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.isEmpty(cbEvents.onDisable);
                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        logLevel: 'verbose',
                        memoryMonitor: {
                            provisionedMemory: 300,
                            memoryThresholdPercent: 90
                        }
                    },
                    listener: {
                        class: 'Telemetry_Listener'
                    }
                });
            })
            .then(() => clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 }))
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.isEmpty(cbEvents.onEnable);
                assert.lengthOf(cbEvents.onDisable, 1);
                coreStub.resourceMonitorUtils.osAvailableMem.free = 500;
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.lengthOf(cbEvents.onDisable, 1);
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.lengthOf(cbEvents.onDisable, 1);
                Object.assign(coreStub.resourceMonitorUtils.appMemoryUsage, {
                    external: 340 * 1024 * 1024,
                    heapTotal: 340 * 1024 * 1024,
                    heapUsed: 340 * 1024 * 1024,
                    rss: 340 * 1024 * 1024
                });
                return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
            })
            .then(() => {
                assert.isFalse(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 1);
                assert.lengthOf(cbEvents.onDisable, 2);

                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        logLevel: 'verbose',
                        memoryMonitor: {
                            provisionedMemory: 500,
                            memoryThresholdPercent: 90
                        }
                    },
                    listener: {
                        class: 'Telemetry_Listener'
                    }
                });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 2);
                assert.lengthOf(cbEvents.onDisable, 2);

                return processDeclaration({
                    class: 'Telemetry',
                    controls: {
                        class: 'Controls',
                        logLevel: 'verbose',
                        memoryMonitor: {
                            provisionedMemory: 500,
                            memoryThresholdPercent: 90
                        }
                    }
                });
            })
            .then(() => {
                assert.isTrue(ps.enabled);
                assert.lengthOf(cbEvents.onEnable, 2);
                assert.lengthOf(cbEvents.onDisable, 2);
            }));

        it('should restart destroyed instance and restore config', () => {
            let oldPs;
            return processDeclaration({
                class: 'Telemetry',
                controls: {
                    class: 'Controls',
                    logLevel: 'verbose',
                    memoryMonitor: {
                        provisionedMemory: 300,
                        memoryThresholdPercent: 90
                    }
                }
            })
                .then(() => clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 }))
                .then(() => {
                    assert.isTrue(ps.enabled);
                    assert.lengthOf(cbEvents.onEnable, 1);
                    assert.isEmpty(cbEvents.onDisable);
                    eraseCbEvents();

                    return processDeclaration({
                        class: 'Telemetry',
                        controls: {
                            class: 'Controls',
                            logLevel: 'verbose',
                            memoryMonitor: {
                                provisionedMemory: 300,
                                memoryThresholdPercent: 90
                            }
                        },
                        listener: {
                            class: 'Telemetry_Listener'
                        }
                    });
                })
                .then(() => {
                    assert.isTrue(ps.enabled);
                    assert.isEmpty(cbEvents.onEnable);
                    assert.isEmpty(cbEvents.onDisable);
                    coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
                    return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
                })
                .then(() => {
                    assert.isFalse(ps.enabled);
                    assert.isEmpty(cbEvents.onEnable);
                    assert.lengthOf(cbEvents.onDisable, 1);
                    coreStub.resourceMonitorUtils.osAvailableMem.free = 500;
                    return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
                })
                .then(() => {
                    assert.isTrue(ps.enabled);
                    assert.lengthOf(cbEvents.onEnable, 1);
                    assert.lengthOf(cbEvents.onDisable, 1);
                    assert.isFalse(ps.destroyed);
                    eraseCbEvents();
                    return resourceMonitor.destroy();
                })
                .then(() => {
                    assert.isTrue(ps.enabled);
                    assert.isEmpty(cbEvents.onEnable);
                    assert.isEmpty(cbEvents.onDisable);
                    assert.isTrue(ps.destroyed);
                    assert.doesNotThrow(() => ps.destroy());

                    oldPs = ps;
                    ps = null;
                    coreStub.resourceMonitorUtils.osAvailableMem.free = 20;
                    eraseCbEvents();

                    resourceMonitor.initialize(appEvents);
                    return Promise.all([
                        resourceMonitor.restart(),
                        clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 })
                    ]);
                })
                .then(() => {
                    assert.ok(oldPs !== ps);
                    assert.isTrue(ps.enabled);
                    assert.isTrue(oldPs.enabled);

                    // should enable at start
                    assert.lengthOf(cbEvents.onEnable, 1);
                    assert.lengthOf(cbEvents.onDisable, 0);

                    coreStub.resourceMonitorUtils.osAvailableMem.free = 500;
                    return clock.clockForward(3000, { promisify: true, delay: 1, repeat: 10 });
                })
                .then(() => {
                    assert.isTrue(ps.enabled);
                    assert.isTrue(oldPs.enabled);
                    // should not call destroyed PS instance
                    assert.lengthOf(cbEvents.onEnable, 1);
                    assert.lengthOf(cbEvents.onDisable, 0);
                });
        });
    });

    describe('CPU Monitor', () => {
        let busyPct;
        let cpuEvents;
        let gates;
        let jiffies;

        function declaration(cpuMonitor, withComponents = true) {
            const decl = {
                class: 'Telemetry',
                controls: {
                    class: 'Controls',
                    logLevel: 'debug'
                }
            };
            if (withComponents) {
                decl.listener = { class: 'Telemetry_Listener' };
            }
            if (cpuMonitor) {
                decl.controls.cpuMonitor = cpuMonitor;
            }
            return decl;
        }

        function forwardChecks(numOfChecks) {
            return clock.clockForward(5000, { promisify: true, delay: 1, repeat: numOfChecks });
        }

        function lastGate() {
            return gates[gates.length - 1];
        }

        beforeEach(() => {
            clock = stubs.clock();
            busyPct = 0;
            cpuEvents = { notOk: [], ok: [] };
            gates = [];
            jiffies = { busy: 0, idle: 0 };

            appEvents.on('resmon.cpuGate', (gate) => gates.push(gate));
            resourceMonitor.ee.on(APP_THRESHOLDS.CPU.STATE.NOT_OK, (stats) => cpuEvents.notOk.push(stats));
            resourceMonitor.ee.on(APP_THRESHOLDS.CPU.STATE.OK, (stats) => cpuEvents.ok.push(stats));

            // every read moves host's counters by 100 jiffies, `busyPct` of them busy
            coreStub.utilMisc.fs.promise.readFileSync.withArgs('/proc/stat').callsFake(() => {
                jiffies.busy += busyPct;
                jiffies.idle += 100 - busyPct;
                return `cpu  ${jiffies.busy} 0 0 ${jiffies.idle} 0 0 0 0 0 0\ncpu0 ${jiffies.busy} 0 0 ${jiffies.idle} 0 0 0 0 0 0\n`;
            });
        });

        it('should publish no gate when CPU Monitor not configured', async () => {
            await processDeclaration(declaration());

            assert.isTrue(resourceMonitor.isRunning());
            assert.isFalse(resourceMonitor.isCpuMonitorActive);
            assert.isNull(resourceMonitor.cpuState);
            assert.isFalse(resourceMonitor.cpuMonitorConfig.enabled);
            assert.isAbove(gates.length, 0);
            assert.isNull(lastGate());
        });

        it('should publish no gate when CPU Monitor disabled', async () => {
            await processDeclaration(declaration({ enabled: false, hostCpuThresholdPercent: 1 }));

            assert.isFalse(resourceMonitor.isCpuMonitorActive);
            assert.isFalse(resourceMonitor.cpuMonitorConfig.enabled);
            assert.isNull(lastGate());
        });

        it('should start CPU Monitor with default settings and publish gate', async () => {
            await processDeclaration(declaration({ enabled: true }));

            assert.isTrue(resourceMonitor.isCpuMonitorActive);
            assert.deepStrictEqual(resourceMonitor.cpuMonitorConfig, {
                config: {
                    checkInterval: 5,
                    eventLoopLagThreshold: 1000,
                    excludeCores: [],
                    hostCpuThreshold: 85,
                    releasePercent: 90,
                    sustainedChecks: 3
                },
                deferInterval: 60,
                enabled: true,
                logLevel: 'debug',
                maxDeferrals: 5
            });

            const gate = lastGate();
            assert.isObject(gate);
            assert.isFrozen(gate);
            assert.deepStrictEqual(gate.deferInterval, 60);
            assert.deepStrictEqual(gate.maxDeferrals, 5);
            assert.isTrue(gate.allowed());
            assert.includeMatch(coreStub.logger.messages.info, /CPU threshold: 85% \(excluded cores: \[\]\)/);
        });

        it('should apply non-default settings', async () => {
            await processDeclaration(declaration({
                enabled: true,
                checkInterval: 10,
                deferInterval: 120,
                eventLoopLagThreshold: 0,
                excludeCores: [0, 2],
                hostCpuThresholdPercent: 70,
                logLevel: 'info',
                maxDeferrals: 0,
                sustainedChecks: 1,
                thresholdReleasePercent: 50
            }));

            assert.deepStrictEqual(resourceMonitor.cpuMonitorConfig, {
                config: {
                    checkInterval: 10,
                    eventLoopLagThreshold: 0,
                    excludeCores: [0, 2],
                    hostCpuThreshold: 70,
                    releasePercent: 50,
                    sustainedChecks: 1
                },
                deferInterval: 120,
                enabled: true,
                logLevel: 'info',
                maxDeferrals: 0
            });
            assert.deepStrictEqual(lastGate().deferInterval, 120);
            assert.deepStrictEqual(lastGate().maxDeferrals, 0);
        });

        it('should close gate while CPU usage is above threshold and open it once released', async () => {
            await processDeclaration(declaration({ enabled: true, eventLoopLagThreshold: 0 }));
            const gate = lastGate();
            assert.isTrue(gate.allowed());
            assert.lengthOf(cpuEvents.notOk, 0);
            coreStub.logger.removeAllMessages();

            busyPct = 100;
            await forwardChecks(4);

            assert.lengthOf(cpuEvents.notOk, 1);
            assert.isFalse(gate.allowed());
            assert.strictEqual(lastGate(), gate, 'should not publish new gate on state change');
            assert.match(gate.reason(), /hostCpu=100.00%, eventLoopLag=\d+ms/);
            assert.deepStrictEqual(resourceMonitor.cpuState.thresholdStatus, APP_THRESHOLDS.CPU.STATE.NOT_OK);
            assert.includeMatch(
                coreStub.logger.messages.warning,
                /CPU_USAGE: \(hostCpu=100.00, eventLoopLag=\d+, processCpu=[\d.]+\), STATUS = CPU_USAGE_ABOVE_THRESHOLD/
            );
            assert.isTrue(resourceMonitor.isProcessingEnabled(), 'should not affect data processing');

            const okEvents = cpuEvents.ok.length;
            busyPct = 10;
            await forwardChecks(4);

            assert.lengthOf(cpuEvents.ok, okEvents + 1);
            assert.isTrue(gate.allowed());
            assert.includeMatch(coreStub.logger.messages.info, /STATUS = CPU_USAGE_BELOW_THRESHOLD/);
        });

        it('should remove gate when CPU Monitor disabled by new declaration', async () => {
            await processDeclaration(declaration({ enabled: true, eventLoopLagThreshold: 0, sustainedChecks: 1 }));
            const gate = lastGate();

            busyPct = 100;
            await forwardChecks(2);
            assert.isFalse(gate.allowed());

            await processDeclaration(declaration());

            assert.isFalse(resourceMonitor.isCpuMonitorActive);
            assert.isNull(lastGate());
            assert.isNull(resourceMonitor.cpuState);
            assert.isTrue(gate.allowed(), 'stale gate should not block pollers');
        });

        it('should disable CPU Monitor when both signals are disabled', async () => {
            await processDeclaration(declaration({
                enabled: true,
                eventLoopLagThreshold: 0,
                hostCpuThresholdPercent: 0
            }));

            assert.isFalse(resourceMonitor.isCpuMonitorActive);
            assert.isFalse(resourceMonitor.cpuMonitorConfig.enabled);
            assert.isNull(lastGate());
            assert.includeMatch(coreStub.logger.messages.warning, /Disabling CPU Monitor: both/);
        });

        it('should not start CPU Monitor when there are no active components', async () => {
            await processDeclaration(declaration({ enabled: true }, false));

            assert.isFalse(resourceMonitor.isCpuMonitorActive);
            assert.isFalse(resourceMonitor.cpuMonitorConfig.enabled);
            assert.notOk(lastGate());
        });

        it('should remove gate on destroy', async () => {
            await processDeclaration(declaration({ enabled: true }));
            assert.isObject(lastGate());

            await resourceMonitor.destroy();

            assert.isFalse(resourceMonitor.isCpuMonitorActive);
            assert.isNull(lastGate());
        });
    });
});
