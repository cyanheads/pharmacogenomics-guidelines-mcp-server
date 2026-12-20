/**
 * @fileoverview Precision and CPU bounds for unbounded source activity-score strings.
 * @module tests/unit/recommendations/decimal.test
 */
import { threadCpuUsage } from 'node:process';
import { expect, it } from 'vitest';
import { decimal } from '@/services/cpic/decimal.js';

it.each([
  ['-000.000', '0'],
  ['+.00500', '0.005'],
  ['-01.0000100', '-1.00001'],
  ['010.', '10'],
  ['3.0000000000000000001', '3.0000000000000000001'],
  ['≥3', null],
  ['1e3', null],
])('normalizes %s exactly', (input, expected) => {
  expect(decimal(input)).toBe(expected);
});

function sample(value: string) {
  const start = threadCpuUsage();
  for (let i = 0; i < 16; i++) decimal(value);
  const elapsed = threadCpuUsage(start);
  const cpuUs = elapsed.user + elapsed.system;
  expect(cpuUs).toBeLessThan(150_000);
  return cpuUs;
}

it.each([
  (n: number) => `0.${'0'.repeat(n)}1`,
  (n: number) => `.${'0'.repeat(n)}`,
  (n: number) => `${'0'.repeat(n)}\ny`,
  (n: number) => '  \r\n'.repeat(n / 4),
])('bounds decimal CPU across 64x input growth (shape %#)', { timeout: 0 }, (input) => {
  const baseline = input(5000);
  for (let length = 5000; length <= 320_000; length *= 2) {
    const value = input(length);
    let growth = Infinity;
    for (let i = 0; i < 5; i++) {
      const small = sample(baseline);
      growth = Math.min(growth, sample(value) / Math.max(1, small));
    }
    expect(growth).toBeLessThan(256);
  }
});
