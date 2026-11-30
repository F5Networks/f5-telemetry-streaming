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

/* eslint-disable no-unused-expressions, no-nested-ternary, prefer-template */
/* eslint-disable no-use-before-define */

const APP_THRESHOLDS = require('../constants').APP_THRESHOLDS;
const configUtil = require('../utils/config');
const miscUtil = require('../utils/misc');
const rmUtil = require('./utils');

const CpuMonitor = require('./cpuMonitor');
const MemoryMonitor = require('./memoryMonitor');
const psBuilder = require('./processingState');
const Service = require('../utils/service');

/**
 * @module resourceMonitor
 *
 * @typedef {import('../appEvents').ApplicationEvents} ApplicationEvents
 * @typedef {import('../utils/config').Configuration} Configuration
 * @typedef {import('./cpuMonitor').CpuCheckStatus} CpuCheckStatus
 * @typedef {import('./memoryMonitor').MemoryCheckStatus} MemoryCheckStatus
 * @typedef {import('./processingState').ProcessingState} ProcessingState
 */

class ServiceError extends Error {}

const EE_NAMESPACE = 'resmon';

/**
 * Resource Monitor Class
 *
 * NOTE:
 * instance will restore its configuration when destroy -> start/restart happened
 *
 * @fires config.applied
 * @fires cpuGate
 * @fires pstate
 */
class ResourceMonitorService extends Service {
    constructor() {
        super();
        this._cpuMonitorState = initialCpuMonitorState();
        this._memoryMonitorState = initialMemoryMonitorState();
    }

    /** @returns {boolean} true if CPU Monitor is running */
    get isCpuMonitorActive() {
        const cpuMonitor = this._cpuMonitorState.instance;
        return !!cpuMonitor && cpuMonitor.isRunning();
    }

    /** @returns {CpuMonitorLiveConfig} CPU Monitor config */
    get cpuMonitorConfig() {
        const cpuState = this._cpuMonitorState;
        return {
            config: cpuState.config,
            deferInterval: cpuState.deferInterval,
            enabled: cpuState.enabled,
            logLevel: cpuState.logLevel,
            maxDeferrals: cpuState.maxDeferrals
        };
    }

    /** @returns {CpuCheckStatus | null} most recent data about CPU usage */
    get cpuState() {
        return miscUtil.deepCopy(this._cpuMonitorState.recentUsage);
    }

    /** @returns {boolean} true if Memory Monitor is running */
    get isMemoryMonitorActive() {
        const memMonitor = this._memoryMonitorState.instance;
        return !!memMonitor && memMonitor.isRunning();
    }

    /** @returns {MemoryMontorLiveConfig} Memory Monitor config */
    get memoryMonitorConfig() {
        return {
            config: this._memoryMonitorState.config,
            enabled: this._memoryMonitorState.enabled,
            logging: this._memoryMonitorState.logging
        };
    }

    /** @returns {MemoryCheckStatus} most recent data about memory usage */
    get memoryState() {
        // making a copy ensures that any other piece of code to be able to modify this data
        return miscUtil.deepCopy(this._memoryMonitorState.recentUsage);
    }

    /**
     * Configure and start the service
     *
     * @fires pstate
     *
     * @param {function} onFatalError - function to call on fatal error to restart the service
     * @param {object} info - additional info
     * @param {boolean} info.coldStart - true if the service was started first time after creating or once destroyed
     * @param {boolean} info.restart - true if the service was started due calling `.restart()`.
     *  NOTE: set to `false` on cold start.
     */
    _onStart(onFatalError, info) {
        return (new Promise((resolve, reject) => {
            const memState = this._memoryMonitorState;
            if (memState.instance) {
                reject(new ServiceError('_memoryMonitorState.instance exists already!'));
            } else if (memState.enabled) {
                this.logger.debug('_onStart: Memory Monitor enabled, starting...');
                memState.instance = new MemoryMonitor(
                    memoryMonitorCb.bind(this),
                    Object.assign(miscUtil.deepCopy(memState.config), {
                        logger: this.logger
                    })
                );
                memState.instance.start()
                    .then(resolve, reject);
            } else {
                memState.recentUsage = null;
                this.logger.debug('_onStart: Memory Monitor disabled!');
                resolve();
            }
        }))
            .then(() => startCpuMonitor.call(this))
            // emit only once on cold start (application start)
            .then(() => info.coldStart && this.ee.safeEmitAsync(
                'pstate',
                (onEnable, onDisable) => psBuilder(this, onEnable, onDisable)
            ));
    }

