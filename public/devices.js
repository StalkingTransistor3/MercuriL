(() => {
  'use strict';

  const charts = window.DeviceCharts;
  const $ = (id) => document.getElementById(id);
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]));
  const number = new Intl.NumberFormat('en-AU', { maximumFractionDigits: 4 });
  const fullDate = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  });
  const axisDate = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney', day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const windowMs = { '6h': 6 * 3600000, '24h': 24 * 3600000, '7d': 7 * 86400000 };
  const depthStates = {
    ok: 'Valid depth', radar_not_ready: 'Radar not ready', no_valid_range: 'No valid range',
    stale_range: 'Range is stale', needs_datum: 'Dry datum required', waiting_for_depth: 'Waiting for depth',
  };
  const velocityStates = {
    ok: 'Valid signed surface measurement', stale: 'Velocity is stale', no_geometry: 'Geometry unavailable',
    needs_range: 'Range required', outside_window: 'Outside measurement window',
  };
  const state = {
    devices: [], deviceId: new URLSearchParams(location.search).get('device'), window: '24h', readings: [], cursor: '0', since: null,
    settingsVersion: null, historyReady: false, historyError: false, busy: false,
    generation: 0, controller: null, clockOffset: 0, lastRefresh: null, isAdmin: false,
    formDeviceId: null, formVersion: null, formDirty: false, saving: false, flowDeviceId: null,
  };

  function currentDevice() {
    return state.devices.find((device) => device.device_id === state.deviceId) || null;
  }

  function now() {
    return Date.now() + state.clockOffset;
  }

  function updateClock(serverTime) {
    const server = Date.parse(serverTime);
    if (Number.isFinite(server)) state.clockOffset = server - Date.now();
  }

  function dateText(value) {
    const time = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(time) ? fullDate.format(time) : 'Unavailable';
  }

  function numericText(value) {
    if (!Number.isFinite(value)) return 'Unavailable';
    if (value !== 0 && Math.abs(value) < 0.001) return value.toExponential(2);
    return number.format(value);
  }

  function durationText(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor(seconds / 3600) % 24;
    const minutes = Math.floor(seconds / 60) % 60;
    if (days) return `${days} d ${hours} h ${minutes} min`;
    if (hours) return `${hours} h ${minutes} min ${seconds % 60} s`;
    if (minutes) return `${minutes} min ${seconds % 60} s`;
    return `${seconds} s`;
  }

  function setMetric(id, value, unit) {
    $(id).innerHTML = Number.isFinite(value)
      ? `${escapeHtml(numericText(value))} <small>${escapeHtml(unit)}</small>` : 'Unavailable';
  }

  async function requestJson(url, options = {}) {
    const controller = new AbortController();
    const parentSignal = options.signal;
    const abort = () => controller.abort();
    if (parentSignal?.aborted) controller.abort();
    parentSignal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 30000);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(typeof data.error === 'string' ? data.error : 'Request failed');
        error.status = response.status;
        throw error;
      }
      return data;
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', abort);
    }
  }

  function checkCurrent(generation, signal) {
    if (generation !== state.generation || signal.aborted) throw new DOMException('Request superseded', 'AbortError');
  }

  function trimWindow(readings) {
    const cutoff = windowMs[state.window] ? now() - windowMs[state.window] : -Infinity;
    return readings.filter((reading) => charts.timestamp(reading) >= cutoff);
  }

  async function loadHistory(device, reload, generation, signal) {
    let after = reload ? '0' : state.cursor;
    let since = reload ? null : state.since;
    let through = null;
    let version = null;
    const incoming = [];
    let hasMore;
    do {
      const query = new URLSearchParams({ window: state.window, after });
      if (since) query.set('since', since);
      if (through !== null) query.set('through', through);
      const page = await requestJson(`/api/v1/devices/${encodeURIComponent(device.device_id)}/readings?${query}`, { signal });
      checkCurrent(generation, signal);
      if (!Array.isArray(page.readings) || typeof page.has_more !== 'boolean' || page.next_after == null) {
        throw new Error('Reading history returned an unexpected response');
      }
      updateClock(page.server_time);
      if (page.settings_version !== device.settings.version || (version !== null && version !== page.settings_version)) {
        state.historyReady = false;
        state.readings = [];
        const error = new Error('Calibration changed while history was loading. Refresh to reload the window.');
        error.calibrationChanged = true;
        throw error;
      }
      version = page.settings_version;
      if (through === null && page.through != null) through = String(page.through);
      if (since === null && page.since) since = page.since;
      incoming.push(...page.readings);
      const next = String(page.next_after);
      hasMore = page.has_more;
      if (hasMore && (through === null || charts.compareIds(next, after) <= 0)) {
        throw new Error('Reading history pagination could not continue');
      }
      after = next;
      if (reload && hasMore) $('load-status').textContent = `Loading history · ${number.format(incoming.length)} readings received…`;
    } while (hasMore);
    checkCurrent(generation, signal);
    // Keep the receive-order cursor independently of the observed-time sort.
    const merged = new Map((reload ? [] : state.readings).map((reading) => [String(reading.id), reading]));
    for (const reading of incoming) merged.set(String(reading.id), reading);
    state.readings = charts.chronological(trimWindow([...merged.values()]));
    state.cursor = after;
    state.since = since;
    state.settingsVersion = version;
    state.historyReady = true;
    state.historyError = false;
  }

  async function refresh(reload = false, force = false, calibrationRetry = false) {
    if (state.busy && !force) return;
    state.controller?.abort();
    const controller = new AbortController();
    const generation = ++state.generation;
    state.controller = controller;
    state.busy = true;
    $('refresh-button').disabled = true;
    $('load-status').textContent = reload ? 'Loading observation history…' : 'Checking for new readings…';
    $('request-error').hidden = true;
    if (reload) {
      state.readings = [];
      state.cursor = '0';
      state.since = null;
      state.historyReady = false;
      state.historyError = false;
      const selected = currentDevice();
      if (selected) {
        renderLatest(selected);
        renderSettings(selected);
        renderHistory(selected);
      }
    }
    try {
      const result = await requestJson('/api/v1/devices', { signal: controller.signal });
      checkCurrent(generation, controller.signal);
      if (!Array.isArray(result.devices)) throw new Error('Device list returned an unexpected response');
      updateClock(result.server_time);
      state.devices = result.devices;
      if (!currentDevice()) {
        state.deviceId = state.devices[0]?.device_id || null;
        reload = true;
      }
      const device = currentDevice();
      if (!device) {
        state.readings = [];
        state.historyReady = false;
        renderDeviceSelector();
        $('device-content').hidden = true;
        $('empty-devices').hidden = false;
        $('load-status').textContent = 'Device list updated. Checks repeat every 60 seconds.';
        return;
      }
      reload = reload || !state.historyReady || state.settingsVersion !== device.settings.version;
      if (reload) {
        state.readings = [];
        state.cursor = '0';
        state.since = null;
        state.historyReady = false;
        state.historyError = false;
      }
      renderDeviceSelector();
      renderLatest(device);
      renderSettings(device);
      if (reload) renderHistory(device);
      await loadHistory(device, reload, generation, controller.signal);
      checkCurrent(generation, controller.signal);
      renderHistory(device);
      state.lastRefresh = now();
      $('load-status').textContent = `Updated ${dateText(state.lastRefresh)} · checks every 60 seconds`;
    } catch (error) {
      if (generation !== state.generation || controller.signal.aborted) return;
      if (error.calibrationChanged && !calibrationRetry) return refresh(true, true, true);
      state.historyError = true;
      $('request-error').textContent = 'Update failed. The last successful data remains visible. Retrying in 60 seconds, or select Refresh.';
      if (!state.historyReady) $('request-error').textContent = 'Readings could not be loaded. Retrying in 60 seconds, or select Refresh.';
      $('request-error').hidden = false;
      $('load-status').textContent = state.lastRefresh ? `Last complete update ${dateText(state.lastRefresh)}` : 'Waiting for a successful update';
      const device = currentDevice();
      if (device) renderHistory(device);
    } finally {
      if (generation === state.generation) {
        state.busy = false;
        $('refresh-button').disabled = false;
      }
    }
  }

  function renderDeviceSelector() {
    const select = $('device-select');
    select.replaceChildren();
    for (const device of state.devices) {
      const option = document.createElement('option');
      option.value = device.device_id;
      option.textContent = `${device.site_name} · ${device.device_id}`;
      select.append(option);
    }
    select.disabled = state.devices.length === 0;
    if (state.deviceId) select.value = state.deviceId;
  }

  function updateSilence() {
    const device = currentDevice();
    if (!device) return;
    const received = Date.parse(device.last_received_at);
    const hasReceived = Number.isFinite(received);
    const elapsed = hasReceived ? Math.max(0, now() - received) : null;
    const interval = device.settings.expected_interval_min;
    const quiet = !hasReceived || elapsed >= interval * 3 * 60000;
    $('heard-age').textContent = hasReceived ? `${durationText(elapsed)} ago` : 'No reports received';
    $('heard-at').textContent = hasReceived ? dateText(received) : '';
    const status = hasReceived ? (quiet ? 'Quiet' : 'Reporting') : 'Awaiting first reading';
    if ($('contact-state').textContent !== status) $('contact-state').textContent = status;
    $('contact-state').closest('.contact-card').classList.toggle('is-quiet', quiet);
    $('contact-rule').textContent = `Expected every ${interval} min · quiet after ${interval * 3} min`;
  }

  function renderLatest(device) {
    if (state.flowDeviceId !== device.device_id || state.settingsVersion !== device.settings.version) {
      $('flow-series').value = device.settings.crossing_width_m !== null || device.settings.depth_area_table ? 'Q' : 'q';
      state.flowDeviceId = device.device_id;
    }
    $('device-content').hidden = false;
    $('empty-devices').hidden = true;
    $('site-name').textContent = device.site_name;
    $('device-identity').textContent = `${device.device_id} · ${device.token_active ? 'Device token active' : 'Device token inactive'}`;
    updateSilence();
    const reading = device.latest;
    const derived = reading?.derived || {};
    const depth = reading ? charts.depthValue(reading) : null;
    const velocity = reading ? charts.velocityValue(reading) : null;
    $('latest-time').textContent = reading
      ? `Latest received observation · ${dateText(reading.observed_at)} · ${reading.time_basis === 'device' ? 'device clock' : 'server receive time'} used for charts`
      : 'No readings have been received for this device.';
    setMetric('latest-depth', depth, 'm');
    setMetric('latest-velocity', velocity, 'm/s');
    setMetric('latest-q', derived.q_m2s, 'm²/s');
    setMetric('latest-Q', derived.Q_m3s, 'm³/s');
    setMetric('latest-dv', derived.dv_m2s, 'm²/s');
    $('depth-note').textContent = reading
      ? (Number.isFinite(depth) ? `Signed raw depth ${numericText(reading.depth_raw_mm)} mm${derived.dry ? ' · below dry threshold' : ''}` : reading.depth_state === 'ok' ? 'Depth value missing' : depthStates[reading.depth_state] || 'Depth unavailable')
      : 'Awaiting a valid depth observation';
    $('velocity-note').textContent = reading
      ? (reading.velocity_state === 'ok' && !Number.isFinite(velocity) ? 'Velocity value missing' : velocityStates[reading.velocity_state] || 'Velocity unavailable')
      : 'Awaiting a valid velocity observation';
    $('flow-note').textContent = derived.flow_reason || (device.settings.depth_area_table ? 'Estimated mean speed × surveyed wetted area' : 'Estimated mean speed × width × depth');
    if (!reading) $('flow-note').textContent = 'Awaiting observations';
    const basis = device.settings.hazard_velocity_basis === 'surface' ? 'Surface speed magnitude' : 'Estimated depth-averaged speed';
    $('dv-note').textContent = `${basis} used for D×V and class`;
    const hazard = derived.hazard_class || derived.hazard_lower_bound || '';
    $('latest-hazard').closest('.hazard-metric').dataset.hazard = hazard;
    if (derived.hazard_class) {
      $('latest-hazard').textContent = derived.hazard_class;
      $('hazard-note').textContent = `${basis} · AIDR 2017`;
    } else if (derived.hazard_lower_bound) {
      $('latest-hazard').textContent = `At least ${derived.hazard_lower_bound}`;
      $('hazard-note').textContent = 'Depth-only lower bound. Velocity is unavailable and the full class remains unknown.';
    } else {
      $('latest-hazard').textContent = 'Unavailable';
      $('hazard-note').textContent = derived.dry ? 'Below dry threshold' : derived.flow_reason || 'Awaiting observations';
    }
    renderHealth(device);
  }

  function sharedDomain(device) {
    let earliest = Infinity;
    let latest = now();
    for (const reading of state.readings) {
      const time = charts.timestamp(reading);
      if (Number.isFinite(time)) {
        earliest = Math.min(earliest, time);
        latest = Math.max(latest, time);
      }
    }
    let start = windowMs[state.window] ? now() - windowMs[state.window] : earliest;
    if (!Number.isFinite(start) || start >= latest) start = latest - device.settings.expected_interval_min * 60000;
    return { start, end: latest };
  }

  function renderChart(id, title, unit, valueOf, color, domain, device) {
    const host = $(id);
    if (!state.historyReady && !state.readings.length) {
      host.innerHTML = `<p class="chart-placeholder">${state.historyError ? 'History unavailable. Select Refresh to try again.' : 'Loading history…'}</p>`;
      return;
    }
    const segments = charts.segments(state.readings, valueOf, device.settings.expected_interval_min * 60000);
    let minimum = 0;
    let maximum = 0;
    let count = 0;
    for (const segment of segments) {
      for (const point of segment) {
        minimum = Math.min(minimum, point.value);
        maximum = Math.max(maximum, point.value);
        count += 1;
      }
    }
    const span = maximum - minimum || 1;
    const bottom = minimum < 0 ? minimum - span * 0.08 : 0;
    const top = maximum > 0 ? maximum + span * 0.08 : minimum < 0 ? 0 : 1;
    const width = Math.max(280, Math.round(host.getBoundingClientRect().width || 1000));
    const height = 230;
    const left = 60;
    const right = 10;
    const upper = 12;
    const lower = 48;
    const plotWidth = width - left - right;
    const plotHeight = height - upper - lower;
    const x = (time) => left + (time - domain.start) / (domain.end - domain.start) * plotWidth;
    const y = (value) => upper + (top - value) / (top - bottom) * plotHeight;
    const markup = [];
    for (let index = 0; index <= 4; index += 1) {
      const value = bottom + (top - bottom) * index / 4;
      const position = y(value);
      markup.push(`<line class="chart-grid" x1="${left}" x2="${width - right}" y1="${position}" y2="${position}"/>`);
      markup.push(`<text class="chart-label" x="${left - 10}" y="${position + 4}" text-anchor="end">${escapeHtml(numericText(value))}</text>`);
      const time = domain.start + (domain.end - domain.start) * index / 4;
      const tick = x(time);
      const parts = axisDate.formatToParts(time);
      const part = (name) => parts.find((item) => item.type === name)?.value || '';
      const anchor = index === 0 ? 'start' : index === 4 ? 'end' : 'middle';
      markup.push(`<text class="chart-label" x="${tick}" y="${height - 25}" text-anchor="${anchor}">${part('hour')}:${part('minute')}</text>`);
      markup.push(`<text class="chart-label" x="${tick}" y="${height - 8}" text-anchor="${anchor}">${part('day')} ${part('month')}</text>`);
    }
    if (minimum < 0) markup.push(`<line class="chart-zero" x1="${left}" x2="${width - right}" y1="${y(0)}" y2="${y(0)}"/>`);
    for (const segment of segments) {
      if (segment.length > 1) {
        const path = segment.map((point, index) => `${index ? 'L' : 'M'}${x(point.time).toFixed(2)},${y(point.value).toFixed(2)}`).join(' ');
        markup.push(`<path class="chart-line" stroke="${color}" d="${path}"/>`);
      }
      if (segment.length === 1) {
        const point = segment[0];
        markup.push(`<circle class="chart-dot" fill="${color}" cx="${x(point.time)}" cy="${y(point.value)}" r="3.5"><title>${escapeHtml(`${dateText(point.time)} · ${numericText(point.value)} ${unit}`)}</title></circle>`);
      }
    }
    const description = `${count} valid observations. ${dateText(domain.start)} to ${dateText(domain.end)}. ${unit}. Table view follows the calibration settings.`;
    host.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${id}-title ${id}-description"><title id="${id}-title">${escapeHtml(title)}</title><desc id="${id}-description">${escapeHtml(description)}</desc>${markup.join('')}</svg>`;
    if (!count) host.insertAdjacentHTML('beforeend', '<p class="chart-empty">No valid observations for this series in the selected window.</p>');
  }

  function renderHistory(device) {
    state.readings = trimWindow(state.readings);
    $('history-count').textContent = state.historyReady ? `${number.format(state.readings.length)} readings` : '';
    const domain = sharedDomain(device);
    renderChart('depth-chart', 'Signed raw depth', 'm', charts.depthValue, '#8ac7ef', domain, device);
    renderChart('velocity-chart', 'Signed surface velocity', 'm/s', charts.velocityValue, '#dfbc74', domain, device);
    const totalFlow = $('flow-series').value === 'Q';
    $('flow-chart-heading').textContent = totalFlow ? 'Estimated total discharge' : 'Estimated unit discharge';
    renderChart('flow-chart', $('flow-chart-heading').textContent, totalFlow ? 'm³/s' : 'm²/s',
      (reading) => totalFlow ? reading.derived?.Q_m3s : reading.derived?.q_m2s, '#a6d9bd', domain, device);
    renderHealth(device);
    renderRecords();
  }

  function definitionList(entries) {
    return entries.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('');
  }

  function renderHealth(device) {
    const reading = device.latest;
    const csq = reading?.csq;
    const signal = csq === 99 ? 'Unknown (CSQ 99)' : Number.isFinite(csq) ? `CSQ ${csq}` : 'Unknown';
    $('health-values').innerHTML = definitionList([
      ['Signal', signal], ['Latest reset reason', reading?.reset_reason || 'Unavailable'],
      ['Boot ID', reading?.boot_id || 'Unavailable'], ['Sequence', reading?.seq == null ? 'Unavailable' : String(reading.seq)],
      ['Uptime', Number.isFinite(reading?.uptime_s) ? durationText(reading.uptime_s * 1000) : 'Unavailable'],
      ['Firmware', reading?.fw || 'Unavailable'],
    ]);
    const restarts = [];
    let gaps = 0;
    let missing = 0;
    const receivedOrder = state.readings.slice().sort((a, b) => charts.compareIds(a.id, b.id));
    for (let index = 1; index < receivedOrder.length; index += 1) {
      const current = receivedOrder[index];
      const gap = charts.gapBetween(receivedOrder[index - 1], current, device.settings.expected_interval_min * 60000);
      if (gap.reboot) restarts.push(current);
      if (gap.sequenceGap) {
        gaps += 1;
        missing += gap.missingSequences;
      }
    }
    $('sequence-summary').textContent = state.historyReady
      ? `${gaps} sequence discontinuities · ${missing} skipped sequence numbers · ${restarts.length} observed boot changes in this window`
      : 'Window history is unavailable until loading completes.';
    if (!restarts.length) {
      $('restart-history').textContent = state.historyReady ? 'No boot changes appear between the loaded readings.' : 'Waiting for history.';
      return;
    }
    $('restart-history').innerHTML = `<table><caption>First observation following each boot change</caption><thead><tr><th scope="col">Observed time · Sydney</th><th scope="col">Reset reason</th><th scope="col">Boot ID</th><th scope="col">Sequence</th></tr></thead><tbody>${restarts.slice(-100).reverse().map((reading) => `<tr><td>${escapeHtml(dateText(reading.observed_at))}</td><td>${escapeHtml(reading.reset_reason)}</td><td>${escapeHtml(reading.boot_id)}</td><td>${escapeHtml(reading.seq)}</td></tr>`).join('')}</tbody></table>`;
  }

  function renderRecords() {
    const visible = state.readings.slice(-100).reverse();
    $('records-note').textContent = `Showing the most recent ${visible.length} of ${state.readings.length} loaded observations. Valid signed depth and surface velocity are preserved. Times use Australia/Sydney.`;
    if (!visible.length) {
      $('readings-table').textContent = state.historyReady ? 'No observations in this window.' : 'Waiting for history.';
      return;
    }
    const headers = ['Observed time', 'Time basis', 'Depth (mm)', 'Depth state', 'Surface velocity (m/s)', 'Velocity state', 'q (m²/s)', 'Q (m³/s)', 'Hazard', 'Boot / sequence'];
    $('readings-table').innerHTML = `<table><thead><tr>${headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join('')}</tr></thead><tbody>${visible.map((reading) => {
      const depth = charts.depthValue(reading);
      const derived = reading.derived || {};
      const values = [dateText(reading.observed_at), reading.time_basis === 'device' ? 'Device clock' : 'Server receive time',
        Number.isFinite(depth) ? numericText(reading.depth_raw_mm) : 'Unavailable', reading.depth_state,
        numericText(charts.velocityValue(reading)), reading.velocity_state,
        numericText(derived.q_m2s), numericText(derived.Q_m3s),
        derived.hazard_class || (derived.hazard_lower_bound ? `At least ${derived.hazard_lower_bound} (depth only)` : 'Unavailable'),
        `${reading.boot_id} / ${reading.seq}`];
      return `<tr>${values.map((value) => `<td>${escapeHtml(value)}</td>`).join('')}</tr>`;
    }).join('')}</tbody></table>`;
  }

  function populateSettings(settings) {
    $('velocity-index').value = settings.velocity_index;
    $('crossing-width').value = settings.crossing_width_m ?? '';
    $('dry-threshold').value = settings.dry_threshold_mm;
    $('hazard-basis').value = settings.hazard_velocity_basis;
    $('expected-interval').value = settings.expected_interval_min;
    $('depth-area-table').value = settings.depth_area_table ? JSON.stringify(settings.depth_area_table, null, 2) : '';
    state.formDeviceId = state.deviceId;
    state.formVersion = settings.version;
    state.formDirty = false;
  }

  function renderSettings(device) {
    const settings = device.settings;
    $('settings-version').textContent = `Version ${settings.version}`;
    const geometry = settings.depth_area_table ? `Survey table · ${settings.depth_area_table.length} points`
      : settings.crossing_width_m == null ? 'Crossing width unavailable' : `Width ${numericText(settings.crossing_width_m)} m`;
    $('calibration-note').textContent = `Estimated mean speed uses k × the surface speed magnitude, with k = ${numericText(settings.velocity_index)}. Site calibration determines how well this represents the flow. Depth below zero is retained in the signed display and treated as zero for derived calculations.`;
    $('settings-summary').innerHTML = definitionList([
      ['Velocity index k', numericText(settings.velocity_index)], ['Flow geometry', geometry],
      ['Dry threshold', `${numericText(settings.dry_threshold_mm)} mm`],
      ['Hazard basis', settings.hazard_velocity_basis === 'surface' ? 'Surface speed' : 'Estimated depth-averaged speed'],
      ['Reporting interval', `${settings.expected_interval_min} min`], ['Quiet threshold', `${settings.expected_interval_min * 3} min`],
    ]);
    $('settings-form').hidden = !state.isAdmin;
    $('settings-permission').textContent = state.isAdmin ? 'Saved calibration applies to the historical readings shown here.' : 'Calibration settings are read-only for your account.';
    if (state.formDeviceId !== state.deviceId || (!state.formDirty && state.formVersion !== settings.version)) populateSettings(settings);
    if (state.formDirty && state.formVersion !== settings.version) {
      $('settings-message').textContent = 'Saved calibration has changed. Your edits are retained. Reload saved values before applying another change.';
    }
  }

  function settingsFromForm() {
    const numberInput = (id) => {
      const value = $(id).value.trim();
      if (!value || !Number.isFinite(Number(value))) throw new Error('Complete each required numeric setting.');
      return Number(value);
    };
    const tableText = $('depth-area-table').value.trim();
    let table = null;
    if (tableText) {
      try { table = JSON.parse(tableText); }
      catch { throw new Error('The depth–area table must contain valid JSON.'); }
      if (table !== null && !Array.isArray(table)) throw new Error('The depth–area table must be an array of depth_m and area_m2 objects.');
    }
    const settings = {
      version: state.formVersion,
      velocity_index: numberInput('velocity-index'),
      crossing_width_m: $('crossing-width').value.trim() ? numberInput('crossing-width') : null,
      dry_threshold_mm: numberInput('dry-threshold'),
      hazard_velocity_basis: $('hazard-basis').value,
      expected_interval_min: numberInput('expected-interval'),
      depth_area_table: table,
    };
    if (settings.velocity_index <= 0) throw new Error('Velocity index must be greater than zero.');
    if (settings.crossing_width_m !== null && settings.crossing_width_m <= 0) throw new Error('Crossing width must be greater than zero.');
    if (table !== null) {
      if (table.length < 2 || table.length > 1000) throw new Error('Provide 2 to 1000 depth–area points.');
      let previousDepth = -1;
      let previousArea = -1;
      for (const point of table) {
        if (!point || !Number.isFinite(point.depth_m) || !Number.isFinite(point.area_m2) ||
            point.depth_m < 0 || point.area_m2 < 0 || point.depth_m <= previousDepth || point.area_m2 < previousArea) {
          throw new Error('Survey depths must increase and areas must be nondecreasing, with nonnegative numeric values.');
        }
        previousDepth = point.depth_m;
        previousArea = point.area_m2;
      }
      if (table[0].depth_m !== 0 || table[0].area_m2 !== 0) throw new Error('Start the survey table at depth 0 and area 0.');
    }
    return settings;
  }

  async function saveSettings(event) {
    event.preventDefault();
    if (state.saving || !state.isAdmin) return;
    const device = currentDevice();
    if (!device || state.formDeviceId !== device.device_id) return;
    let payload;
    try { payload = settingsFromForm(); }
    catch (error) { $('settings-message').textContent = error.message; return; }
    state.saving = true;
    const controls = [...$('settings-form').querySelectorAll('input, select, textarea, button')];
    controls.forEach((control) => { control.disabled = true; });
    $('settings-message').textContent = 'Saving calibration…';
    try {
      const result = await requestJson(`/api/v1/devices/${encodeURIComponent(device.device_id)}/settings`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      if (state.deviceId !== device.device_id) return;
      device.settings = result.settings;
      populateSettings(result.settings);
      $('settings-message').textContent = 'Calibration saved. Reloading the observation window…';
      await refresh(true, true);
      if (state.deviceId === device.device_id) $('settings-message').textContent = state.historyError
        ? 'Calibration saved. Refresh to reload the observation history.' : 'Calibration saved and readings recalculated.';
    } catch (error) {
      if (state.deviceId !== device.device_id) return;
      if (error.status === 409) {
        await refresh(false, true);
        if (state.deviceId === device.device_id) $('settings-message').textContent = 'Another update changed these settings. Your edits are retained. Select Reload saved values before trying again.';
      } else if (error.status === 403) {
        state.isAdmin = false;
        renderSettings(device);
        $('settings-permission').textContent = 'Administrator access is required to change calibration.';
      } else {
        $('settings-message').textContent = `Calibration could not be saved. ${error.message}`;
      }
    } finally {
      state.saving = false;
      controls.forEach((control) => { control.disabled = false; });
    }
  }

  async function loadAccess() {
    try {
      const session = await requestJson('/auth/session');
      state.isAdmin = session.is_admin === true;
    } catch {
      state.isAdmin = false;
    }
    const device = currentDevice();
    if (device) renderSettings(device);
  }

  $('device-select').addEventListener('change', () => {
    state.deviceId = $('device-select').value;
    history.replaceState(null, '', `${location.pathname}?device=${encodeURIComponent(state.deviceId)}`);
    state.formDirty = false;
    $('settings-message').textContent = '';
    refresh(true, true);
  });
  $('time-windows').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-window]');
    if (!button || button.dataset.window === state.window) return;
    state.window = button.dataset.window;
    for (const candidate of $('time-windows').querySelectorAll('button')) {
      candidate.setAttribute('aria-pressed', String(candidate === button));
    }
    refresh(true, true);
  });
  $('flow-series').addEventListener('change', () => {
    const device = currentDevice();
    if (device) renderHistory(device);
  });
  $('refresh-button').addEventListener('click', () => refresh(false, true));
  $('settings-form').addEventListener('input', () => { state.formDirty = true; });
  $('settings-form').addEventListener('submit', saveSettings);
  $('reload-settings').addEventListener('click', () => {
    const device = currentDevice();
    if (device) populateSettings(device.settings);
    $('settings-message').textContent = 'Saved values loaded.';
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      updateSilence();
      refresh();
    }
  });
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const device = currentDevice();
      if (device) renderHistory(device);
    }, 200);
  });
  setInterval(updateSilence, 1000);
  setInterval(() => refresh(), 60000);
  loadAccess();
  refresh(true, true);
})();
