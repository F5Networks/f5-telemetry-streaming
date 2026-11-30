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
const schemaValidationUtil = require('@f5-telemetry-tests/unit-shared/schemaValidation');
const sinon = require('sinon');

const common = require('./common');

moduleCache.remember();

describe('Declarations -> Controls', () => {
    let coreStub;

    before(() => {
        moduleCache.restore();
    });

    beforeEach(async () => {
        coreStub = common.stubCoreModules();
        await coreStub.startServices();
    });

    afterEach(async () => {
        await coreStub.destroyServices();
        sinon.restore();
    });

    schemaValidationUtil.generateSchemaBasicTests(
        (decl) => validateMinimal(decl),
        {
            class: 'Controls'
        },
        [
            {
                property: 'logLevel',
                enumTests: {
                    allowed: ['verbose', 'debug', 'info', 'error'],
                    notAllowed: ['my-log-level', 'warning']
                },
                defaultValueTests: {
                    defaultValue: 'info'
                }
            },
            {
                property: 'debug',
                booleanTests: true,
                valueTests: {
                    invalid: 'debug'
                },
                defaultValueTests: {
                    defaultValue: false
                }
            },
            {
                property: 'listenerMode',
                enumTests: {
                    allowed: ['buffer', 'string'],
                    notAllowed: ['my-mode', 10]
                }
            },
            {
                property: 'listenerStrategy',
                enumTests: {
                    allowed: ['drop', 'ring'],
                    notAllowed: ['my-mode', 10]
                }
            },
            {
                property: 'memoryThresholdPercent',
                defaultValueTests: {
                    defaultValue: 90
                },
                numberRangeTests: {
                    minimum: 1,
                    maximum: 100
                }
            }
        ]
    );
    schemaValidationUtil.generateSchemaBasicTests(
        (decl) => validateMinimal(decl),
        {
            class: 'Controls',
            memoryMonitor: {
                memoryThresholdPercent: 10
            }
        },
        [
            {
                property: 'memoryMonitor',
                optionalPropTests: true,
                additionalPropsTests: {
                    allowed: {
                        interval: 'aggressive',
                        logFrequency: 10,
                        logLevel: 'debug',
                        osFreeMemory: 10,
                        provisionedMemory: 10
                    },
                    notAllowed: {
                        something: 'else'
                    }
                },
                defaultValueTests: {
                    defaultValue: undefined
                }
            },
            {
                property: 'memoryMonitor.interval',
                enumTests: {
                    allowed: ['default', 'aggressive'],
                    notAllowed: ['my-log-level', 'warning']
                },
                defaultValueTests: {
                    defaultValue: 'default'
                }
            },
            {
                property: 'memoryMonitor.logFrequency',
                defaultValueTests: {
                    defaultValue: 10
                },
                numberRangeTests: {
                    minimum: 1
                }
            },
            {
                property: 'memoryMonitor.logLevel',
                enumTests: {
                    allowed: ['verbose', 'debug', 'info', 'error'],
                    notAllowed: ['my-log-level', 'warning']
                },
                defaultValueTests: {
                    defaultValue: 'debug'
                }
            },
            {
                property: 'memoryMonitor.memoryThresholdPercent',
                defaultValueTests: {
                    defaultValue: undefined
                },
                numberRangeTests: {
                    minimum: 1,
                    maximum: 100
                }
            },
            {
                property: 'memoryMonitor.osFreeMemory',
                defaultValueTests: {
                    defaultValue: 30
                },
                numberRangeTests: {
                    minimum: 1
                }
            },
            {
                property: 'memoryMonitor.provisionedMemory',
                defaultValueTests: {
                    defaultValue: undefined
                },
                numberRangeTests: {
                    minimum: 1
                },
                valueTests: {
                    invalid: 1401,
                    valid: 1400
                }
            },
            {
                property: 'memoryMonitor.thresholdReleasePercent',
                defaultValueTests: {
                    defaultValue: 90
                },
                numberRangeTests: {
                    minimum: 1,
                    maximum: 100
                }
            }
        ]
    );

    schemaValidationUtil.generateSchemaBasicTests(
        (decl) => validateMinimal(decl),
        {
            class: 'Controls',
            cpuMonitor: {
                enabled: true
            }
        },
        [
            {
                property: 'cpuMonitor',
                optionalPropTests: true,
                additionalPropsTests: {
                    allowed: {
                        checkInterval: 5,
                        deferInterval: 60,
                        eventLoopLagThreshold: 1000,
                        excludeCores: [0, 2],
                        hostCpuThresholdPercent: 85,
                        logLevel: 'debug',
                        maxDeferrals: 5,
                        sustainedChecks: 3,
                        thresholdReleasePercent: 90
                    },
                    notAllowed: {
                        something: 'else'
                    }
                },
                defaultValueTests: {
                    defaultValue: undefined
                }
            },
            {
                property: 'cpuMonitor.enabled',
                booleanTests: true,
                defaultValueTests: {
                    defaultValue: false
                }
            },
            {
                property: 'cpuMonitor.checkInterval',
                defaultValueTests: {
                    defaultValue: 5
                },
                numberRangeTests: {
                    minimum: 1,
                    maximum: 60
                }
            },
            {
                property: 'cpuMonitor.deferInterval',
                defaultValueTests: {
                    defaultValue: 60
                },
                numberRangeTests: {
                    minimum: 10,
                    maximum: 3600
                }
            },
            {
                property: 'cpuMonitor.eventLoopLagThreshold',
                defaultValueTests: {
                    defaultValue: 1000
                },
                numberRangeTests: {
                    minimum: 0,
                    maximum: 60000
                }
            },
            {
                property: 'cpuMonitor.excludeCores',
                defaultValueTests: {
                    defaultValue: []
                },
                valueTests: {
                    invalid: [0, 0],
                    valid: [0, 2, 4]
                }
            },
            {
                property: 'cpuMonitor.excludeCores',
                ignoreOther: true,
                valueTests: {
                    invalid: [-1],
                    valid: []
                }
            },
            {
                property: 'cpuMonitor.excludeCores',
                ignoreOther: true,
                valueTests: {
                    invalid: ['core0'],
                    valid: [1]
                }
            },
            {
                property: 'cpuMonitor.hostCpuThresholdPercent',
                defaultValueTests: {
                    defaultValue: 85
                },
                numberRangeTests: {
                    minimum: 0,
                    maximum: 100
                }
            },
            {
                property: 'cpuMonitor.logLevel',
                enumTests: {
                    allowed: ['verbose', 'debug', 'info', 'error'],
                    notAllowed: ['my-log-level', 'warning']
                },
                defaultValueTests: {
                    defaultValue: 'debug'
                }
            },
            {
                property: 'cpuMonitor.maxDeferrals',
                defaultValueTests: {
                    defaultValue: 5
                },
                numberRangeTests: {
                    minimum: 0,
                    maximum: 100
                }
            },
            {
                property: 'cpuMonitor.sustainedChecks',
                defaultValueTests: {
                    defaultValue: 3
                },
                numberRangeTests: {
                    minimum: 1,
                    maximum: 60
                }
            },
            {
                property: 'cpuMonitor.thresholdReleasePercent',
                defaultValueTests: {
                    defaultValue: 90
                },
                numberRangeTests: {
                    minimum: 1,
                    maximum: 100
                }
            }
        ]
    );

    schemaValidationUtil.generateSchemaBasicTests(
        (decl) => validateMinimal(decl),
        {
            class: 'Controls',
            runtime: {
                maxHeapSize: 1500
            },
            memoryMonitor: {
                memoryThresholdPercent: 10
            }
        },
        [
            {
                property: 'memoryMonitor.provisionedMemory',
                ignoreOther: true,
                valueTests: {
                    invalid: 1501,
                    valid: 1401
                }
            },
            {
                property: 'memoryMonitor.provisionedMemory',
                ignoreOther: true,
                valueTests: {
                    invalid: 1601,
                    valid: 1500
                }
            }
        ]
    );

    schemaValidationUtil.generateSchemaBasicTests(
        (decl) => validateMinimal(decl),
        {
            class: 'Controls',
            runtime: {
                enableGC: true,
                maxHeapSize: 1400
            }
        },
        [
            {
                property: 'runtime',
                optionalPropTests: true,
                additionalPropsTests: {
                    allowed: {
                        enableGC: true,
                        maxHeapSize: 1400
                    },
                    notAllowed: {
                        something: 'else',
                        memoryAllocator: 'default'
                    }
                },
                defaultValueTests: {
                    defaultValue: undefined
                }
            },
            {
                property: 'runtime.enableGC',
                booleanTests: true,
                valueTests: {
                    invalid: 'debug'
                },
                defaultValueTests: {
                    defaultValue: false
                }
            },
            {
                property: 'runtime.maxHeapSize',
                numberRangeTests: {
                    minimum: 1400
                }
            },
            {
                property: 'runtime.httpTimeout',
                defaultValueTests: {
                    defaultValue: 60
                },
                numberRangeTests: {
                    minimum: 60,
                    maximum: 600
                }
            }
        ]
    );
});

function validateMinimal(controlsProps, expectedProps, addtlContext) {
    return common.validatePartOfIt(
        {
            class: 'Telemetry',
            controls: {
                class: 'Controls'
            }
        },
        'controls',
        controlsProps,
        {
            class: 'Controls'
        },
        expectedProps,
        addtlContext
    );
}
