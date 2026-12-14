import type { Room } from './room';
import type { Matchmaker } from './matchmaker';
import type { Archive } from './archive';

export interface Env {
  MATCHMAKER: DurableObjectNamespace<Matchmaker>;
  ROOM: DurableObjectNamespace<Room>;
  ARCHIVE: DurableObjectNamespace<Archive>;
}