    /**
     * Stop the service
     *
     * @param {object} info - additional info
     * @param {boolean} info.destroy - true if the service was stopped due calling `.destroy()`.
     * @param {boolean} info.restart - true if the service was started due calling `.restart()`.
     */
    _onStop(info) {
        const memState = this._memoryMonitorState;
        let stopRet;

        return stopCpuMonitor.call(this, info)
            .catch((error) => this.logger.exception('Uncaught error on attempt to stop CPU Monitor:', error))
            .then(() => {
                const memMon = memState.instance;
                if (memMon === null) {
                    return Promise.resolve();
                }

                memState.instance = null;
                if (info.destroy) {
                    this.logger.debug('Destroying Memory Monitor.');
                    return memMon.destroy();
                }

                this.logger.debug(
                    '_onStop: '
                    + ((info.restart && memState.enabled)
                        ? 'Restarting Memory Monitor to apply configuration.'
                        : 'Stopping Memory Monitor.')
                );
                return memMon.stop();
            })
            .then((success) => ({ success }), (error) => ({ error }))
            .then((ret) => {
                stopRet = ret;

                if (info.destroy || !memState.enabled) {
                    // clear recent usage stats when monitor disabled
                    memState.recentUsage = null;
                } // otherwise keep recent usage stats to provide seamless service

                if (info.destroy) {
                    return this.ee.safeEmitAsync('pstate.destroy');
                }
                if (!memState.enabled) {
                    // memory monitor disabled, need to re-enable processing (default state)
                    this.logger.warning('Re-enabling processing (memory monitor disabled).');
                    return this.ee.safeEmitAsync(APP_THRESHOLDS.MEMORY.STATE.OK, null);
                }
                // otherwise monitor will be restarted, keep current state
                return Promise.resolve();
            })
            .then(() => (
                stopRet.error
                    ? Promise.reject(stopRet.error)
                    : Promise.resolve(stopRet.success)));
    }

    /** @returns {Promise<boolean>} resolved with true when service destroyed or if it was destroyed already */
    destroy() {
        this._offConfigUpdates
            && this._offConfigUpdates.off()
            && (this._offConfigUpdates = null);

        return super.destroy()
            .then((ret) => {
                this._cpuMonitorState = initialCpuMonitorState();
                this._memoryMonitorState = initialMemoryMonitorState();

                // all listeners notified already, safe to remove
                this._offMyEvents
                    && this._offMyEvents.off()
                    && (this._offMyEvents = null);

                // free all pstate refts
                this.ee.removeAllListeners(APP_THRESHOLDS.MEMORY.STATE.NOT_OK);
                this.ee.removeAllListeners(APP_THRESHOLDS.MEMORY.STATE.OK);
                this.ee.removeAllListeners('pstate.destroy');
                this.ee.removeAllListeners(APP_THRESHOLDS.CPU.STATE.NOT_OK);
                this.ee.removeAllListeners(APP_THRESHOLDS.CPU.STATE.OK);

                this.logger.warning('Destroyed! Data processing enabled!');

                return ret;
            });
    }

    /** @param {ApplicationEvents} appEvents - application events */
    initialize(appEvents) {
        this._offConfigUpdates = appEvents.on('config.change', onConfigEvent.bind(this), { objectify: true });
        this.logger.debug('Subscribed to Configuration updates.');

        this._offMyEvents = appEvents.register(this.ee, EE_NAMESPACE, [
            { 'config.applied': 'config.applied' },
            { cpuGate: 'cpuGate' },
            { pstate: 'pstate' }
        ]);
    }

