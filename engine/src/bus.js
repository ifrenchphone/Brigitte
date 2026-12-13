import { EventEmitter } from 'node:events';

/**
 * Bus interne : le harvester y publie les tweets fraîchement collectés, le
 * user stream (/2/user.json) les repousse aussitôt vers l'app. C'est ce qui
 * rend la timeline quasi temps réel malgré une collecte par passes.
 */
export const bus = new EventEmitter();
bus.setMaxListeners(50);
