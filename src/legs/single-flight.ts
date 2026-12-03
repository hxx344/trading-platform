/** A tick that starts while the previous tick is in flight joins that same pass. */
export function singleFlight(run: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  return () => {
    if (running) return running;
    running = run().finally(() => { running = null; });
    return running;
  };
}