    /** @return {boolean} true if processing allowed by most recent memory status check */
    isProcessingEnabled() {
        const recentUsage = this._memoryMonitorState.recentUsage;
        return recentUsage === null || recentUsage.thresholdStatus === APP_THRESHOLDS.MEMORY.STATE.OK;
    }
}

/** @returns {object} initial CPU Monitor state */
function initialCpuMonitorState() {
    return {
        config: {},
        deferInterval: APP_THRESHOLDS.CPU.DEFAULT_DEFER_INTERVAL,
        enabled: false,
        instance: null,
        logLevel: APP_THRESHOLDS.CPU.DEFAULT_LOG_LEVEL,
        maxDeferrals: APP_THRESHOLDS.CPU.DEFAULT_MAX_DEFERRALS,
        recentUsage: null
    };
}

/**
 * Build read-only handle for System Poller. Keeps pollers decoupled from the monitor.
 *
 * @this ResourceMonitorService
 *
 * @param {object} cpuState - CPU Monitor state
 *
 * @returns {CpuGate} CPU gate
 */
function buildCpuGate(cpuState) {
    return Object.freeze({
        // recent usage is erased when CPU Monitor stopped - a stale gate never blocks pollers
        allowed: () => cpuState.recentUsage === null
            || cpuState.recentUsage.thresholdStatus === APP_THRESHOLDS.CPU.STATE.OK,
        deferInterval: cpuState.deferInterval,
        maxDeferrals: cpuState.maxDeferrals,
        reason: () => (cpuState.recentUsage
            ? `hostCpu=${rmUtil.formatFloat(cpuState.recentUsage.usage.hostCpu, 2)}%, `
                + `eventLoopLag=${cpuState.recentUsage.usage.eventLoopLag}ms`
            : 'no data')
    });
}

/**
 * @this ResourceMonitorService
 *
 * @param {CpuCheckStatus} checkStatus
 */
function cpuMonitorCb(checkStatus) {
    const cpuState = this._cpuMonitorState;
    if (cpuState.instance === null) {
        return;
    }

    const prevStatus = cpuState.recentUsage;
    const eventName = (!prevStatus || prevStatus.thresholdStatus !== checkStatus.thresholdStatus)
        ? checkStatus.thresholdStatus
        : '';

    cpuState.recentUsage = checkStatus;

    const logLevel = eventName
        ? (checkStatus.thresholdStatus === APP_THRESHOLDS.CPU.STATE.NOT_OK ? 'warning' : 'info')
        : cpuState.logLevel;

    if (this.logger.isLevelAllowed(logLevel)) {
        const usage = checkStatus.usage;
        this.logger[logLevel](
            `CPU_USAGE: (hostCpu=${rmUtil.formatFloat(usage.hostCpu, 2)}, eventLoopLag=${usage.eventLoopLag}, `
            + `processCpu=${rmUtil.formatFloat(usage.processCpu, 2)}), STATUS = ${checkStatus.thresholdStatus}`
        );
    }

    if (eventName) {
        this.ee.safeEmit(eventName, checkStatus);
    }
}

/**
 * @this ResourceMonitorService
 *
 * @returns {Promise} resolved once CPU Monitor started (if enabled) and CPU gate published
 */
function startCpuMonitor() {
    const cpuState = this._cpuMonitorState;
    if (cpuState.instance) {
        return Promise.reject(new ServiceError('_cpuMonitorState.instance exists already!'));
    }
    if (!cpuState.enabled) {
        cpuState.recentUsage = null;
        this.logger.debug('_onStart: CPU Monitor disabled!');
        // no gate - System Poller behaves as usual
        return this.ee.safeEmitAsync('cpuGate', null);
    }

    this.logger.debug('_onStart: CPU Monitor enabled, starting...');
    cpuState.recentUsage = null;
    cpuState.instance = new CpuMonitor(
        cpuMonitorCb.bind(this),
        Object.assign(miscUtil.deepCopy(cpuState.config), {
            logger: this.logger.getChild('cpuMonitor')
        })
    );
    return cpuState.instance.start()
        .then(() => this.ee.safeEmitAsync('cpuGate', buildCpuGate.call(this, cpuState)));
}

