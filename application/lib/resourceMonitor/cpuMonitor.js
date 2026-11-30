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

/* eslint-disable no-use-before-define */

const APP_THRESHOLDS = require('../constants').APP_THRESHOLDS;
const hrtimestamp = require('../utils/datetime').hrtimestamp;
const miscUtil = require('../utils/misc');
const Service = require('../utils/service');

/**
 * @private
 *
 * @module resourceMonitor/cpuMonitor
 *
 * @typedef {import('../logger').Logger} Logger
 */

/**
 * CPU Monitor Class
 *
 * Samples LOCAL data only and never calls iControl REST, since that would add
 * load to the control plane this monitor is meant to protect. Two signals:
 *
 * - hostCpu      - busy % from /proc/stat deltas, over all cores or over the
 *                  cores left after `excludeCores` (e.g. TMM-pinned cores that
 *                  look busy to Linux even when the data plane is idle).
 * - eventLoopLag - how late (ms.) the monitor's own timer fired. It rises when
 *                  restnoded is starved for CPU, whatever the cause. Measured with
 *                  a monotonic clock, so wall-clock (NTP) steps do not affect it.
 *
 * The state flips to NOT_OK only after `sustainedChecks` consecutive checks over
 * a threshold, and back to OK only after `sustainedChecks` consecutive checks
 * with every enabled signal below `threshold * releasePercent / 100`.
 *
 * @property {number} checkInterval - number of seconds between checks
 * @property {number} eventLoopLagThreshold - lag threshold (in ms.), 0 = signal disabled
 * @property {number[]} excludeCores - core indexes ignored for hostCpu
 * @property {number} hostCpuThreshold - host CPU threshold (in %), 0 = signal disabled
 * @property {number} releasePercent - percent of a threshold to release the alert
 * @property {number} sustainedChecks - number of consecutive checks required to flip the state
 */
class CpuMonitorService extends Service {
    /**
     * Constructor
     *
     * @param {function(CpuCheckStatus)} cb - callback
     * @param {object} [options] - options
     * @param {number} [options.checkInterval] - number of seconds between checks
     * @param {number} [options.eventLoopLagThreshold] - lag threshold (in ms.), 0 disables the signal
     * @param {number[]} [options.excludeCores] - core indexes to ignore for hostCpu
     * @param {number} [options.hostCpuThreshold] - host CPU threshold (in %), 0 disables the signal
     * @param {Logger} [options.logger] - logger
     * @param {function(): number} [options.now] - function that returns monotonic time (in ms.)
     * @param {function} [options.readProcStat] - function that returns /proc/stat content
     * @param {number} [options.releasePercent] - percent of a threshold to release the alert
     * @param {number} [options.sustainedChecks] - number of consecutive checks required to flip the state
     */
    constructor(cb, options) {
        options = Object.assign({
            checkInterval: APP_THRESHOLDS.CPU.DEFAULT_CHECK_INTERVAL,
            eventLoopLagThreshold: APP_THRESHOLDS.CPU.DEFAULT_EVENT_LOOP_LAG,
            excludeCores: [],
            hostCpuThreshold: APP_THRESHOLDS.CPU.DEFAULT_HOST_CPU_PERCENT,
            now: monotonicMs,
            readProcStat: () => miscUtil.fs.readFileSync('/proc/stat'),
            releasePercent: APP_THRESHOLDS.CPU.DEFAULT_RELEASE_PERCENT,
            sustainedChecks: APP_THRESHOLDS.CPU.DEFAULT_SUSTAINED_CHECKS
        }, options || {});

        super(options.logger);

        /** define static read-only props that should not be overriden */
        Object.defineProperties(this, {
            _cb: {
                value: cb
            },
            _now: {
                value: options.now
            },
            _readProcStat: {
                value: options.readProcStat
            },
            checkInterval: {
                value: options.checkInterval
            },
            eventLoopLagThreshold: {
                value: options.eventLoopLagThreshold
            },
            excludeCores: {
                value: Object.freeze(options.excludeCores.slice())
            },
            hostCpuThreshold: {
                value: options.hostCpuThreshold
            },
            releasePercent: {
                value: options.releasePercent
            },
            sustainedChecks: {
                value: options.sustainedChecks
            }
        });

        this._expectedAt = 0;
        this._prevProcCpu = null;
        this._prevStat = null;
        this._state = APP_THRESHOLDS.CPU.STATE.OK;
        this._streak = 0;
        this._timerID = null;

        this.logger.info(`CPU threshold: ${this.hostCpuThreshold}% (excluded cores: [${this.excludeCores.join(', ')}]), `
            + `event loop lag threshold: ${this.eventLoopLagThreshold} ms., release: ${this.releasePercent}%, `
            + `sustained checks: ${this.sustainedChecks}, check interval: ${this.checkInterval} sec.`);
    }

    /**
     * Start CPU Monitor service
     *
     * @returns {Promise<boolean>} resolved with true once started
     */
    _onStart() {
        this._state = APP_THRESHOLDS.CPU.STATE.OK;
        this._streak = 0;
        this._prevStat = readStat.call(this);
        this._prevProcCpu = { ts: this._now(), usage: process.cpuUsage() };
        scheduleNext.call(this);
        return Promise.resolve(true);
    }

    /**
     * Stop CPU Monitor service
     *
     * @returns {Promise<boolean>} resolved with true once stopped
     */
    _onStop() {
        if (this._timerID !== null) {
            clearTimeout(this._timerID);
            this._timerID = null;
        }
        return Promise.resolve(true);
    }
}

