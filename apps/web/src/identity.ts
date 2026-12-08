/**
 * Per-tab identity.
 *
 * A replica id must be unique per *connection*, not per user: two tabs open on
 * the same document are two replicas, and sharing an id would make each one's
 * reconnect evict the other. `sessionStorage` is scoped to the tab, so it
 * survives a reload without being shared.
 */
const STORAGE_KEY = 'collabkit.identity';

const NAMES = [
  'Amber',
  'Basil',
  'Cedar',
  'Delta',
  'Ember',
  'Flint',
  'Garnet',
  'Hazel',
  'Indigo',
  'Juniper',
  'Kestrel',
  'Larch',
];

const COLOURS = [
  '#4f8cff',
  '#37d399',
  '#f5b945',
  '#f87171',
  '#c084fc',
  '#22d3ee',
  '#fb923c',
  '#a3e635',
];

export interface Identity {
  replica: string;
  name: string;
  colour: string;
}

function randomId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

export function loadIdentity(): Identity {
  const stored = sessionStorage.getItem(STORAGE_KEY);
  if (stored) {
    try {
      return JSON.parse(stored) as Identity;
    } catch {
      // Fall through and mint a new identity.
    }
  }
  const suffix = randomId();
  const identity: Identity = {
    replica: `web-${suffix}`,
    name: NAMES[Math.floor(Math.random() * NAMES.length)] ?? 'Guest',
    colour: COLOURS[Math.floor(Math.random() * COLOURS.length)] ?? '#4f8cff',
  };
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(identity));
  return identity;
}

/** Room from `?room=`, defaulting to a shared scratch document. */
export function roomFromLocation(): string {
  const room = new URLSearchParams(window.location.search).get('room');
  return room && room.length > 0 ? room.slice(0, 64) : 'welcome';
}

export function serverUrl(): string {
  const configured = import.meta.env.VITE_COLLAB_URL as string | undefined;
  if (configured) return configured;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.hostname}:8787`;
}