/**
 * @this ResourceMonitorService
 *
 * @param {object} info - additional info
 * @param {boolean} info.destroy - true if the service was stopped due calling `.destroy()`.
 *
 * @returns {Promise} resolved once CPU Monitor stopped and CPU gate removed
 */
function stopCpuMonitor(info) {
    const cpuState = this._cpuMonitorState;
    const cpuMon = cpuState.instance;

    cpuState.instance = null;
    cpuState.recentUsage = null;

    if (cpuMon === null) {
        return Promise.resolve();
    }
    this.logger.debug(info.destroy ? 'Destroying CPU Monitor.' : 'Stopping CPU Monitor.');
    return (info.destroy ? cpuMon.destroy() : cpuMon.stop())
        .then(() => this.ee.safeEmitAsync('cpuGate', null));
}

/**
 * Create a CPU Monitor configuration
 *
 * @this ResourceMonitorService
 *
 * @param {Configuration} config
 */
function updateCpuMonitorConfig(config) {
    const C = APP_THRESHOLDS.CPU;
    const cpuState = this._cpuMonitorState;
    const cpuConfig = configUtil.getTelemetryControls(config).cpuMonitor || {};

    const nonNegInt = (val, dflt) => ((Number.isSafeInteger(val) && val >= 0) ? val : dflt);
    const posInt = (val, dflt) => ((Number.isSafeInteger(val) && val > 0) ? val : dflt);

    cpuState.enabled = cpuConfig.enabled === true && configUtil.hasEnabledComponents(config);
    cpuState.config = {
        checkInterval: posInt(cpuConfig.checkInterval, C.DEFAULT_CHECK_INTERVAL),
        eventLoopLagThreshold: nonNegInt(cpuConfig.eventLoopLagThreshold, C.DEFAULT_EVENT_LOOP_LAG),
        excludeCores: Array.isArray(cpuConfig.excludeCores)
            ? cpuConfig.excludeCores.filter((core) => Number.isSafeInteger(core) && core >= 0)
            : [],
        hostCpuThreshold: nonNegInt(cpuConfig.hostCpuThresholdPercent, C.DEFAULT_HOST_CPU_PERCENT),
        releasePercent: posInt(cpuConfig.thresholdReleasePercent, C.DEFAULT_RELEASE_PERCENT),
        sustainedChecks: posInt(cpuConfig.sustainedChecks, C.DEFAULT_SUSTAINED_CHECKS)
    };
    cpuState.deferInterval = posInt(cpuConfig.deferInterval, C.DEFAULT_DEFER_INTERVAL);
    cpuState.maxDeferrals = nonNegInt(cpuConfig.maxDeferrals, C.DEFAULT_MAX_DEFERRALS);
    cpuState.logLevel = typeof cpuConfig.logLevel === 'string' ? cpuConfig.logLevel : C.DEFAULT_LOG_LEVEL;

    if (cpuState.enabled
        && cpuState.config.hostCpuThreshold === 0
        && cpuState.config.eventLoopLagThreshold === 0) {
        this.logger.warning('Disabling CPU Monitor: both "hostCpuThresholdPercent" and "eventLoopLagThreshold" are 0.');
        cpuState.enabled = false;
    }
}

/** @returns {object} initial Memory Monitor state */
function initialMemoryMonitorState() {
    return {
        config: {},
        enabled: false,
        instance: null,
        logging: {
            freq: APP_THRESHOLDS.MEMORY.DEFAULT_LOG_FREQ, // logging requence (in ms.)
            lastMessage: 0, // last logged message timestamp (in ms.)
            level: APP_THRESHOLDS.MEMORY.DEFAULT_LOG_LEVEL
        },
        recentUsage: null
    };
}

/**
 * @this ResourceMonitorService
 *
 * @param {MemoryCheckStatus} checkStatus
 */
