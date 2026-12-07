/** An intent is invalidated immediately; native mutations still finish in order. */
export type OpenFluxIntent = { isCurrent: () => boolean };

export class OpenFluxLifecycle {
  private current: OpenFluxIntent | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  begin(): OpenFluxIntent {
    const intent: OpenFluxIntent = { isCurrent: () => this.current === intent };
    this.current = intent;
    return intent;
  }

  run<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
