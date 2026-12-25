const maxSampleGap = 7000;
const rules = [
  { id: 'gpu-temperature', sensor: 'gpu', field: 'temperatureC', title: 'High GPU temperature', threshold: 85, recovery: 82, duration: 6000, unit: ' °C' },
  { id: 'thermal-zone', sensor: 'cpu', field: 'thermalZoneC', title: 'High ACPI thermal-zone temperature', threshold: 90, recovery: 87, duration: 6000, unit: ' °C' },
  { id: 'vram', sensor: 'gpu', field: 'memoryPercent', title: 'VRAM nearly full', threshold: 90, recovery: 87, duration: 6000, unit: '%' },
  { id: 'cpu-load', sensor: 'cpu', field: 'utilization', title: 'Sustained high CPU usage', threshold: 90, recovery: 85, duration: 12000, unit: '%' },
  { id: 'gpu-load', sensor: 'gpu', field: 'utilization', title: 'Sustained high GPU usage', threshold: 95, recovery: 90, duration: 12000, unit: '%' }
];

export function createWarningMonitor() {
  const readings = new Map();
  return function updateWarnings(device, now = Date.now()) {
    const gpu = device?.gpu?.status === 'available' ? device.gpu : null;
    const memoryPercent = Number.isFinite(gpu?.memoryUsed) && gpu.memoryTotal > 0
      ? 100 * gpu.memoryUsed / gpu.memoryTotal
      : null;
    const samples = { cpu: device?.cpu, gpu: gpu && { ...gpu, memoryPercent } };
    const warnings = [];

    for (const rule of rules) {
      const sample = samples[rule.sensor];
      const value = sample?.[rule.field];
      const sampledAt = sample?.sampledAt;
      if (!Number.isFinite(value) || !Number.isFinite(sampledAt) || now - sampledAt > maxSampleGap) {
        readings.delete(rule.id);
        continue;
      }
      let previous = readings.get(rule.id);
      if (previous && Math.abs(sampledAt - previous.sampledAt) > maxSampleGap) previous = undefined;

      const limit = previous?.active ? rule.recovery : rule.threshold;
      if (value < limit) {
        readings.delete(rule.id);
        continue;
      }

      const since = Math.min(previous?.since ?? sampledAt, sampledAt);
      const active = previous?.active || sampledAt - since >= rule.duration;
      readings.set(rule.id, { sampledAt, since, active });
      if (active) {
        warnings.push({
          id: rule.id,
          title: rule.title,
          detail: Math.round(value) + rule.unit + ' now · Warning threshold ' + rule.threshold + rule.unit,
          level: 'warning'
        });
      }
    }
    return warnings;
  };
}

export function serviceWarnings(health) {
  const warnings = [];
  if (health?.n8n === false) {
    warnings.push({ id: 'n8n-offline', title: 'n8n is offline', detail: 'New messages cannot reach the chat workflow.', level: 'error' });
  }
  if (health?.localAI === false) {
    warnings.push({ id: 'localai-offline', title: 'LocalAI is unavailable', detail: 'The console could not load the list of local models.', level: 'error' });
  } else if (health?.model === false) {
    warnings.push({ id: 'model-offline', title: 'No local models found', detail: 'Install a chat model in LocalAI to get started.', level: 'error' });
  }
  return warnings;
}
