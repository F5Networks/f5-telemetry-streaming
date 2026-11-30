.. _cpumanagement:

CPU Management - BETA
=====================

F5 BIG-IP Telemetry Streaming can defer System Poller cycles while the device's CPU is saturated, or while BIG-IP TS's own process (restnoded) is starved for CPU (measured by its event loop lag). Each System Poller cycle makes iControl REST calls that run on restnoded, restjavad and mcpd. Deferring those calls while the control plane is busy keeps BIG-IP TS from adding load to a device that is already struggling.

**CPU Monitor** is deliberately narrow:

- It only defers **System Poller** cycles. The Event Listener and data processing are not affected: events keep flowing.
- It never stops polling completely. After **maxDeferrals** deferrals the cycle runs anyway, so you never lose visibility into a busy device.
- It measures CPU usage from local data only (``/proc/stat`` and its own timer lag). It never calls iControl REST to measure CPU usage.
- It is disabled by default. Declarations without **cpuMonitor**, or with ``"enabled": false``, behave exactly as before.
- It does not defer on-demand (passive) polling, such as Pull Consumers and the ``/systempoller`` REST API endpoint.


Overview of the "cpuMonitor" property of Controls class
-------------------------------------------------------

.. list-table::
      :widths: 25 25 200
      :header-rows: 1

      * - Property
        - Required
        - Description

      * - **enabled**
        - No
        - Enables **CPU Monitor**. The default value is **false**.

      * - **checkInterval**
        - No
        - How often (in seconds) **CPU Monitor** checks CPU usage. The default value is **5**. The minimal value is **1** and the maximum **60**.

      * - **hostCpuThresholdPercent**
        - No
        - Host CPU usage (in %) computed from ``/proc/stat`` over the cores not listed in **excludeCores**. The default value is **85**. The minimal value is **0** (signal disabled) and the maximum **100**.

      * - **excludeCores**
        - No
        - Indexes of CPU cores to ignore when computing host CPU usage. Use it for cores dedicated to TMM, which may look busy to Linux even when the data plane is idle. The default value is an empty list (whole-system CPU usage).

      * - **eventLoopLagThreshold**
        - No
        - How late (in milliseconds) **CPU Monitor**'s own timer may fire before restnoded is considered starved for CPU. This signal does not depend on the core layout. The default value is **1000**. The minimal value is **0** (signal disabled) and the maximum **60000**.

      * - **sustainedChecks**
        - No
        - Number of consecutive checks above (or below) threshold required to change the CPU usage state. The default value is **3**. The minimal value is **1** and the maximum **60**.

      * - **thresholdReleasePercent**
        - No
        - Once CPU usage is above threshold, cycles are deferred until every enabled signal is below threshold * **thresholdReleasePercent** / 100. The default value is **90**. The minimal value is **1** and the maximum **100**.

      * - **deferInterval**
        - No
        - Number of seconds to defer a System Poller cycle while CPU usage is above threshold. The default value is **60**. The minimal value is **10** and the maximum **3600**.

      * - **maxDeferrals**
        - No
        - Number of times one System Poller cycle may be deferred before it runs anyway. The default value is **5**. The minimal value is **0** (never defer) and the maximum **100**.

      * - **logLevel**
        - No
        - Logging level **CPU Monitor** uses to log CPU usage data on every check. State changes are always logged at **warning** (above threshold) or **info** (below threshold). The acceptable values are **verbose**, **debug** (the default), **info** or **error**.

If both **hostCpuThresholdPercent** and **eventLoopLagThreshold** are **0**, there is nothing to monitor: **CPU Monitor** logs a warning and stays disabled.

For example, your declaration could add the following snippet, which contains **CPU Monitor** configuration:

.. code-block:: json

   {
       "class": "Telemetry",
       "controls": {
           "class": "Controls",
           "logLevel": "info",
           "cpuMonitor": {
               "enabled": true,
               "hostCpuThresholdPercent": 85,
               "excludeCores": [],
               "eventLoopLagThreshold": 1000,
               "sustainedChecks": 3,
               "deferInterval": 60,
               "maxDeferrals": 5,
               "logLevel": "info"
           }
       },
       "My_System": {
           "class": "Telemetry_System",
           "systemPoller": {
               "interval": 300
           }
       }
   }


How it works
------------

Every **checkInterval** seconds, **CPU Monitor** computes two signals:

- **host CPU**: busy percent between two ``/proc/stat`` snapshots, over all cores, or over the cores not listed in **excludeCores**.
- **event loop lag**: how late (in ms.) its own timer fired. It rises when restnoded cannot get CPU time, whatever the cause.

The state changes to ``CPU_USAGE_ABOVE_THRESHOLD`` after **sustainedChecks** consecutive checks in which any enabled signal is at or above its threshold. It changes back to ``CPU_USAGE_BELOW_THRESHOLD`` after **sustainedChecks** consecutive checks in which every enabled signal is below threshold * **thresholdReleasePercent** / 100.

When a System Poller cycle is due while the state is ``CPU_USAGE_ABOVE_THRESHOLD``, the cycle is deferred by **deferInterval** seconds. This repeats until the state goes back to normal or the cycle has been deferred **maxDeferrals** times. In the second case the cycle runs anyway. A deferral moves the cycle's start time, and the next cycle is scheduled from that new time. So after a busy period, polling resumes at its normal interval instead of catching up with a burst of polls.

Log messages to look for:

.. code-block:: none

   CPU_USAGE: (hostCpu=97.20, eventLoopLag=3, processCpu=1.10), STATUS = CPU_USAGE_ABOVE_THRESHOLD
   CPU usage above threshold (hostCpu=97.20%, eventLoopLag=3ms). Deferring polling cycle by 60 s. (1/5).
   CPU usage still above threshold after 5 deferral(s) (hostCpu=96.80%, eventLoopLag=2ms). Collecting stats anyway.

The System Poller's stats (available in BIG-IP TS debug output) include two counters: **cyclesDeferred** (number of deferrals) and **cyclesForced** (number of cycles that ran anyway after **maxDeferrals** deferrals).

.. NOTE:: Applying a new declaration restarts **CPU Monitor** and resets its state, the same as **Memory Monitor**. Right after a restart, System Poller cycles are not deferred until **sustainedChecks** checks have passed.


Choosing excludeCores
---------------------

On many BIG-IP platforms, TMM threads are pinned to specific cores. Linux may report those cores as busy even when the data plane is idle, which can keep the whole-system host CPU signal above threshold permanently. Before you enable **CPU Monitor** with **hostCpuThresholdPercent**, check your platform:

.. code-block:: bash

   # logical cores Linux sees
   nproc
   # which cores TMM threads run on
   ps -eLo psr,pcpu,comm | awk '$3 ~ /^tmm/' | sort -n | uniq -c
   # per-core view
   tmsh show sys cpu

List the TMM cores in **excludeCores**, or set **hostCpuThresholdPercent** to **0** and rely only on **eventLoopLagThreshold**.
