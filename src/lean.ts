// Trusted Bun clients only. Never expose this process or its private results over HTTP.
import { withReprise } from '../formal/lean/client.mjs';
import { connect, type Session, type Transport } from './lean/client.ts';
import { verification } from './lean/verification.ts';

export type * from './lean/contract.ts';
export type { LeanActor, Run } from './lean/client.ts';
export { Divergence } from './runtime/divergence.ts';
export type LeanClient = Session & ReturnType<typeof verification>;
export type LeanRequestReport = Awaited<ReturnType<LeanClient['searchRequests']>>;

export function withLean<T>(run: (client: LeanClient) => Promise<T>, options?: { timeout?: number }): Promise<T> {
  return withReprise(async (transport: Transport) => {
    const session = await connect(transport);
    return run(Object.freeze({ ...session, ...verification(session) }));
  }, { timeout: options?.timeout, quiet: true });
}
