import type { Room } from './room';
import type { Matchmaker } from './matchmaker';

export interface Env {
  MATCHMAKER: DurableObjectNamespace<Matchmaker>;
  ROOM: DurableObjectNamespace<Room>;
}
