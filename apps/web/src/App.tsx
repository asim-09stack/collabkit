import { Editor } from './components/Editor';
import { Sidebar } from './components/Sidebar';
import { useCollab } from './useCollab';

export default function App(): JSX.Element {
  const collab = useCollab();

  return (
    <div className="app">
      <header className="masthead">
        <div className="brand">
          <span className="brand__mark" aria-hidden="true" />
          <div>
            <h1>CollabKit</h1>
            <p>Real-time collaborative editing on a conflict-free replicated data type</p>
          </div>
        </div>
      </header>

      {collab.error ? (
        <div className="banner" role="alert">
          {collab.error}
        </div>
      ) : null}

      <main className="layout">
        <Editor
          text={collab.text}
          peers={collab.peers}
          cursorIndex={collab.cursorIndex}
          onChange={collab.setText}
          onCursor={collab.setCursor}
        />
        <Sidebar
          identity={collab.identity}
          peers={collab.peers}
          status={collab.status}
          room={collab.room}
          characters={collab.text.length}
          onToggleConnection={collab.status === 'offline' ? collab.goOnline : collab.goOffline}
        />
      </main>
    </div>
  );
}
