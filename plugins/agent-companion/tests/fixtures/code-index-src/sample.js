import { readFileSync } from 'node:fs';

export class Counter {
  constructor(start) { this.value = start; }
  increment(step) {
    return bump(this.value, step);
  }
}

export function bump(value, step) {
  return value + step;
}

export const double = (n) => n * 2;

export function run() {
  const c = new Counter(1);
  return c.increment(double(2));
}