/**
 * Parse /proc/stat content into per-CPU jiffy counters
 *
 * @param {string | Buffer} raw - /proc/stat content
 *
 * @returns {Object<string, {busy: number, total: number}>} keyed by "cpu", "cpu0", "cpu1" and etc.
 */
function parseProcStat(raw) {
    const ret = {};
    raw.toString().split('\n').forEach((line) => {
        const parts = line.trim().split(/\s+/);
        if (!/^cpu\d*$/.test(parts[0])) {
            return;
        }
        // user nice system idle iowait irq softirq steal
        // (guest and guest_nice are already included in user and nice)
        const vals = parts.slice(1, 9).map(Number);
        if (vals.length < 4 || vals.some((v) => !Number.isFinite(v))) {
            return;
        }
        const total = vals.reduce((acc, v) => acc + v, 0);
        const idle = vals[3] + (vals[4] || 0);
        ret[parts[0]] = { busy: total - idle, total };
    });
    return ret;
}

/**
 * Compute busy % between two /proc/stat snapshots
 *
 * @param {object} prev - parseProcStat() result
 * @param {object} curr - parseProcStat() result
 * @param {number[]} excludeCores - core indexes to ignore
 *
 * @returns {number} busy percent (0-100) or -1 when not computable
 */
function busyPercent(prev, curr, excludeCores) {
    let busy = 0;
    let total = 0;
    const keys = excludeCores.length
        ? Object.keys(curr).filter((k) => k !== 'cpu' && excludeCores.indexOf(parseInt(k.slice(3), 10)) === -1)
        : ['cpu'];

    keys.forEach((k) => {
        if (prev[k] && curr[k]) {
            busy += curr[k].busy - prev[k].busy;
            total += curr[k].total - prev[k].total;
        }
    });
    return total > 0 ? (busy / total) * 100.0 : -1;
}

/**
 * @this CpuMonitorService
 *
 * @returns {void} once check done and next check scheduled
 */
function cpuCheck() {
    const now = this._now();
    const eventLoopLag = Math.max(0, Math.round(now - this._expectedAt));

    const stat = readStat.call(this);
    const hostCpu = (stat && this._prevStat)
        ? busyPercent(this._prevStat, stat, this.excludeCores)
        : -1;
    this._prevStat = stat;

    // informational only: restnoded's own CPU usage, % of one core
    const procUsage = process.cpuUsage(this._prevProcCpu.usage);
    const elapsedUs = Math.max(1, (now - this._prevProcCpu.ts) * 1000);
    const processCpu = ((procUsage.user + procUsage.system) / elapsedUs) * 100.0;
    this._prevProcCpu = { ts: now, usage: process.cpuUsage() };

    const hostCpuOn = this.hostCpuThreshold > 0;
    const lagOn = this.eventLoopLagThreshold > 0;
    const release = this.releasePercent / 100.0;

    const over = (hostCpuOn && hostCpu >= this.hostCpuThreshold)
        || (lagOn && eventLoopLag >= this.eventLoopLagThreshold);

    const under = (!hostCpuOn || hostCpu < this.hostCpuThreshold * release)
        && (!lagOn || eventLoopLag < this.eventLoopLagThreshold * release);

    const wantsFlip = this._state === APP_THRESHOLDS.CPU.STATE.OK ? over : under;
    this._streak = wantsFlip ? (this._streak + 1) : 0;

    if (this._streak >= this.sustainedChecks) {
        this._state = this._state === APP_THRESHOLDS.CPU.STATE.OK
            ? APP_THRESHOLDS.CPU.STATE.NOT_OK
            : APP_THRESHOLDS.CPU.STATE.OK;
        this._streak = 0;
    }

    const status = {
        hrtimestamp: hrtimestamp(),
        thresholdStatus: this._state,
        usage: {
            eventLoopLag,
            hostCpu,
            processCpu
        }
    };

    try {
        this._cb(status);
    } catch (err) {
        this.logger.exception('Uncaught error on attempt to call CPU Monitor callback:', err);
    }

    if (this._timerID !== null) {
        scheduleNext.call(this);
    }
}

/** @returns {number} monotonic time (in ms.) */
function monotonicMs() {
    return hrtimestamp() / 1e6;
}

/**
 * @this CpuMonitorService
 *
 * @returns {object | null} parsed /proc/stat or null when unable to read it
 */
function readStat() {
    try {
        return parseProcStat(this._readProcStat());
    } catch (err) {
        this.logger.debugException('Unable to read /proc/stat:', err);
        return null;
    }
}

/**
 * @this CpuMonitorService
 *
 * @returns {void} once next check scheduled
 */
function scheduleNext() {
    const ms = this.checkInterval * 1000;
    this._expectedAt = this._now() + ms;
    this._timerID = setTimeout(cpuCheck.bind(this), ms);
    // do not keep the process alive just for this timer
    if (this._timerID && typeof this._timerID.unref === 'function') {
        this._timerID.unref();
    }
}

module.exports = CpuMonitorService;
module.exports.busyPercent = busyPercent;
module.exports.parseProcStat = parseProcStat;

/**
 * @typedef CpuCheckStatus
 * @type {Object}
 * @property {number} hrtimestamp - timestamp (high-resolution time)
 * @property {string} thresholdStatus - CPU_USAGE_BELOW_THRESHOLD or CPU_USAGE_ABOVE_THRESHOLD
 * @property {CpuUsage} usage - CPU usage
 */
/**
 * @typedef CpuUsage
 * @type {Object}
 * @property {number} eventLoopLag - how late (in ms.) the check timer fired
 * @property {number} hostCpu - host busy % over the selected cores, -1 when unknown
 * @property {number} processCpu - restnoded CPU usage (% of one core)
 */
