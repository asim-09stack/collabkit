import type { Peer } from '@collabkit/protocol';
import { useLayoutEffect, useRef, type ChangeEvent } from 'react';

export interface EditorProps {
  text: string;
  peers: Peer[];
  cursorIndex(peer: Peer): { anchor: number; head: number } | null;
  onChange(next: string): void;
  onCursor(anchor: number, head: number): void;
}

/**
 * A textarea with remote cursors drawn behind it.
 *
 * Remote carets are positioned by rendering the same text into a mirror layer
 * that shares the textarea's font, padding and wrapping, then placing a marker
 * at the character offset. Measuring the textarea's own glyphs is not possible
 * from the DOM, so an identically-styled mirror is the standard way to get
 * positions that stay correct as the text wraps.
 */
export function Editor({ text, peers, cursorIndex, onChange, onCursor }: EditorProps): JSX.Element {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);

  // Keep the mirror scrolled in step with the textarea so markers stay aligned.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const mirror = mirrorRef.current;
    if (!textarea || !mirror) return;
    const sync = (): void => {
      mirror.scrollTop = textarea.scrollTop;
      mirror.scrollLeft = textarea.scrollLeft;
    };
    textarea.addEventListener('scroll', sync);
    sync();
    return () => textarea.removeEventListener('scroll', sync);
  }, []);

  const reportSelection = (): void => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    onCursor(textarea.selectionStart, textarea.selectionEnd);
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    onChange(event.target.value);
    // Report afterwards: the selection has already moved by this point.
    requestAnimationFrame(reportSelection);
  };

  const markers = peers
    .map((peer) => ({ peer, position: cursorIndex(peer) }))
    .filter(
      (entry): entry is { peer: Peer; position: { anchor: number; head: number } } =>
        entry.position !== null,
    );

  return (
    <div className="editor">
      <div className="editor__mirror" ref={mirrorRef} aria-hidden="true">
        {markers.map(({ peer, position }, index) => {
          const offset = Math.min(position.head, text.length);
          return (
            <span className="editor__marker-line" key={peer.replica}>
              <span className="editor__spacer">{text.slice(0, offset)}</span>
              <span className="editor__caret" style={{ background: peer.colour }}>
                {/* Alternate two heights so neighbouring labels stay readable
                    without climbing out of the editor's bounds. */}
                <span
                  className="editor__label"
                  style={{
                    background: peer.colour,
                    bottom: `calc(100% + ${index % 2 === 0 ? 3 : 18}px)`,
                  }}
                >
                  {peer.name}
                </span>
              </span>
            </span>
          );
        })}
      </div>

      <textarea
        ref={textareaRef}
        className="editor__input"
        value={text}
        spellCheck={false}
        placeholder="Start typing. Open this page in another tab to collaborate."
        aria-label="Collaborative document"
        onChange={handleChange}
        onSelect={reportSelection}
        onKeyUp={reportSelection}
        onClick={reportSelection}
      />
    </div>
  );
}
