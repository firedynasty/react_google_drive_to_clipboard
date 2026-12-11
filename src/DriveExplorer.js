import React, { useState } from 'react';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const fullPath = (stack) => '/' + stack.map((folder) => folder.name).join('/');

const fileIcon = (mimeType) => {
  if (mimeType === FOLDER_MIME) return '📁';
  if (mimeType === 'application/vnd.google-apps.document') return '📄';
  if (mimeType === 'application/vnd.google-apps.spreadsheet') return '📊';
  return '📎';
};

export default function DriveExplorer({ cwd, parentListing, listing, busy, onNavigate, onOpen, onOpenInWindow, onRefresh }) {
  const [filter, setFilter] = useState('');
  const folder = cwd[cwd.length - 1];
  const parent = cwd.length > 1 ? cwd[cwd.length - 2] : null;
  const currentParentListing = parent && parentListing.id === parent.id;
  const parentFolders = currentParentListing ? parentListing.files : [];
  const currentListing = listing.id === folder.id;
  const entries = currentListing ? listing.files : [];
  const matches = entries.filter((entry) => entry.name.toLowerCase().includes(filter.toLowerCase()));

  return (
    <aside id="drive-explorer" className="drive-explorer" aria-label="Drive explorer">
      {parent && (
        <div className="drive-explorer-section drive-explorer-parent">
          <div className="drive-explorer-heading">
            <h3 title={fullPath(cwd.slice(0, -1))}>In {parent.name}</h3>
            <button
              type="button"
              className="term-nav-button"
              onClick={() => onNavigate(cwd.slice(0, -1))}
              disabled={busy}
              aria-label="Go to parent folder"
              title={`Go to ${parent.name}`}
            >↑</button>
          </div>
          <nav
            className="drive-explorer-parent-folders"
            aria-label={`Folders in ${parent.name}`}
            aria-busy={!currentParentListing || parentListing.loading}
          >
            {(!currentParentListing || parentListing.loading) && <p className="drive-explorer-status" role="status">Loading folders…</p>}
            {currentParentListing && parentListing.error && <p className="drive-explorer-status term-err" role="alert">{parentListing.error}</p>}
            {currentParentListing && !parentListing.loading && !parentListing.error && parentFolders.length === 0 && (
              <p className="drive-explorer-status">No subfolders.</p>
            )}
            {parentFolders.map((entry) => {
              const isCurrent = entry.id === folder.id;
              return (
                <button
                  type="button"
                  key={entry.id}
                  className={`drive-explorer-entry${isCurrent ? ' active' : ''}`}
                  title={`Go to ${entry.name}`}
                  aria-current={isCurrent ? 'location' : undefined}
                  disabled={busy || parentListing.loading}
                  onClick={() => onNavigate([...cwd.slice(0, -1), { id: entry.id, name: entry.name }])}
                >
                  <span aria-hidden="true">📁</span>
                  <span className="drive-explorer-name">{entry.name}/</span>
                </button>
              );
            })}
          </nav>
        </div>
      )}
      <div className="drive-explorer-section">
        <div className="drive-explorer-heading">
          <h3 title={fullPath(cwd)}>In {folder.name}</h3>
          <button type="button" className="term-nav-button" onClick={onRefresh} disabled={busy || listing.loading} aria-label="Refresh folder" title="Refresh folder">↻</button>
        </div>
        <input
          type="search"
          className="drive-explorer-filter"
          aria-label="Filter current folder"
          placeholder="Filter this folder…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <div className="drive-explorer-files" aria-busy={!currentListing || listing.loading}>
          {(!currentListing || listing.loading) && <p className="drive-explorer-status" role="status">Loading folder…</p>}
          {currentListing && listing.error && <p className="drive-explorer-status term-err" role="alert">{listing.error}</p>}
          {currentListing && !listing.loading && !listing.error && matches.length === 0 && (
            <p className="drive-explorer-status">{entries.length ? 'No matching files or folders.' : 'This folder is empty.'}</p>
          )}
          {matches.map((entry) => (
            <button
              type="button"
              key={entry.id}
              className="drive-explorer-entry"
              title={entry.mimeType === FOLDER_MIME ? `Go to ${entry.name}` : `Open ${entry.name} in Google Drive`}
              disabled={busy || listing.loading}
              onClick={(event) => entry.mimeType === FOLDER_MIME ? onNavigate([...cwd, { id: entry.id, name: entry.name }]) : onOpen(entry, event)}
              onContextMenu={(event) => onOpenInWindow(event, entry)}
            >
              <span aria-hidden="true">{fileIcon(entry.mimeType)}</span>
              <span className="drive-explorer-name">{entry.name}{entry.mimeType === FOLDER_MIME ? '/' : ''}</span>
            </button>
          ))}
        </div>
      </div>
    </aside>
  );
}
