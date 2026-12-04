import { EventEmitter } from 'node:events';
import type { Snapshot } from '../shared/model.js';

export class WorldStore {
  readonly changes = new EventEmitter();
  constructor() { this.changes.setMaxListeners(40); }

  changed() { this.changes.emit('change'); }
  snapshot(): Snapshot {
    return {
      connection: 'connected'
    };
  }
}
