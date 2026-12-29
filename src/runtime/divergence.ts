export class Divergence extends Error {
  constructor(readonly position: number, readonly cause: unknown, readonly path: string,
    readonly recorded: unknown, readonly computed: unknown) {
    super(`Replay diverged at position ${position}: ${path}`);
    this.name = 'Divergence';
  }
}
