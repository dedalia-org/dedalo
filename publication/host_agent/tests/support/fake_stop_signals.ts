/**
 * A StopSignalPort (src/provision/init/stop_signals.ts) a gate drives: `deliver` runs the listeners
 * of one signal in registration order, as the process does; `raise` and `later` are recorded, and
 * `runLater` runs what was deferred (the turn after the delivery).
 */
import type { StopSignal, StopSignalPort } from '../../src/provision/init/stop_signals';

export class FakeStopSignals implements StopSignalPort {
  readonly listeners = new Map<StopSignal, ((signal: StopSignal) => void)[]>();
  readonly raised: StopSignal[] = [];
  private readonly deferred: (() => void)[] = [];

  on(signal: StopSignal, listener: (signal: StopSignal) => void): void {
    this.listeners.set(signal, [...(this.listeners.get(signal) ?? []), listener]);
  }
  removeListener(signal: StopSignal, listener: (signal: StopSignal) => void): void {
    this.listeners.set(signal, (this.listeners.get(signal) ?? []).filter(row => row !== listener));
  }
  listenerCount(signal: StopSignal): number {
    return this.listeners.get(signal)?.length ?? 0;
  }
  raise(signal: StopSignal): void {
    this.raised.push(signal);
  }
  later(task: () => void): void {
    this.deferred.push(task);
  }
  /** One delivery of `signal`: every listener registered now, in order. */
  deliver(signal: StopSignal): void {
    for (const listener of [...(this.listeners.get(signal) ?? [])]) listener(signal);
  }
  runLater(): void {
    for (const task of this.deferred.splice(0)) task();
  }
  /** Listeners of every stop signal, in all. */
  armed(): number {
    return [...this.listeners.values()].reduce((sum, rows) => sum + rows.length, 0);
  }
}
