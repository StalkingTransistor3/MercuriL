(function (root, factory) {
  const helpers = factory();
  if (typeof module === 'object' && module.exports) module.exports = helpers;
  else root.DeviceCharts = helpers;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function timestamp(reading) {
    return Date.parse(reading.observed_at);
  }

  function compareIds(left, right) {
    const a = String(left);
    const b = String(right);
    if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
      const first = BigInt(a);
      const second = BigInt(b);
      return first < second ? -1 : first > second ? 1 : 0;
    }
    return a.localeCompare(b);
  }

  function chronological(readings) {
    return readings.slice().sort((a, b) => timestamp(a) - timestamp(b) || compareIds(a.id, b.id));
  }

  function gapBetween(previous, current, expectedIntervalMs) {
    const elapsed = timestamp(current) - timestamp(previous);
    const reboot = previous.boot_id !== current.boot_id;
    const sequenceKnown = Number.isSafeInteger(previous.seq) && Number.isSafeInteger(current.seq);
    const sequenceGap = !reboot && sequenceKnown && current.seq !== previous.seq + 1;
    const missingSequences = sequenceGap ? Math.max(0, current.seq - previous.seq - 1) : 0;
    const timeGap = !Number.isFinite(elapsed) || elapsed < 0 || elapsed > expectedIntervalMs * 1.5;
    return { reboot, sequenceGap, missingSequences, timeGap, disconnected: reboot || sequenceGap || timeGap };
  }

  // Input is chronological. An invalid observation ends the segment even when
  // the next valid observation is close in time and has a consecutive sequence.
  function segments(readings, valueOf, expectedIntervalMs) {
    const result = [];
    let segment = [];
    let previous = null;
    for (const reading of readings) {
      const value = valueOf(reading);
      const time = timestamp(reading);
      const valid = typeof value === 'number' && Number.isFinite(value) && Number.isFinite(time);
      const disconnected = previous && gapBetween(previous, reading, expectedIntervalMs).disconnected;
      if (!valid || disconnected) {
        if (segment.length) result.push(segment);
        segment = [];
      }
      if (valid) segment.push({ time, value, reading });
      previous = reading;
    }
    if (segment.length) result.push(segment);
    return result;
  }

  function depthValue(reading) {
    return reading.depth_state === 'ok' && Number.isFinite(reading.depth_raw_mm)
      ? reading.depth_raw_mm / 1000 : null;
  }

  function velocityValue(reading) {
    return reading.velocity_state === 'ok' && Number.isFinite(reading.velocity_mps)
      ? reading.velocity_mps : null;
  }

  return { timestamp, compareIds, chronological, gapBetween, segments, depthValue, velocityValue };
}));