function memoryMonitorCb(checkStatus) {
    const memState = this._memoryMonitorState;
    if (memState.instance === null) {
        return;
    }

    const prevMemState = memState.recentUsage;
    if (prevMemState && checkStatus.hrtimestamp < prevMemState.hrtimestamp) {
        this.logger.warning(`Memory Monitor event is late by ${prevMemState.hrtimestamp - checkStatus.hrtimestamp}ns.!`);
        return;
    }

    const eventName = (
        !prevMemState
        || prevMemState.thresholdStatus !== checkStatus.thresholdStatus
    )
        ? checkStatus.thresholdStatus
        : '';

    memState.recentUsage = checkStatus;
    if (eventName) {
        this.ee.safeEmit(eventName, checkStatus);
    }

    const logConfig = memState.logging;

    let logLevel = eventName
        ? (checkStatus.thresholdStatus === APP_THRESHOLDS.MEMORY.STATE.NOT_OK ? 'warning' : 'info')
        : logConfig.level;

    if (!eventName && logConfig.lastMessage && (Date.now() - logConfig.lastMessage) < logConfig.freq) {
        logLevel = 'verbose';
    } else {
        logConfig.lastMessage = Date.now();
    }

    if (this.logger.isLevelAllowed(logLevel)) {
        const usageStr = Object.keys(checkStatus.usage)
            .map((k) => `${k}=${rmUtil.formatFloat(checkStatus.usage[k], 2)}`)
            .join(', ');

        this.logger[logLevel](
            `MEMORY_USAGE: (${usageStr}), TREND = ${checkStatus.trend}, STATUS = ${checkStatus.thresholdStatus}`
        );
    }

    this.ee.safeEmit('memoryCheckStatus', checkStatus);
}

/**
 * Create a Memory Monitor configuration
 *
 * @this ResourceMonitorService
 *
 * @param {Configuration} config
*/
function updateMemoryMonitorConfig(config) {
    const controls = configUtil.getTelemetryControls(config);
    const maxHeapSize = miscUtil.getRuntimeInfo().maxHeapSize;
    const memState = this._memoryMonitorState;

    if (configUtil.hasEnabledComponents(config)) {
        // there are should be `default` values inhereted from the schema anyway
        // otherwise Memory Monitor defaults will be used.
        const memoryMonitorConfig = controls.memoryMonitor || {};
        const freeMemoryLimit = memoryMonitorConfig.osFreeMemory;
        const logLevel = memoryMonitorConfig.logLevel;
        const logFreq = memoryMonitorConfig.logFrequency;
        const memCheckInterval = memoryMonitorConfig.interval;
        const memLimit = memoryMonitorConfig.provisionedMemory;
        const memReleasePct = memoryMonitorConfig.thresholdReleasePercent;
        const memThresholdPct = typeof memoryMonitorConfig.memoryThresholdPercent === 'undefined'
            ? controls.memoryThresholdPercent
            : memoryMonitorConfig.memoryThresholdPercent;

        memState.enabled = true;

        memState.config.freeMemoryLimit = (Number.isSafeInteger(freeMemoryLimit) && freeMemoryLimit > 0)
            ? freeMemoryLimit
            : APP_THRESHOLDS.MEMORY.DEFAULT_MIN_FREE_MEM;

        memState.config.provisioned = (Number.isSafeInteger(memLimit) && memLimit > 0)
            ? memLimit
            : maxHeapSize;

        if (memState.config.provisioned > maxHeapSize) {
            this.logger.warning(
                `Memory limit (${rmUtil.megabytesToStr(memState.config.provisioned)}) is equal or higher `
                + `than V8 max heap size (${rmUtil.megabytesToStr(maxHeapSize)}). Application may crash. `
                + `Please, adjust memory limit's value! Memory limit set to ${maxHeapSize} MB`
            );
            memState.config.provisioned = maxHeapSize;
        }

        memState.config.thresholdPercent = (Number.isSafeInteger(memThresholdPct) && memThresholdPct > 0)
            ? memThresholdPct
            : APP_THRESHOLDS.MEMORY.DEFAULT_LIMIT_PERCENT;

        memState.config.releasePercent = (Number.isSafeInteger(memReleasePct) && memReleasePct > 0)
            ? memReleasePct
            : APP_THRESHOLDS.MEMORY.DEFAULT_RELEASE_PERCENT;

        if (memState.config.thresholdPercent >= 100) {
            this.logger.warning(
                'Disabling Memory Monitor due high threshold percent value '
                + `(${rmUtil.percentToStr(memState.config.thresholdPercent)}).`
            );
            memState.enabled = false;
        }

        memState.config.intervals = miscUtil.deepCopy((memCheckInterval === 'aggressive')
            ? APP_THRESHOLDS.MEMORY.ARGRESSIVE_CHECK_INTERVALS
            : APP_THRESHOLDS.MEMORY.DEFAULT_CHECK_INTERVALS);

        if (memCheckInterval === 'aggressive') {
            this.logger.info('More frequent Memory Monior checks are enabled.');
        }

        if (typeof logLevel === 'string') {
            memState.logging.level = logLevel; // should be validated by the declaration validator
        }
        if (Number.isSafeInteger(logFreq) && logFreq > 0) {
            memState.logging.freq = logFreq * 1000; // convert to ms.
        }
    } else {
        this.logger.info('No active components found in the declaration - no reason to start Memory Monitor.');
        memState.enabled = false;
    }
}

