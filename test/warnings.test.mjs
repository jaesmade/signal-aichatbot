import assert from 'node:assert/strict';
import test from 'node:test';
import { createWarningMonitor, serviceWarnings } from '../public/warnings.mjs';

function reading(sampledAt, { cpu = 25, gpu = 20, zone = 65, temperature = 55, memoryUsed = 1600 } = {}) {
  return {
    cpu: { sampledAt, utilization: cpu, thermalZoneC: zone },
    gpu: { status: 'available', sampledAt, utilization: gpu, temperatureC: temperature, memoryUsed, memoryTotal: 4096 }
  };
}

test('brief load spikes stay quiet and sustained load activates a warning', () => {
  const update = createWarningMonitor();
  for (let now = 1000; now < 13000; now += 2000) {
    assert.deepEqual(update(reading(now, { cpu: 93, gpu: 97 }), now), []);
  }
  const warnings = update(reading(13000, { cpu: 93, gpu: 97 }), 13000);
  assert.deepEqual(warnings.map(warning => warning.id).sort(), ['cpu-load', 'gpu-load']);
  assert.deepEqual(update(reading(15000), 15000), []);
});

test('temperature and VRAM warnings show readings and clear past the recovery threshold', () => {
  const update = createWarningMonitor();
  for (let now = 1000; now < 7000; now += 2000) {
    assert.deepEqual(update(reading(now, { zone: 93, temperature: 86, memoryUsed: 3800 }), now), []);
  }
  const warnings = update(reading(7000, { zone: 93, temperature: 86, memoryUsed: 3800 }), 7000);
  assert.deepEqual(warnings.map(warning => warning.id).sort(), ['gpu-temperature', 'thermal-zone', 'vram']);
  assert.match(warnings.find(warning => warning.id === 'thermal-zone').detail, /93 °C/);
  assert.deepEqual(update(reading(9000, { zone: 89 }), 9000).map(warning => warning.id), ['thermal-zone']);
  assert.deepEqual(update(reading(11000, { zone: 86 }), 11000), []);
});

test('stale, repeated and missing samples do not count as sustained load', () => {
  const update = createWarningMonitor();
  const initial = reading(1000, { zone: 94 });
  assert.deepEqual(update(initial, 1000), []);
  assert.deepEqual(update(initial, 5000), []);
  assert.deepEqual(update(initial, 9000), []);
  assert.deepEqual(update(reading(11000, { zone: 94 }), 11000), []);
  assert.deepEqual(update(reading(13000, { zone: 94 }), 13000), []);
  assert.deepEqual(update(reading(15000, { zone: 94 }), 15000), []);
  assert.equal(update(reading(17000, { zone: 94 }), 17000)[0].id, 'thermal-zone');
  assert.deepEqual(update({ cpu: null, gpu: { status: 'unavailable' } }, 19000), []);
});

test('offline service warnings appear only for confirmed unhealthy checks', () => {
  assert.deepEqual(serviceWarnings(undefined), []);
  assert.deepEqual(serviceWarnings({ n8n: false, model: false }).map(warning => warning.id), ['n8n-offline', 'model-offline']);
  assert.deepEqual(serviceWarnings({ n8n: true, model: true }), []);
});
