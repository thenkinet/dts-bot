// alarms-door.js: the door through which the guard (thenkinet/dts-cro, a Worker of its own) hands its alerts to the app.
// It has no public address: only a Worker in the same Cloudflare account can call it, through a service binding to
// `Alarms`. It can only write alerts: it never trades and never touches the pause flag.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { appStore } from '../common.js';
import { alert } from '../telegram.js';

export class Alarms extends WorkerEntrypoint {
  // level: critical, warning or info, or "alive" once a day. True: the app has it (or the emergency backup sent it).
  async tell(level, text) {
    const words = String(text).slice(0, 1_000);
    if (level !== 'alive') return (await alert(this.env, level, words, { wait: true })) === true;
    const app = appStore(this.env);
    return app ? app.guardAlive(words) : false;
  }
}
