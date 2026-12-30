/**
 * `navigator.locks` de mentira para los tests: jsdom no lo trae. Un pedido por
 * vez para cada nombre, en orden de llegada, y se puede abandonar la espera con
 * `signal`, como el de verdad.
 */
export function fakeLocks(): void {
  const queues = new Map<string, Promise<unknown>>();

  const request = (
    name: string,
    optionsOrWork: LockOptions | (() => Promise<unknown>),
    maybeWork?: () => Promise<unknown>,
  ): Promise<unknown> => {
    const options = typeof optionsOrWork === 'function' ? {} : optionsOrWork;
    const work = typeof optionsOrWork === 'function' ? optionsOrWork : maybeWork!;
    const previous = queues.get(name) ?? Promise.resolve();

    return new Promise((resolve, reject) => {
      let abandoned = false;
      let started = false;
      options.signal?.addEventListener('abort', () => {
        if (started) return;
        abandoned = true;
        reject(new DOMException('Se abandonó la espera.', 'AbortError'));
      });
      queues.set(
        name,
        previous.then(async () => {
          if (abandoned) return;
          started = true;
          await work().then(resolve, reject);
        }),
      );
    });
  };

  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
}