/**
 * @this ResourceMonitorService
 *
 * @param {Configuration} config
 */
function onConfigEvent(config) {
    Promise.resolve()
        .then(() => {
            this.logger.debug('Config "change" event');
            return setConfig.call(this, config);
        }).catch((err) => {
            this.logger.exception('Error caught on attempt to apply configuration to Resource Monitor:', err);
        })
        // emit in any case to show we are done with config processing
        .then(() => this.ee.safeEmitAsync('config.applied'));
}

/**
 * Upate Resource Monitor configuration
 *
 * @this ResourceMonitorService
 *
 * @param {Configuration} config - configuration to apply
 *
 * @returns {Promise} resolved once configuration applied/updated
 */
function setConfig(config) {
    let needRestart = false;

    updateMemoryMonitorConfig.call(this, config);
    updateCpuMonitorConfig.call(this, config);
    const cpuState = this._cpuMonitorState;
    const memState = this._memoryMonitorState;

    if (memState.enabled) {
        needRestart = true;
        this.logger.info(`Memory Monitor will be restarted to apply new settings: ${JSON.stringify(memState.config)}.`);
    } else if (memState.instance) {
        this.logger.warning('Stopping Memory Monitor!');
        needRestart = true;
    }

    if (cpuState.enabled) {
        needRestart = true;
        this.logger.info(`CPU Monitor will be restarted to apply new settings: ${JSON.stringify(cpuState.config)}.`);
    } else if (cpuState.instance) {
        this.logger.warning('Stopping CPU Monitor!');
        needRestart = true;
    }

    // restart the service, if more sub-services added in future then this line should be
    // upated to restart only updated instances
    return Promise.resolve(needRestart && this.restart());
}

module.exports = ResourceMonitorService;

/**
 * @typedef CpuGate
 * @type {Object}
 * @property {function(): boolean} allowed - true when System Poller may collect stats now
 * @property {number} deferInterval - number of seconds to defer a polling cycle
 * @property {number} maxDeferrals - number of deferrals per cycle, then System Poller collects anyway
 * @property {function(): string} reason - most recent CPU usage, for logging
 */
/**
 * @typedef CpuMonitorLiveConfig
 * @type {Object}
 * @property {object} config - CPU Monitor config
 * @property {number} deferInterval - number of seconds to defer a polling cycle
 * @property {boolean} enabled - true if CPU Monitor enabled
 * @property {string} logLevel - log level for CPU usage messages
 * @property {number} maxDeferrals - number of deferrals per cycle
 */
/**
 * @event cpuGate
 * @param {CpuGate | null} gate - CPU gate or null when CPU Monitor disabled
 */
/**
 * @typedef MemoryMontorLiveConfig
 * @type {Object}
 * @property {object} config - config
 * @property {boolean} enabled - true if Memory Monitor enabled
 * @property {object} logging - logging config
 */
/**
 * @callback PStateBuilder
 * @param {function} onEnable
 * @param {function} onDisable
 *
 * @returns {ProcessingState}
 */
/**
 * @event pstate
 * @param {PStateBuilder} getPState - function to create Processing State instance
 *
 * Event fired only once on service very first start
 */
