import type { ConnectionStatus } from '@collabkit/client';
import type { Peer } from '@collabkit/protocol';

import type { Identity } from '../identity';

export interface SidebarProps {
  identity: Identity;
  peers: Peer[];
  status: ConnectionStatus;
  room: string;
  characters: number;
  onToggleConnection(): void;
}

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  online: 'connected',
  connecting: 'connecting',
  offline: 'offline',
};

export function Sidebar({
  identity,
  peers,
  status,
  room,
  characters,
  onToggleConnection,
}: SidebarProps): JSX.Element {
  return (
    <aside className="sidebar">
      <section className="panel">
        <h2>Session</h2>
        <dl className="facts">
          <div>
            <dt>room</dt>
            <dd>{room}</dd>
          </div>
          <div>
            <dt>you</dt>
            <dd>
              <span className="dot" style={{ background: identity.colour }} />
              {identity.name}
            </dd>
          </div>
          <div>
            <dt>characters</dt>
            <dd>{characters.toLocaleString()}</dd>
          </div>
        </dl>
      </section>

      <section className="panel">
        <h2>
          Editors <span className="count">{peers.length + 1}</span>
        </h2>
        <ul className="peers">
          <li>
            <span className="dot" style={{ background: identity.colour }} />
            {identity.name} <span className="you">you</span>
          </li>
          {peers.map((peer) => (
            <li key={peer.replica}>
              <span className="dot" style={{ background: peer.colour }} />
              {peer.name}
            </li>
          ))}
        </ul>
        {peers.length === 0 ? (
          <p className="hint">
            Open this page in a second tab — or send the link to someone — to see live editing.
          </p>
        ) : null}
      </section>

      <section className="panel">
        <h2>Connection</h2>
        <p className={`status status--${status}`}>
          <span className="status__dot" />
          {STATUS_LABEL[status]}
        </p>
        <button type="button" className="button" onClick={onToggleConnection}>
          {status === 'offline' ? 'Reconnect' : 'Go offline'}
        </button>
        <p className="hint">
          Editing keeps working offline. Reconnecting merges both sides without losing a keystroke.
        </p>
      </section>
    </aside>
  );
}
