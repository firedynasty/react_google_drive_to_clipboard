import React, { useState, useEffect, useCallback, useMemo } from 'react';
import * as XLSX from 'xlsx';
import { parseCsvRows, parseCsv } from './csv';
import CsvToSheets from './CsvToSheets';
import Tour from './Tour';
import mammoth from 'mammoth';
import DriveTerminal from './DriveTerminal';
import VimEditor from './VimEditor';
import NoteReadingControls, { useNoteReadingPreferences } from './NoteReadingControls';

const CLIENT_ID = process.env.REACT_APP_GOOGLE_CLIENT_ID;
const SCOPES = 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.readonly';

// Auto-save queued notes to Drive every N notes (mobile safety net)
const AUTO_FLUSH_AT = 5;

// Email label mapping: domain pattern -> friendly label name
// Add your own mappings here! Partial matches work (e.g., 'newsletter' matches 'dailynewsletter.com')
const EMAIL_LABELS = {
  'github.com': 'GitHub',
  'linkedin.com': 'LinkedIn',
  'google.com': 'Google',
  'amazon': 'Amazon',
  'newsletter': 'Newsletters',
  'noreply': 'No-Reply',
  // Add more mappings below:
  // 'example.com': 'Example',
};

// Helper function to get label from domain
const getLabelFromDomain = (domain) => {
  if (!domain) return 'Unknown';
  const lowerDomain = domain.toLowerCase();
  for (const [pattern, label] of Object.entries(EMAIL_LABELS)) {
    if (lowerDomain.includes(pattern.toLowerCase())) {
      return label;
    }
  }
  return domain; // Return raw domain if no match
};

// Convert "HH:MM:SS" / "MM:SS" / plain seconds into a total-seconds integer.
function timeStrToSeconds(str) {
  const parts = str.trim().split(':').map((x) => parseInt(x, 10) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

// Add (or replace) the &t=<seconds> param on a YouTube URL.
function addTimestampToUrl(url, seconds) {
  const qIdx = url.indexOf('?');
  const base = qIdx > -1 ? url.slice(0, qIdx) : url;
  const qs = qIdx > -1 ? url.slice(qIdx + 1) : '';
  const params = qs.split('&').filter((p) => p && !p.startsWith('t='));
  params.push('t=' + seconds);
  return base + '?' + params.join('&');
}

const YOUTUBE_URL_RE = /^https?:\/\/(www\.)?(youtube\.com\/watch\?|youtu\.be\/)/i;
const TIMESTAMP_LINE_RE = /^(\d{1,2}:)?\d{1,2}:\d{2}$/;

// Same URL scheme the Drive terminal's "open -a chrome" uses to open a file
// in its native Google Drive/Docs editor.
function driveFileUrl(fileId, mimeType) {
  if (mimeType === 'application/vnd.google-apps.document') return `https://docs.google.com/document/d/${fileId}/edit`;
  if (mimeType === 'application/vnd.google-apps.spreadsheet') return `https://docs.google.com/spreadsheets/d/${fileId}/edit`;
  if (mimeType === 'application/vnd.google-apps.presentation') return `https://docs.google.com/presentation/d/${fileId}/edit`;
  return `https://drive.google.com/file/d/${fileId}/view`;
}

// ── PARAGRAPH STASH ──────────────────────────────────────────────────────────
// A doc opened in the file modal can be read a paragraph at a time and the
// paragraphs you want collected into a stash, which you then paste somewhere
// that wants prose — Topic Teacher's Material box, a chapter at a time.
//
// This is the web version of ~/.clipboard_collect.md and the clipboard_*.sh
// scripts: a running tab you add to, peek at, copy whole, and clear. Two
// differences, both because a page can do what a shell file cannot:
//   - picking TOGGLES. The scripts could only append, so a mis-copy meant
//     editing the file; here a second click takes the paragraph back out.
//   - Copy All emits document order, not click order, so a chapter reads
//     straight through however you happened to pick at it.
const STASH_KEY = 'drive_paragraph_stash';

// A paragraph is blank-line separated, the same rule formatEmailBody already
// renders with, so what you pick matches what you see. A doc saved with no
// blank lines at all would be one giant paragraph and unpickable, so fall back
// to single lines in that case.
function splitParagraphs(text) {
  if (!text) return [];
  const byBlank = text.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  if (byBlank.length > 1) return byBlank;
  return text.split(/\n/).map(s => s.trim()).filter(Boolean);
}

// Grouped by the file each paragraph came from, document order within a file,
// files in the order you first picked from them. Entries are separated the way
// the collect scripts separate them, so text copied out of here can go back
// through clipboard_collect_split.sh and come out as the same chunks.
function stashToText(stash) {
  const order = [];
  const byFile = new Map();
  stash.forEach(item => {
    if (!byFile.has(item.fileId)) { byFile.set(item.fileId, []); order.push(item.fileId); }
    byFile.get(item.fileId).push(item);
  });
  return order.map(fileId => byFile.get(fileId)
    .slice().sort((a, b) => a.idx - b.idx)
    .map(i => i.text).join('\n\n')
  ).join('\n\n---\n\n');
}

// Clean up pasted notes: collapse runs of blank lines down to a single
// blank line (\n\n), and fold a bare timestamp line ("2:54") sitting under
// a YouTube URL into that URL's &t= param — same math as the old copy-URL
// bookmarklet.
function formatNotesContent(text) {
  const lines = text.replace(/\n{2,}/g, '\n\n').split('\n');
  const merged = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (YOUTUBE_URL_RE.test(line)) {
      // The timestamp may sit right below the URL, or one blank line down —
      // either way it's still "underneath" the link.
      let j = i + 1;
      if (lines[j] !== undefined && lines[j].trim() === '') j++;
      const candidate = lines[j] !== undefined ? lines[j].trim() : '';
      if (TIMESTAMP_LINE_RE.test(candidate)) {
        merged.push(addTimestampToUrl(line, timeStrToSeconds(candidate)));
        i = j; // consume through the timestamp line (and any blank line before it)
        continue;
      }
    }
    merged.push(lines[i]);
  }
  // A YouTube URL line marks the end of a note entry — make sure one blank
  // line separates it from whatever comes next, even if the raw notes had
  // no spacing between entries at all.
  const out = [];
  for (let i = 0; i < merged.length; i++) {
    out.push(merged[i]);
    const next = merged[i + 1];
    if (YOUTUBE_URL_RE.test(merged[i].trim()) && next !== undefined && next.trim() !== '') {
      out.push('');
    }
  }
  return out.join('\n');
}

function DriveSearch() {
  const noteReadingPreferences = useNoteReadingPreferences();
  const [accessToken, setAccessToken] = useState(null);
  const [status, setStatus] = useState('');
  const [csvToolOpen, setCsvToolOpen] = useState(false);
  const [tokenClient, setTokenClient] = useState(null);
  const [emails, setEmails] = useState([]);
  const [emailLoading, setEmailLoading] = useState(false);
  const [emailDateRange, setEmailDateRange] = useState('today');
  const [selectedLabel, setSelectedLabel] = useState('All');
  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [fileContent, setFileContent] = useState('');
  const [currentFileName, setCurrentFileName] = useState('');
  const [currentFileId, setCurrentFileId] = useState('');
  const [currentFileMimeType, setCurrentFileMimeType] = useState('');
  const [currentSheetName, setCurrentSheetName] = useState('');
  const [isEditMode, setIsEditMode] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [fileFormatted, setFileFormatted] = useState(false); // TXT>MD toggle for the file modal
  const [fileFontSize, setFileFontSize] = useState(18);
  const [emailModal, setEmailModal] = useState({ open: false, email: null, body: '', loading: false, fromPillLabel: null });
  const [gmailLabels, setGmailLabels] = useState([]);
  const [selectedGmailLabel, setSelectedGmailLabel] = useState('');
  const [applyingLabel, setApplyingLabel] = useState(false);
  const [deletingEmails, setDeletingEmails] = useState(false);
  const [senderSearch, setSenderSearch] = useState('');
  const [senderEmails, setSenderEmails] = useState([]);
  const [senderSearchLoading, setSenderSearchLoading] = useState(false);
  const [deletingSenderEmails, setDeletingSenderEmails] = useState(false);
  const [confirmingSenderDelete, setConfirmingSenderDelete] = useState(false);
  const [sheetPickerOpen, setSheetPickerOpen] = useState(false);
  const [sheetNames, setSheetNames] = useState([]);
  const [pendingWorkbook, setPendingWorkbook] = useState(null);
  const [pendingFileName, setPendingFileName] = useState('');
  const [pendingFileId, setPendingFileId] = useState('');
  const [pendingFileMimeType, setPendingFileMimeType] = useState('');
  const [copyCellIndex, setCopyCellIndex] = useState(2);
  // Paragraph stash (see PARAGRAPH STASH above). Picking is the point of opening
  // a doc here, so it starts ON at every load and is deliberately NOT restored:
  // turning it off is a per-document detour, not a preference worth remembering.
  const [pickMode, setPickMode] = useState(true);
  // The picks themselves ARE restored, so closing the modal, switching docs or
  // reloading the tab does not lose them — the stash is a session's worth of
  // collecting, not one document's.
  const [stash, setStash] = useState(() => {
    try { return JSON.parse(localStorage.getItem(STASH_KEY)) || []; } catch (e) { return []; }
  });
  const [stashOpen, setStashOpen] = useState(false);
  const [appendNote, setAppendNote] = useState('');
  const [pendingNotes, setPendingNotes] = useState([]); // queued notes not yet saved to Drive
  const [savingNotes, setSavingNotes] = useState(false);
  const appendInputRef = React.useRef(null); // quick-note input, refocused after each Add
  const contentScrollRef = React.useRef(null); // file modal's scrollable content (pre/formatted/textarea), for the page-down button
  const [showRowInput, setShowRowInput] = useState(false);
  const [newChinese, setNewChinese] = useState('');
  const [newPinyin, setNewPinyin] = useState('');
  const [newEnglish, setNewEnglish] = useState('');
  const [newActivity, setNewActivity] = useState('break');
  const [newTime, setNewTime] = useState('');
  const [newDate, setNewDate] = useState('');
  const [addingRow, setAddingRow] = useState(false);
  const [selectedRow, setSelectedRow] = useState(null);
  const [addRowMode, setAddRowMode] = useState('chinese'); // 'chinese' or 'time'
  const [trashEmails, setTrashEmails] = useState([]); // emails dragged to trash board
  const [draggedEmail, setDraggedEmail] = useState(null); // currently dragged email id
  const dragStartXRef = React.useRef(null); // X position when drag started
  const dragStartTimeRef = React.useRef(null); // timestamp when drag started
  const dragFlickedRef = React.useRef(false); // prevent double-trigger on flick
  const [selectedTrashLabel, setSelectedTrashLabel] = useState(null); // clicked pill in right board filters list
  const [keepPillModal, setKeepPillModal] = useState({ open: false, label: null }); // keep domain pill modal
  const [pillDeleteMap, setPillDeleteMap] = useState({}); // emailId -> 'y'|'n' for pill modal trash selection
  const [emailFormatted, setEmailFormatted] = useState(false); // TXT>MD toggle
  const [emailFontSize, setEmailFontSize] = useState(14); // modal font size
  const tokenExpiryRef = React.useRef(null); // timestamp when current token expires
  const tokenResolveRef = React.useRef(null); // pending silent-refresh promise handlers
  const tokenPromiseRef = React.useRef(null); // in-flight silent-refresh promise

  // Dropbox state
  const [dbxSignedIn, setDbxSignedIn] = useState(false);

  // Tree state
  const [treeFolderId, setTreeFolderId] = useState('root');
  const [treeFolderName, setTreeFolderName] = useState('My Drive');
  const [treeBreadcrumb, setTreeBreadcrumb] = useState([]);
  const [treeDepth, setTreeDepth] = useState(2);
  const [treeLines, setTreeLines] = useState([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeSummary, setTreeSummary] = useState('');
  const [treeFoldersOnly, setTreeFoldersOnly] = useState(false);
  const [treeExclude, setTreeExclude] = useState('');
  const [treeFolderSearch, setTreeFolderSearch] = useState('');
  const [lastMoveFolderName, setLastMoveFolderName] = useState('');
  const [recentFiles, setRecentFiles] = useState([]);
  // The shell's $f. Deliberately not saved: each page load starts untagged.
  const [taggedFile, setTaggedFile] = useState(null);
  // A Recent click: the shell cds to that file's folder.
  const [goToFile, setGoToFile] = useState(null);
  // A 🏷 click: the shell appends this clipboard text to $f.
  const [pasteRequest, setPasteRequest] = useState(null);
  const [recentOpen, setRecentOpen] = useState(false);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentType, setRecentType] = useState('all'); // 'all' | 'docs' | 'sheets'
  const [recentCount, setRecentCount] = useState(20); // 10 | 20 | 50
  const [recentSort, setRecentSort] = useState('viewedByMeTime'); // 'viewedByMeTime' | 'modifiedTime'
  const recentWrapperRef = React.useRef(null);
  const [terminalOpen, setTerminalOpen] = useState(() => {
    try { return localStorage.getItem('driveTerminal.open') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('driveTerminal.open', terminalOpen ? '1' : '0'); } catch { /* storage unavailable */ }
  }, [terminalOpen]);

  // Light/dark theme for the file modal and terminal (persists across visits).
  const [uiTheme, setUiTheme] = useState(() => {
    try { return localStorage.getItem('driveUiTheme') || 'dark'; } catch { return 'dark'; }
  });
  useEffect(() => {
    try { localStorage.setItem('driveUiTheme', uiTheme); } catch { /* storage unavailable */ }
  }, [uiTheme]);

  useEffect(() => {
    const initClient = () => {
      if (window.google && window.google.accounts) {
        const client = window.google.accounts.oauth2.initTokenClient({
          client_id: CLIENT_ID,
          scope: SCOPES,
          callback: (response) => {
            if (response.access_token) {
              setAccessToken(response.access_token);
              tokenExpiryRef.current = Date.now() + (response.expires_in || 3600) * 1000;
              setStatus('Signed in');
              if (tokenResolveRef.current) {
                tokenResolveRef.current.resolve(response.access_token);
                tokenResolveRef.current = null;
              }
            } else if (tokenResolveRef.current) {
              tokenResolveRef.current.reject(new Error(response.error || 're-auth failed'));
              tokenResolveRef.current = null;
            }
            tokenPromiseRef.current = null;
          },
        });
        setTokenClient(client);
      }
    };

    // Wait for Google script to load
    if (window.google) {
      initClient();
    } else {
      const checkGoogle = setInterval(() => {
        if (window.google) {
          clearInterval(checkGoogle);
          initClient();
        }
      }, 100);
      return () => clearInterval(checkGoogle);
    }
  }, []);

  // Check Dropbox token on mount (handles redirect-based fallback too)
  useEffect(() => {
    const check = async () => {
      if (window._dropboxReady) await window._dropboxReady;
      if (window.getDropboxAccessToken && window.getDropboxAccessToken()) {
        setDbxSignedIn(true);
      }
    };
    check();
    // Listen for popup postMessage token
    const handler = (e) => {
      if (e.origin !== window.location.origin) return;
      if (e.data && e.data.type === 'dropbox-token') setDbxSignedIn(true);
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);

  const handleSignIn = () => {
    if (tokenClient) {
      tokenClient.requestAccessToken();
    }
  };

  const handleSignOut = () => {
    if (accessToken) {
      window.google.accounts.oauth2.revoke(accessToken);
      setAccessToken(null);
      setTaggedFile(null);
      // Otherwise the next sign-in's new shell would run them again.
      setGoToFile(null);
      setPasteRequest(null);
      setStatus('Signed out');
    }
    tokenExpiryRef.current = null;
    tokenResolveRef.current = null;
    tokenPromiseRef.current = null;
  };

  // Returns a valid access token, silently refreshing if the current one expired.
  // Google tokens last 1 hour — without this, saves fail mid-session.
  const ensureFreshToken = useCallback(() => {
    if (accessToken && tokenExpiryRef.current && Date.now() < tokenExpiryRef.current - 60000) {
      return Promise.resolve(accessToken);
    }
    if (!tokenClient) return Promise.reject(new Error('not signed in'));
    if (tokenPromiseRef.current) return tokenPromiseRef.current; // refresh already in flight
    tokenPromiseRef.current = new Promise((resolve, reject) => {
      tokenResolveRef.current = { resolve, reject };
      try {
        tokenClient.requestAccessToken({ prompt: '' });
      } catch (e) {
        tokenResolveRef.current = null;
        tokenPromiseRef.current = null;
        reject(e);
      }
    });
    return tokenPromiseRef.current;
  }, [accessToken, tokenClient]);

  const listDriveFolder = useCallback(async (folderId) => {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    let files = [];
    let pageToken = '';
    do {
      const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType)&orderBy=folder,name&pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error?.message || `HTTP ${res.status}`);
      }
      const data = await res.json();
      files = files.concat(data.files || []);
      pageToken = data.nextPageToken || '';
    } while (pageToken);
    return files.map((f) => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      isFolder: f.mimeType === 'application/vnd.google-apps.folder',
    }));
  }, [accessToken]);

  const loadTree = useCallback(async (folderId, folderName, breadcrumb, maxDepth) => {
    if (!accessToken) return;
    setTreeLoading(true);
    setTreeLines([]);
    setTreeSummary('');
    setTreeFolderId(folderId);
    setTreeFolderName(folderName);
    setTreeBreadcrumb(breadcrumb);
    setTreeFolderSearch('');

    try {
      const buildNode = async (id, currentDepth) => {
        setStatus(`Loading tree... (depth ${currentDepth}/${maxDepth})`);
        const entries = await listDriveFolder(id);
        const nodes = [];
        for (const entry of entries) {
          const node = { ...entry, children: [] };
          if (entry.isFolder && currentDepth < maxDepth) {
            try { node.children = await buildNode(entry.id, currentDepth + 1); } catch { /* show without children */ }
          }
          nodes.push(node);
        }
        return nodes;
      };

      const tree = await buildNode(folderId, 1);
      const lines = [];
      let dirCount = 0;
      let fileCount = 0;

      const flatten = (nodes, prefix, ancestorPath, parentFolderId) => {
        nodes.forEach((node, index) => {
          const isLast = index === nodes.length - 1;
          const connector = isLast ? '\u2514\u2500\u2500 ' : '\u251C\u2500\u2500 ';
          const icon = node.isFolder ? '\uD83D\uDCC1' : '\uD83D\uDCC4';
          const driveUrl = node.isFolder
            ? `https://drive.google.com/drive/folders/${node.id}`
            : `https://drive.google.com/file/d/${node.id}/view`;
          const fullPath = ancestorPath ? `${ancestorPath}/${node.name}` : node.name;
          if (node.isFolder) dirCount++; else fileCount++;
          lines.push({ prefix: prefix + connector, icon, name: node.name, fullPath, id: node.id, mimeType: node.mimeType, isFolder: node.isFolder, url: driveUrl, parentId: parentFolderId });
          if (node.children.length > 0) {
            flatten(node.children, prefix + (isLast ? '    ' : '\u2502   '), fullPath, node.id);
          }
        });
      };

      flatten(tree, '', '', folderId);
      setTreeLines(lines);
      setTreeSummary(`${dirCount} directories, ${fileCount} files`);
      setStatus(`Tree loaded: ${dirCount} directories, ${fileCount} files`);
    } catch (error) {
      setStatus('Error loading tree: ' + error.message);
    } finally {
      setTreeLoading(false);
    }
  }, [accessToken, listDriveFolder]);


  useEffect(() => {
    if (!recentOpen) return;
    const onMouseDown = (e) => {
      if (recentWrapperRef.current && !recentWrapperRef.current.contains(e.target)) {
        setRecentOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setRecentOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [recentOpen]);

  const fetchRecentFiles = useCallback(async (type = recentType, count = recentCount, sort = recentSort) => {
    if (!accessToken) return;
    setRecentLoading(true);
    setRecentOpen(true);
    try {
      const token = await ensureFreshToken();
      const mimeClause =
        type === 'sheets' ? "mimeType='application/vnd.google-apps.spreadsheet'"
        : type === 'docs' ? "mimeType='application/vnd.google-apps.document'"
        : "(mimeType='application/vnd.google-apps.spreadsheet' or mimeType='application/vnd.google-apps.document')";
      const q = encodeURIComponent(`${mimeClause} and trashed=false`);
      const fields = 'files(id,name,mimeType,viewedByMeTime,modifiedTime)';
      const url = `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=${sort}+desc&pageSize=${count}&fields=${fields}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error?.message || `HTTP ${res.status}`);
      }
      const data = await res.json();
      setRecentFiles(data.files ?? []);
    } catch (e) {
      setStatus('Error fetching recent files: ' + e.message);
    } finally {
      setRecentLoading(false);
    }
  }, [accessToken, ensureFreshToken, recentType, recentCount, recentSort]);

  const handleFileClick = async (fileId, fileName, mimeType, { edit = false } = {}) => {
    if (pendingNotes.length > 0 && !window.confirm(`Discard ${pendingNotes.length} unsaved note(s) for "${currentFileName}"?`)) return;
    setStatus(`Fetching ${fileName}...`);

    try {
      let content;

      // Handle native Google Sheets - export as XLSX to get all sheets
      if (mimeType === 'application/vnd.google-apps.spreadsheet') {
        const exportMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        const response = await fetch(
          `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=${encodeURIComponent(exportMime)}`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );
        if (!response.ok) throw new Error('Export failed');
        const arrayBuffer = await response.arrayBuffer();
        const workbook = XLSX.read(new Uint8Array(arrayBuffer), { type: 'array' });

        if (workbook.SheetNames.length === 1) {
          content = XLSX.utils.sheet_to_csv(workbook.Sheets[workbook.SheetNames[0]]);
          setCurrentSheetName(workbook.SheetNames[0]);
        } else {
          setPendingWorkbook(workbook);
          setPendingFileName(fileName);
          setPendingFileId(fileId);
          setPendingFileMimeType(mimeType);
          setSheetNames(workbook.SheetNames);
          setSheetPickerOpen(true);
          setStatus(`"${fileName}" has ${workbook.SheetNames.length} sheets - pick one`);
          return;
        }
      } else if (mimeType.startsWith('application/vnd.google-apps')) {
        // Other Google Apps files (Docs, Slides, etc.)
        const response = await fetch(
          `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=${encodeURIComponent('text/plain')}`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );
        if (!response.ok) throw new Error('Export failed');
        content = await response.text();
        // Drive exports CRLF line endings; normalize to LF — the Docs API
        // would otherwise treat each \r as an extra paragraph break on save
        content = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      } else if (/\.xlsx?$/i.test(fileName)) {
        // Excel files - download as binary and parse with SheetJS
        const response = await fetch(
          `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );
        if (!response.ok) throw new Error('Download failed');
        const arrayBuffer = await response.arrayBuffer();
        const workbook = XLSX.read(new Uint8Array(arrayBuffer), { type: 'array' });

        if (workbook.SheetNames.length === 1) {
          content = XLSX.utils.sheet_to_csv(workbook.Sheets[workbook.SheetNames[0]]);
          setCurrentSheetName(workbook.SheetNames[0]);
          mimeType = 'application/vnd.google-apps.spreadsheet';
        } else {
          // Multiple sheets - show picker
          setPendingWorkbook(workbook);
          setPendingFileName(fileName);
          setPendingFileId(fileId);
          setPendingFileMimeType(mimeType);
          setSheetNames(workbook.SheetNames);
          setSheetPickerOpen(true);
          setStatus(`"${fileName}" has ${workbook.SheetNames.length} sheets - pick one`);
          return;
        }
      } else if (/\.docx$/i.test(fileName)) {
        // Word files — download binary and convert with mammoth
        const response = await fetch(
          `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!response.ok) throw new Error('Download failed');
        const arrayBuffer = await response.arrayBuffer();
        const result = await mammoth.extractRawText({ arrayBuffer });
        content = result.value;
      } else {
        // Regular files - download content
        const response = await fetch(
          `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );
        if (!response.ok) throw new Error('Download failed');
        content = await response.text();
      }

      setFileContent(content);
      setCurrentFileName(fileName);
      setCurrentFileId(fileId);
      setCurrentFileMimeType(mimeType);
      // The terminal's vim command opens straight into the vim editor
      setIsEditMode(edit);
      setFileFormatted(false);
      setEditContent(edit ? content : '');
      setAppendNote('');
      setPendingNotes([]);
      setStatus(`Loaded "${fileName}"`);
    } catch (error) {
      setStatus('Error: ' + error.message);
    }
  };


  // Fetch file text without touching modal state — used for "→ DB" button
  const fetchTextContent = async (fileId, fileName, mimeType) => {
    if (mimeType === 'application/vnd.google-apps.spreadsheet') {
      const exportMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=${encodeURIComponent(exportMime)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) throw new Error('Export failed');
      const arrayBuffer = await res.arrayBuffer();
      const workbook = XLSX.read(new Uint8Array(arrayBuffer), { type: 'array' });
      return XLSX.utils.sheet_to_csv(workbook.Sheets[workbook.SheetNames[0]]);
    } else if (mimeType.startsWith('application/vnd.google-apps')) {
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=${encodeURIComponent('text/plain')}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) throw new Error('Export failed');
      const text = await res.text();
      return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    } else if (/\.xlsx?$/i.test(fileName)) {
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) throw new Error('Download failed');
      const arrayBuffer = await res.arrayBuffer();
      const workbook = XLSX.read(new Uint8Array(arrayBuffer), { type: 'array' });
      return XLSX.utils.sheet_to_csv(workbook.Sheets[workbook.SheetNames[0]]);
    } else if (/\.docx$/i.test(fileName)) {
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) throw new Error('Download failed');
      const arrayBuffer = await res.arrayBuffer();
      const result = await mammoth.extractRawText({ arrayBuffer });
      return result.value;
    } else {
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) throw new Error('Download failed');
      return await res.text();
    }
  };

  const DROPBOX_CLIPBOARD_PATH = '/blob_vercel_replacement/blob_clipboard_content.txt';

  const sendToDropbox = async (fileId, fileName, mimeType) => {
    const doUpload = async () => {
      try {
        setStatus(`Fetching "${fileName}"...`);
        const content = await fetchTextContent(fileId, fileName, mimeType);
        await window.dropboxUploadFile(DROPBOX_CLIPBOARD_PATH, content);
        setDbxSignedIn(true);
        setStatus(`Sent "${fileName}" → Dropbox`);
      } catch (err) {
        setStatus('Dropbox error: ' + err.message);
      }
    };

    if (window.getDropboxAccessToken && window.getDropboxAccessToken()) {
      doUpload();
    } else {
      setStatus('Opening Dropbox sign-in…');
      window.dropboxSignInPopup(doUpload);
    }
  };

  const pickSheet = (sheetName) => {
    const sheet = pendingWorkbook.Sheets[sheetName];
    const csv = XLSX.utils.sheet_to_csv(sheet);
    setFileContent(csv);
    setCurrentFileName(`${pendingFileName} [${sheetName}]`);
    setCurrentFileId(pendingFileId);
    setCurrentFileMimeType(pendingFileMimeType || 'application/vnd.google-apps.spreadsheet');
    setCurrentSheetName(sheetName);
    setIsEditMode(false);
    setEditContent('');
    setAppendNote('');
    setPendingNotes([]);
    setSheetPickerOpen(false);
    setPendingWorkbook(null);
    setPendingFileName('');
    setPendingFileId('');
    setPendingFileMimeType('');
    setSheetNames([]);
    setStatus(`Loaded sheet "${sheetName}"`);
  };

  // Writes content to Google Drive using the API appropriate for the file type.
  // Throws on failure; does not touch component state.
  const writeContentToGoogleDrive = async (contentToSave, token = accessToken) => {
    if (currentFileMimeType === 'application/vnd.google-apps.spreadsheet') {
      // Native Google Sheets: parse CSV back into rows and write via Sheets API
      const sheetName = currentSheetName || 'Sheet1';

      console.log('[Save Sheets] mimeType:', currentFileMimeType);
      console.log('[Save Sheets] fileId:', currentFileId);
      console.log('[Save Sheets] sheetName:', sheetName);
      console.log('[Save Sheets] contentToSave length:', contentToSave.length);
      console.log('[Save Sheets] contentToSave preview:', contentToSave.substring(0, 200));

      // Parse the edited CSV text into a 2D array
      const rows = [];
      let remaining = contentToSave.trim();
      while (remaining.length > 0) {
        const parsed = parseCsvRows(remaining);
        rows.push(parsed.cells);
        remaining = parsed.rest;
      }

      console.log('[Save Sheets] parsed rows count:', rows.length);
      console.log('[Save Sheets] first row:', rows[0]);
      console.log('[Save Sheets] last row:', rows[rows.length - 1]);

      // Clear the sheet first, then write new values
      const encodedSheet = encodeURIComponent(sheetName);
      const clearUrl = `https://sheets.googleapis.com/v4/spreadsheets/${currentFileId}/values/${encodedSheet}:clear`;
      console.log('[Save Sheets] clearing:', clearUrl);

      const clearResp = await fetch(clearUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });

      console.log('[Save Sheets] clear status:', clearResp.status);
      if (!clearResp.ok) {
        const errorText = await clearResp.text();
        console.error('[Save Sheets] clear error body:', errorText);
        let errorMsg;
        try { errorMsg = JSON.parse(errorText).error?.message; } catch(e) {}
        throw new Error(errorMsg || `Clear failed: HTTP ${clearResp.status} — ${errorText.substring(0, 200)}`);
      }

      // Write the new values
      if (rows.length > 0) {
        const updateUrl = `https://sheets.googleapis.com/v4/spreadsheets/${currentFileId}/values/${encodedSheet}!A1?valueInputOption=RAW`;
        console.log('[Save Sheets] updating:', updateUrl);

        const updateResp = await fetch(updateUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: rows }),
        });

        console.log('[Save Sheets] update status:', updateResp.status);
        if (!updateResp.ok) {
          const errorText = await updateResp.text();
          console.error('[Save Sheets] update error body:', errorText);
          let errorMsg;
          try { errorMsg = JSON.parse(errorText).error?.message; } catch(e) {}
          throw new Error(errorMsg || `Update failed: HTTP ${updateResp.status} — ${errorText.substring(0, 200)}`);
        }

        const updateData = await updateResp.json();
        console.log('[Save Sheets] update response:', updateData);
      }
    } else if (currentFileMimeType === 'application/vnd.google-apps.document') {
      // Native Google Docs: delete all content then insert new text via Docs API
      const docResp = await fetch(
        `https://docs.googleapis.com/v1/documents/${currentFileId}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!docResp.ok) {
        const errorText = await docResp.text();
        let errorMsg;
        try { errorMsg = JSON.parse(errorText).error?.message; } catch(e) {}
        throw new Error(errorMsg || `Doc read failed: HTTP ${docResp.status}`);
      }
      const doc = await docResp.json();

      const requests = [];
      const endIndex = doc.body.content[doc.body.content.length - 1].endIndex;
      if (endIndex > 2) {
        requests.push({
          deleteContentRange: {
            range: { startIndex: 1, endIndex: endIndex - 1 }
          }
        });
      }
      if (contentToSave) {
        // Strip \r — the Docs API treats it as an extra paragraph break
        const normalizedText = contentToSave.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        requests.push({
          insertText: {
            location: { index: 1 },
            text: normalizedText
          }
        });

        // insertText only inserts plain text — it does not auto-link URLs the
        // way typing into the Docs UI does, so every link would otherwise
        // paste back in unclickable. Re-apply link styling to each URL,
        // using indices relative to the text just inserted above.
        const urlRe = /https?:\/\/\S+/g;
        let match;
        while ((match = urlRe.exec(normalizedText)) !== null) {
          const startIndex = 1 + match.index;
          const endIndex = startIndex + match[0].length;
          requests.push({
            updateTextStyle: {
              range: { startIndex, endIndex },
              textStyle: { link: { url: match[0] } },
              fields: 'link',
            }
          });
        }
      }

      const updateResp = await fetch(
        `https://docs.googleapis.com/v1/documents/${currentFileId}:batchUpdate`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ requests }),
        }
      );
      if (!updateResp.ok) {
        const errorData = await updateResp.json().catch(() => ({}));
        throw new Error(errorData.error?.message || `HTTP ${updateResp.status}`);
      }
    } else {
      // Regular files: upload via Drive API
      const response = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files/${currentFileId}?uploadType=media`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'text/plain',
          },
          body: contentToSave,
        }
      );

      if (!(response.status >= 200 && response.status < 300)) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error?.message || `HTTP ${response.status}`);
      }
    }
  };

  const saveFileToGoogleDrive = async () => {
    console.log('[Save] currentFileId:', currentFileId, 'accessToken:', !!accessToken);
    if (!currentFileId) { setStatus('Error: no file ID — re-open the file and try again'); return false; }

    setSaving(true);
    setStatus(`Saving "${currentFileName}"...`);

    let token;
    try {
      token = await ensureFreshToken();
    } catch (e) {
      setSaving(false);
      setStatus('Session expired — please sign in again');
      return false;
    }

    // Log token info (first 20 chars only for safety)
    console.log('[Save] accessToken present:', !!accessToken, accessToken?.substring(0, 20) + '...');
    console.log('[Save] currentFileMimeType:', currentFileMimeType);
    console.log('[Save] currentSheetName:', currentSheetName);
    console.log('[Save] isEditMode:', isEditMode);

    try {
      const contentToSave = isEditMode ? editContent : fileContent;
      console.log('[Save] contentToSave length:', contentToSave?.length, 'from:', isEditMode ? 'editContent' : 'fileContent');

      await writeContentToGoogleDrive(contentToSave, token);

      // Update local state (a full save includes any queued notes)
      setFileContent(contentToSave); // stays in the editor, like :w
      setPendingNotes([]);
      setStatus(`Saved "${currentFileName}" successfully!`);
      return true;
    } catch (error) {
      setStatus('Error saving: ' + error.message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  // Close the file window. A file being edited with unsaved changes is saved first (and stays open if that fails);
  // a file opened just to read is never written.
  const closeFileModal = async () => {
    if (isEditMode && editContent !== fileContent) {
      if (!(await saveFileToGoogleDrive())) return;
    } else if (pendingNotes.length > 0 && !window.confirm(`Discard ${pendingNotes.length} unsaved note(s) for "${currentFileName}"?`)) {
      return;
    }
    setFileContent('');
    setCurrentFileName('');
    setCurrentFileId('');
    setCurrentFileMimeType('');
    setIsEditMode(false);
    setEditContent('');
    setAppendNote('');
    setPendingNotes([]);
    setShowRowInput(false);
    setFileFormatted(false);
  };

  // ── Paragraph stash ────────────────────────────────────────────────────────
  useEffect(() => {
    try { localStorage.setItem(STASH_KEY, JSON.stringify(stash)); } catch (e) {}
  }, [stash]);

  const paragraphs = useMemo(
    () => (pickMode ? splitParagraphs(fileContent) : []),
    [pickMode, fileContent]
  );

  // Identity is file + position, not the text: two paragraphs in a doc can read
  // the same ("Mr. Bennet made no answer.") and must still pick independently.
  const isPicked = (idx) => stash.some(i => i.fileId === currentFileId && i.idx === idx);

  const togglePick = (idx, text) => {
    setStash(prev => {
      const at = prev.findIndex(i => i.fileId === currentFileId && i.idx === idx);
      if (at >= 0) return prev.filter((_, n) => n !== at);
      return [...prev, { fileId: currentFileId, fileName: currentFileName, idx, text }];
    });
  };

  const copyStash = async () => {
    if (stash.length === 0) return;
    const text = stashToText(stash);
    try {
      await navigator.clipboard.writeText(text);
      setStatus(`Copied ${stash.length} paragraph(s), ${text.length} chars \u2014 paste into Topic Teacher`);
    } catch (e) {
      // Safari and any non-secure context refuse writeText; the textarea trick
      // still works there because it rides on a real user gesture.
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setStatus(`Copied ${stash.length} paragraph(s), ${text.length} chars`);
    }
  };

  const clearStash = () => {
    if (stash.length === 0) return;
    if (!window.confirm(`Clear all ${stash.length} stashed paragraph(s)?`)) return;
    setStash([]);
    setStashOpen(false);
    setStatus('Stash cleared');
  };

  // Queue a note locally (updates the view immediately) — no API call until Save.
  // Auto-flushes to Drive every AUTO_FLUSH_AT notes so mobile tab kills lose at most a few notes.
  const queueNote = () => {
    const note = appendNote.trim();
    if (!note) { setStatus('Type a note first'); return; }
    if (!currentFileId) { setStatus('Error: no file ID — re-open the file'); return; }

    let newContent;
    if (currentFileMimeType === 'application/vnd.google-apps.spreadsheet') {
      const escaped = /[",\n]/.test(note) ? '"' + note.replace(/"/g, '""') + '"' : note;
      newContent = fileContent.trimEnd() + '\n' + escaped;
    } else {
      // Paragraph-style: one empty line between notes
      const base = fileContent.replace(/\n+$/, '');
      newContent = (base ? base + '\n\n' : '') + note + '\n';
    }
    const newQueue = [...pendingNotes, note];
    setFileContent(newContent);
    setPendingNotes(newQueue);
    setAppendNote('');
    appendInputRef.current?.focus(); // keep mobile keyboard open for the next note

    if (newQueue.length >= AUTO_FLUSH_AT) {
      savePendingNotes(newQueue, newContent);
    } else {
      setStatus(`Note queued (${newQueue.length} unsaved)`);
    }
  };

  // Flush queued notes to Google Drive in a single call.
  // Overrides are passed by the auto-flush path since state updates haven't landed yet.
  const savePendingNotes = async (notesOverride, contentOverride) => {
    if (savingNotes) return; // a flush is already in flight — notes stay queued for the next one
    // Guard: when used as an onClick handler, React passes the event as the first arg
    const notesToSave = Array.isArray(notesOverride) ? notesOverride : pendingNotes;
    const contentToSave = typeof contentOverride === 'string' ? contentOverride : fileContent;
    if (notesToSave.length === 0) return;
    if (!currentFileId) { setStatus('Error: no file ID — re-open the file'); return; }

    setSavingNotes(true);
    setStatus(`Saving ${notesToSave.length} note(s) to "${currentFileName}"...`);

    let token;
    try {
      token = await ensureFreshToken();
    } catch (e) {
      setSavingNotes(false);
      setStatus('Session expired — please sign in again');
      return;
    }

    try {
      if (currentFileMimeType === 'application/vnd.google-apps.spreadsheet') {
        // Sheets: append queued notes as new rows in one call
        const sheetName = currentSheetName || 'Sheet1';
        const encodedSheet = encodeURIComponent(sheetName);
        const appendUrl = `https://sheets.googleapis.com/v4/spreadsheets/${currentFileId}/values/${encodedSheet}!A:A:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

        const resp = await fetch(appendUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: notesToSave.map(n => [n]) }),
        });

        if (!resp.ok) {
          const errorText = await resp.text();
          let errorMsg;
          try { errorMsg = JSON.parse(errorText).error?.message; } catch(e) {}
          throw new Error(errorMsg || `Append failed: HTTP ${resp.status}`);
        }
      } else {
        // Docs / text files: fileContent already includes the queued lines — write once
        await writeContentToGoogleDrive(contentToSave, token);
      }

      setStatus(`Saved ${notesToSave.length} note(s) to "${currentFileName}"`);
      // Remove only the notes that were saved — keep any queued while the save was in flight
      setPendingNotes(prev => prev.slice(notesToSave.length));
    } catch (error) {
      setStatus('Error saving notes: ' + error.message);
    } finally {
      setSavingNotes(false);
    }
  };

  const appendRowToSheet = async () => {
    if (!currentFileId) { setStatus('Error: no file ID — re-open the file'); return; }
    if (!accessToken) { setStatus('Error: not signed in'); return; }

    let rowValues;
    let colRange;

    if (addRowMode === 'time') {
      if (!newTime) { setStatus('Enter a time'); return; }
      if (!newActivity) { setStatus('Select an activity'); return; }
      rowValues = [newDate, newTime, newActivity];
      colRange = 'A:C';
    } else {
      if (!newChinese && !newPinyin && !newEnglish) { setStatus('Enter at least one field'); return; }
      rowValues = [newChinese, newPinyin, newEnglish];
      colRange = 'A:C';
    }

    setAddingRow(true);
    try {
      const sheetName = currentSheetName || 'Sheet1';
      const encodedSheet = encodeURIComponent(sheetName);
      const appendUrl = `https://sheets.googleapis.com/v4/spreadsheets/${currentFileId}/values/${encodedSheet}!${colRange}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

      const resp = await fetch(appendUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: [rowValues] }),
      });

      if (!resp.ok) {
        const errorText = await resp.text();
        let errorMsg;
        try { errorMsg = JSON.parse(errorText).error?.message; } catch(e) {}
        throw new Error(errorMsg || `Append failed: HTTP ${resp.status}`);
      }

      // Update local fileContent by appending the new row as CSV
      const escapeCsvField = (f) => {
        if (f.includes(',') || f.includes('"') || f.includes('\n')) {
          return '"' + f.replace(/"/g, '""') + '"';
        }
        return f;
      };
      const newLine = rowValues.map(escapeCsvField).join(',');
      setFileContent(prev => prev.trimEnd() + '\n' + newLine);

      if (addRowMode === 'time') {
        setNewTime('');
        setNewActivity('break');
      } else {
        setNewChinese('');
        setNewPinyin('');
        setNewEnglish('');
      }
      setStatus('Row added successfully!');
    } catch (error) {
      setStatus('Error adding row: ' + error.message);
    } finally {
      setAddingRow(false);
    }
  };

  // Fetch Gmail labels when signed in
  const fetchGmailLabels = useCallback(async () => {
    if (!accessToken) return;

    try {
      const response = await fetch(
        'https://www.googleapis.com/gmail/v1/users/me/labels',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );

      if (!response.ok) throw new Error('Failed to fetch labels');

      const data = await response.json();
      // Filter to user-created labels and some useful system labels
      const userLabels = (data.labels || [])
        .filter(label => label.type === 'user' || ['INBOX', 'STARRED', 'IMPORTANT', 'TRASH'].includes(label.id))
        .sort((a, b) => a.name.localeCompare(b.name));
      setGmailLabels(userLabels);
    } catch (error) {
      console.error('Error fetching Gmail labels:', error);
    }
  }, [accessToken]);

  // Fetch labels when access token changes
  useEffect(() => {
    if (accessToken) {
      fetchGmailLabels();
    }
  }, [accessToken, fetchGmailLabels]);

  // Trash a single email via Gmail API
  const trashSingleEmail = useCallback(async (email) => {
    if (!accessToken || !email) return;
    try {
      const response = await fetch(
        'https://www.googleapis.com/gmail/v1/users/me/messages/batchModify',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ids: [email.id], addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] }),
        }
      );
      if (!response.ok) throw new Error('Trash failed');
      setEmails(prev => prev.filter(e => e.id !== email.id));
      setTrashEmails(prev => prev.filter(e => e.id !== email.id));
      setEmailModal(prev => ({ ...prev, open: false }));
      setStatus(`Trashed: ${email.subject}`);
    } catch (err) {
      setStatus(`Error trashing email: ${err.message}`);
    }
  }, [accessToken]);

  // Warn before leaving the page with unsaved queued notes
  useEffect(() => {
    if (pendingNotes.length === 0) return;
    const handler = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [pendingNotes.length]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (isEditMode) {
          // Esc belongs to the vim editor; leave with :q
        } else if (fileContent || currentFileId) {
          if (pendingNotes.length > 0 && !window.confirm(`Discard ${pendingNotes.length} unsaved note(s)?`)) return;
          setFileContent(''); setCurrentFileName(''); setCurrentFileId(''); setCurrentFileMimeType('');
          setIsEditMode(false); setEditContent(''); setAppendNote(''); setPendingNotes([]); setShowRowInput(false);
        } else if (emailModal.open) {
          setEmailModal(prev => ({ ...prev, open: false }));
        } else if (keepPillModal.open) {
          setKeepPillModal({ open: false, label: null });
        }
      }
      // # (Shift+3) trashes the currently open email
      if (e.key === '#' && emailModal.open && emailModal.email) {
        trashSingleEmail(emailModal.email);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [emailModal.open, emailModal.email, keepPillModal.open, trashSingleEmail, fileContent, currentFileId, isEditMode, pendingNotes.length]);

  // Open email modal and fetch body
  const openEmailModal = async (email, fromPillLabel = null) => {
    setEmailModal({ open: true, email, body: '', loading: true, fromPillLabel });
    setSelectedGmailLabel('');

    try {
      const response = await fetch(
        `https://www.googleapis.com/gmail/v1/users/me/messages/${email.id}?format=full`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );

      if (!response.ok) throw new Error('Failed to fetch email');

      const data = await response.json();

      // Extract email body
      let body = '';
      const payload = data.payload;

      const decodeBase64 = (str) => {
        try {
          return decodeURIComponent(escape(atob(str.replace(/-/g, '+').replace(/_/g, '/'))));
        } catch {
          return atob(str.replace(/-/g, '+').replace(/_/g, '/'));
        }
      };

      const extractBody = (part) => {
        if (part.body?.data) {
          return decodeBase64(part.body.data);
        }
        if (part.parts) {
          for (const subPart of part.parts) {
            // Prefer plain text
            if (subPart.mimeType === 'text/plain' && subPart.body?.data) {
              return decodeBase64(subPart.body.data);
            }
          }
          // Fallback to HTML
          for (const subPart of part.parts) {
            if (subPart.mimeType === 'text/html' && subPart.body?.data) {
              const html = decodeBase64(subPart.body.data);
              // Strip HTML tags for display
              return html.replace(/<[^>]*>/g, '');
            }
          }
          // Recursive search
          for (const subPart of part.parts) {
            const result = extractBody(subPart);
            if (result) return result;
          }
        }
        return '';
      };

      body = extractBody(payload) || '(No body content)';
      setEmailModal({ open: true, email, body, loading: false });
    } catch (error) {
      setEmailModal({ open: true, email, body: 'Error loading email: ' + error.message, loading: false });
    }
  };

  // Apply label to email
  const applyLabelToEmail = async () => {
    if (!selectedGmailLabel || !emailModal.email) return;

    setApplyingLabel(true);

    try {
      const response = await fetch(
        `https://www.googleapis.com/gmail/v1/users/me/messages/${emailModal.email.id}/modify`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            addLabelIds: [selectedGmailLabel],
          }),
        }
      );

      if (response.status >= 200 && response.status < 300) {
        const labelName = gmailLabels.find(l => l.id === selectedGmailLabel)?.name || selectedGmailLabel;
        setStatus(`Applied label "${labelName}" to email`);
        setEmailModal({ ...emailModal, open: false });
      } else {
        throw new Error('Failed to apply label');
      }
    } catch (error) {
      setStatus('Error applying label: ' + error.message);
    } finally {
      setApplyingLabel(false);
    }
  };

  const fetchEmails = useCallback(async () => {
    if (!accessToken) return;

    setEmailLoading(true);
    setStatus('Fetching emails...');

    try {
      // Calculate date range based on selection
      const today = new Date();
      let daysBack = 0;
      let rangeLabel = 'today';

      switch (emailDateRange) {
        case 'yesterday':
          daysBack = 1;
          rangeLabel = 'yesterday';
          break;
        case 'dayBefore':
          daysBack = 2;
          rangeLabel = '2 days ago';
          break;
        case 'threeDays':
          daysBack = 3;
          rangeLabel = '3 days ago';
          break;
        default:
          daysBack = 0;
          rangeLabel = 'today';
      }

      const startDate = new Date(today);
      startDate.setDate(today.getDate() - daysBack);

      const endDate = new Date(startDate);
      endDate.setDate(startDate.getDate() + 1);

      const formatDate = (d) => {
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}/${month}/${day}`;
      };

      const startStr = formatDate(startDate);
      const endStr = formatDate(endDate);
      const query = daysBack === 0
        ? `after:${startStr}`
        : `after:${startStr} before:${endStr}`;

      // Fetch message list
      const listResponse = await fetch(
        `https://www.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );

      if (!listResponse.ok) throw new Error('Failed to fetch emails');

      const listData = await listResponse.json();
      const messages = listData.messages || [];

      // Fetch details for each message
      const emailDetails = await Promise.all(
        messages.map(async (msg) => {
          const msgResponse = await fetch(
            `https://www.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
            {
              headers: { Authorization: `Bearer ${accessToken}` },
            }
          );
          if (!msgResponse.ok) return null;
          const msgData = await msgResponse.json();

          const headers = msgData.payload?.headers || [];
          const getHeader = (name) =>
            headers.find((h) => h.name === name)?.value || 'Unknown';

          const from = getHeader('From');
          const domainMatch = from.match(/@([^>]+)/);
          const domain = domainMatch ? domainMatch[1] : 'Unknown';
          const label = getLabelFromDomain(domain);

          return {
            id: msg.id,
            subject: getHeader('Subject') || 'No Subject',
            from,
            domain,
            label,
            date: getHeader('Date'),
          };
        })
      );

      const validEmails = emailDetails.filter((e) => e !== null);
      setEmails(validEmails);
      setStatus(`Found ${validEmails.length} emails from ${rangeLabel} (${startStr})`);
    } catch (error) {
      setStatus('Error: ' + error.message);
    } finally {
      setEmailLoading(false);
    }
  }, [accessToken, emailDateRange]);

  const fetchCalendarEvents = useCallback(async () => {
    if (!accessToken) return;

    setEventsLoading(true);
    setStatus('Fetching calendar events...');

    try {
      const now = new Date().toISOString();

      const response = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(now)}&maxResults=10&singleEvents=true&orderBy=startTime`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );

      if (!response.ok) throw new Error('Failed to fetch calendar events');

      const data = await response.json();
      const items = data.items || [];

      const formattedEvents = items.map((event) => {
        const start = event.start?.dateTime || event.start?.date;
        const end = event.end?.dateTime || event.end?.date;
        const isAllDay = !event.start?.dateTime;

        let timeDisplay;
        if (isAllDay) {
          const startDate = new Date(start + 'T00:00:00');
          timeDisplay = `All day ${startDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}`;
        } else {
          const startDate = new Date(start);
          const endDate = new Date(end);
          const startStr = startDate.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
          const endStr = endDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
          timeDisplay = `${startStr} - ${endStr}`;
        }

        return {
          id: event.id,
          summary: event.summary || 'No title',
          time: timeDisplay,
          location: event.location || null,
          description: event.description ? (event.description.length > 50 ? event.description.substring(0, 47) + '...' : event.description) : null,
        };
      });

      setEvents(formattedEvents);
      setStatus(`Found ${formattedEvents.length} upcoming events`);
    } catch (error) {
      setStatus('Error: ' + error.message);
    } finally {
      setEventsLoading(false);
    }
  }, [accessToken]);

  // Compute label counts from emails (grouped by label)
  const labelCounts = React.useMemo(() => {
    const counts = {};
    emails.forEach((email) => {
      const lbl = email.label || 'Unknown';
      counts[lbl] = (counts[lbl] || 0) + 1;
    });
    return counts;
  }, [emails]);

  // Get sorted labels for dropdown
  const sortedLabels = React.useMemo(() => {
    return Object.entries(labelCounts)
      .sort((a, b) => b[1] - a[1]) // Sort by count descending
      .map(([label]) => label);
  }, [labelCounts]);

  // Filter emails based on selected label
  const filteredEmails = React.useMemo(() => {
    if (selectedLabel === 'All') return emails;
    return emails.filter((email) => email.label === selectedLabel);
  }, [emails, selectedLabel]);

  // Cycle through labels (All -> first label -> second label -> ... -> All)
  const cycleLabel = useCallback(() => {
    if (sortedLabels.length === 0) return;

    const allOptions = ['All', ...sortedLabels];
    const currentIndex = allOptions.indexOf(selectedLabel);
    const nextIndex = (currentIndex + 1) % allOptions.length;
    setSelectedLabel(allOptions[nextIndex]);
  }, [sortedLabels, selectedLabel]);

  // Drag-and-drop email pill handlers
  const handleEmailDragStart = (emailId, e) => {
    setDraggedEmail(emailId);
    dragStartXRef.current = e ? e.clientX : null;
    dragStartTimeRef.current = Date.now();
    dragFlickedRef.current = false;
  };

  const handleEmailDragEnd = () => {
    setDraggedEmail(null);
    dragStartXRef.current = null;
    dragStartTimeRef.current = null;
    dragFlickedRef.current = false;
  };

  // Flick detection: quick rightward drag (>60px in <400ms) auto-moves the domain
  const handleKeepPillDrag = (e, label) => {
    if (dragFlickedRef.current || dragStartXRef.current === null) return;
    // onDrag fires with clientX=0 when drag image is being created or at end
    if (e.clientX === 0) return;
    const dx = e.clientX - dragStartXRef.current;
    const dt = Date.now() - dragStartTimeRef.current;
    if (dx > 60 && dt < 400) {
      dragFlickedRef.current = true;
      moveDomainToStaging(label);
      setDraggedEmail(null);
    }
  };

  const handleDropToTrash = (e) => {
    e.preventDefault();
    if (!draggedEmail) return;
    const email = emails.find(em => em.id === draggedEmail);
    if (email && !trashEmails.find(em => em.id === draggedEmail)) {
      setTrashEmails(prev => [...prev, email]);
      setEmails(prev => prev.filter(em => em.id !== draggedEmail));
      setSelectedTrashLabel(email.label); // auto-filter list to this domain
    }
    setDraggedEmail(null);
  };

  const handleDropToKeep = (e) => {
    e.preventDefault();
    if (!draggedEmail) return;
    const email = trashEmails.find(em => em.id === draggedEmail);
    if (email && !emails.find(em => em.id === draggedEmail)) {
      setEmails(prev => [...prev, email]);
      setTrashEmails(prev => prev.filter(em => em.id !== draggedEmail));
    }
    setDraggedEmail(null);
  };

  const handleBoardDragOver = (e) => {
    e.preventDefault();
  };

  const moveAllToTrash = () => {
    setTrashEmails(prev => [...prev, ...filteredEmails]);
    setEmails(prev => prev.filter(em => !filteredEmails.find(fe => fe.id === em.id)));
  };

  const moveFirstToTrash = () => {
    if (sortedLabels.length === 0) return;
    const firstLabel = sortedLabels[0];
    const domainEmails = filteredEmails.filter(e => e.label === firstLabel);
    if (domainEmails.length === 0) return;
    setTrashEmails(prev => [...prev, ...domainEmails]);
    setEmails(prev => prev.filter(em => em.label !== firstLabel));
  };

  const moveDomainToStaging = (label) => {
    const domainEmails = filteredEmails.filter(e => e.label === label);
    setTrashEmails(prev => [...prev, ...domainEmails]);
    setEmails(prev => prev.filter(e => e.label !== label));
    setSelectedTrashLabel(label);
  };

  const moveAllToKeep = () => {
    setEmails(prev => [...prev, ...trashEmails]);
    setTrashEmails([]);
  };

  // Confirm trash: actually trash emails in the trash board via Gmail API
  const confirmTrashEmails = async () => {
    if (!accessToken || trashEmails.length === 0) return;
    setDeletingEmails(true);
    setStatus(`Trashing ${trashEmails.length} emails...`);
    try {
      const ids = trashEmails.map(e => e.id);
      for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        await fetch('https://www.googleapis.com/gmail/v1/users/me/messages/batchModify', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ids: chunk, addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] }),
        });
      }
      setStatus(`Trashed ${trashEmails.length} emails`);
      setTrashEmails([]);
    } catch (error) {
      setStatus('Error trashing: ' + error.message);
    } finally {
      setDeletingEmails(false);
    }
  };

  // Export keep-board emails to clipboard (subject + snippet)
  const exportKeepEmails = () => {
    const text = filteredEmails.map((e, i) =>
      `--- Email ${i + 1} ---\nSubject: ${e.subject}\nFrom: ${e.from}\nDate: ${e.date}\nContent: ${e.snippet || '(no preview)'}`
    ).join('\n\n');
    navigator.clipboard.writeText(text).then(() => {
      setStatus(`Copied ${filteredEmails.length} emails to clipboard`);
    });
  };

  // Export trash-board emails to clipboard
  const exportTrashEmails = () => {
    const text = trashEmails.map((e, i) =>
      `--- Email ${i + 1} ---\nSubject: ${e.subject}\nFrom: ${e.from}\nDate: ${e.date}\nContent: ${e.snippet || '(no preview)'}`
    ).join('\n\n');
    navigator.clipboard.writeText(text).then(() => {
      setStatus(`Copied ${trashEmails.length} trash emails to clipboard`);
    });
  };

  // Export a specific domain from trash board to clipboard
  const exportTrashDomain = (label) => {
    const domainEmails = trashEmails.filter(e => e.label === label);
    const text = domainEmails.map((e, i) =>
      `--- Email ${i + 1} ---\nSubject: ${e.subject}\nFrom: ${e.from}\nDate: ${e.date}\nContent: ${e.snippet || '(no preview)'}`
    ).join('\n\n');
    navigator.clipboard.writeText(text).then(() => {
      setStatus(`Copied ${domainEmails.length} "${label}" emails to clipboard`);
    });
  };

  // Trash a specific domain from trash board via Gmail API
  const confirmTrashDomain = async (label) => {
    const domainEmails = trashEmails.filter(e => e.label === label);
    if (!accessToken || domainEmails.length === 0) return;
    setDeletingEmails(true);
    setStatus(`Trashing ${domainEmails.length} "${label}" emails...`);
    try {
      const ids = domainEmails.map(e => e.id);
      for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        await fetch('https://www.googleapis.com/gmail/v1/users/me/messages/batchModify', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ids: chunk, addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] }),
        });
      }
      setStatus(`Trashed ${domainEmails.length} "${label}" emails`);
      const trashedIds = new Set(ids);
      setTrashEmails(prev => prev.filter(e => !trashedIds.has(e.id)));
      if (selectedTrashLabel === label) setSelectedTrashLabel(null);
    } catch (error) {
      setStatus('Error trashing: ' + error.message);
    } finally {
      setDeletingEmails(false);
    }
  };

  // Move a specific domain from trash back to keep
  const moveDomainToKeep = (label) => {
    const domainEmails = trashEmails.filter(e => e.label === label);
    setEmails(prev => [...prev, ...domainEmails]);
    setTrashEmails(prev => prev.filter(e => e.label !== label));
    if (selectedTrashLabel === label) setSelectedTrashLabel(null);
  };

  // Trash emails marked d:y in the keep-pill modal
  const trashPillMarkedEmails = async () => {
    const toTrash = filteredEmails.filter(
      e => e.label === keepPillModal.label && pillDeleteMap[e.id] === 'y'
    );
    if (toTrash.length === 0) return;
    if (!accessToken) return;
    setStatus(`Trashing ${toTrash.length} emails...`);
    try {
      const ids = toTrash.map(e => e.id);
      for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        await fetch('https://www.googleapis.com/gmail/v1/users/me/messages/batchModify', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ids: chunk, addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] }),
        });
      }
      setEmails(prev => prev.filter(e => !ids.includes(e.id)));
      setStatus(`Trashed ${toTrash.length} emails`);
      setKeepPillModal({ open: false, label: null });
      setPillDeleteMap({});
    } catch (error) {
      setStatus('Error trashing: ' + error.message);
    }
  };

  // Unique domain labels in trash board with counts
  const trashLabelCounts = React.useMemo(() => {
    const counts = {};
    trashEmails.forEach(e => {
      counts[e.label] = (counts[e.label] || 0) + 1;
    });
    return counts;
  }, [trashEmails]);

  const trashLabels = React.useMemo(() => {
    return Object.entries(trashLabelCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([label]) => label);
  }, [trashLabelCounts]);

  // Emails shown in the list: if a trash pill is selected, show that domain from trash; otherwise show keep
  const listEmails = React.useMemo(() => {
    if (selectedTrashLabel) {
      return trashEmails.filter(e => e.label === selectedTrashLabel);
    }
    return filteredEmails;
  }, [selectedTrashLabel, trashEmails, filteredEmails]);

  // Format plain-text email body into readable HTML
  const formatEmailBody = (text) => {
    if (!text) return '';

    // Detect if body is already HTML (contains common HTML tags)
    const isHtml = /<(table|div|tr|td|th|p|br|img|a|span|html|body|head|style)\b/i.test(text);
    if (isHtml) return text;

    let s = text;

    // Strip zero-width/invisible chars
    s = s.replace(/[\u200C\u200B\u00AD\uFEFF]/g, '');

    // Escape HTML
    s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // Restore angle-bracket URLs to clickable links: &lt;https://...&gt;
    s = s.replace(/&lt;(https?:\/\/[^&\s]+)&gt;/g, (_, url) =>
      `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color:#60a5fa;word-break:break-all;">${url}</a>`
    );

    // mailto links
    s = s.replace(/&lt;(mailto:[^&\s]+)&gt;/g, (_, url) =>
      `<a href="${url}" style="color:#60a5fa;">${url.replace('mailto:', '')}</a>`
    );

    // Lines starting with * → bullet list items
    s = s.replace(/^\s*\*\s+(.+)$/gm, '<li>$1</li>');
    s = s.replace(/(<li>.*<\/li>\n?)+/gs, (match) => `<ul style="margin:8px 0 8px 20px;line-height:1.7;">${match}</ul>`);

    // Lines that look like section headers (ALL CAPS or end with colon alone on line)
    s = s.replace(/^([A-Z][A-Z\s\d,&'"-]{10,})$/gm,
      '<h4 style="color:#00d4ff;margin:16px 0 6px;font-size:1em;">$1</h4>');

    // Blank lines → paragraph breaks
    s = s.replace(/\n{2,}/g, '</p><p style="margin:10px 0;">');

    // Single newlines → <br>
    s = s.replace(/\n/g, '<br>');

    return `<p style="margin:10px 0;">${s}</p>`;
  };

  // Search all emails from a specific sender address
  const searchBySender = async () => {
    if (!accessToken || !senderSearch.trim()) return;

    setSenderSearchLoading(true);
    setSenderEmails([]);
    setStatus(`Searching emails from "${senderSearch}"...`);

    try {
      const query = `from:${senderSearch.trim()}`;
      let allMessages = [];
      let pageToken = '';

      // Paginate through all results
      do {
        const url = `https://www.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=500${pageToken ? `&pageToken=${pageToken}` : ''}`;
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!response.ok) throw new Error('Search failed');
        const data = await response.json();
        allMessages = allMessages.concat(data.messages || []);
        pageToken = data.nextPageToken || '';
      } while (pageToken);

      setSenderEmails(allMessages);
      setStatus(`Found ${allMessages.length} email(s) from "${senderSearch}"`);
    } catch (error) {
      setStatus('Error: ' + error.message);
    } finally {
      setSenderSearchLoading(false);
    }
  };

  // Delete all emails found by sender search (called after inline confirm)
  const deleteSenderEmails = async () => {
    if (!accessToken || senderEmails.length === 0) return;

    setConfirmingSenderDelete(false);
    setDeletingSenderEmails(true);
    setStatus(`Trashing ${senderEmails.length} emails...`);

    try {
      // Use batch delete in chunks of 1000 (Gmail API limit)
      const ids = senderEmails.map((m) => m.id);
      for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        const response = await fetch(
          'https://www.googleapis.com/gmail/v1/users/me/messages/batchModify',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              ids: chunk,
              addLabelIds: ['TRASH'],
              removeLabelIds: ['INBOX'],
            }),
          }
        );
        if (!response.ok) throw new Error(`Batch trash failed (chunk ${i})`);
      }

      // Also remove from date-filtered emails if any overlap
      const trashedIds = new Set(ids);
      setEmails((prev) => prev.filter((e) => !trashedIds.has(e.id)));

      setStatus(`Trashed ${senderEmails.length} email(s) from "${senderSearch}"`);
      setSenderEmails([]);
    } catch (error) {
      setStatus('Error trashing emails: ' + error.message);
    } finally {
      setDeletingSenderEmails(false);
    }
  };

  if (!CLIENT_ID) {
    return (
      <div className="drive-search">
        <h2>Setup Required</h2>
        <p>Create a <code>.env.local</code> file with:</p>
        <pre>REACT_APP_GOOGLE_CLIENT_ID=your-client-id</pre>
        <p>Get a Client ID from <a href="https://console.cloud.google.com" target="_blank" rel="noreferrer">Google Cloud Console</a></p>
      </div>
    );
  }

  return (
    <div className={`drive-search${terminalOpen && accessToken ? ' has-terminal' : ''}`} data-theme={uiTheme}>
      <h1>Drive Search</h1>

      {!accessToken ? (
        <button onClick={handleSignIn} className="sign-in-btn">
          Sign in with Google
        </button>
      ) : (
        <>
          <div className="search-area">
            <div className="search-box">
              <button onClick={handleSignOut} className="sign-out-btn">
                Sign Out
              </button>
              <NoteReadingControls preferences={noteReadingPreferences} />
              <button
                type="button"
                className="csv-tool-toggle"
                aria-expanded={csvToolOpen}
                onClick={() => setCsvToolOpen((open) => !open)}
              >
                CSV &rarr; Sheets
              </button>
              <Tour terminalOpen={terminalOpen} setTerminalOpen={setTerminalOpen} />
            </div>
            {emails.length > 0 && (
              <div className="toggle-group">
                <button onClick={cycleLabel} className="cycle-label-btn">
                  {selectedLabel} ({selectedLabel === 'All' ? emails.length : labelCounts[selectedLabel] || 0})
                </button>
              </div>
            )}
          </div>

          {status && <div className="status">{status}</div>}

          {csvToolOpen && <CsvToSheets />}

          {(fileContent || currentFileId) && (
            <div className="file-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) closeFileModal(); }}>
            <div className="file-content-display">
              <div className="append-note-bar">
                <input
                  type="text"
                  ref={appendInputRef}
                  value={appendNote}
                  onChange={(e) => setAppendNote(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') queueNote(); }}
                  placeholder="Quick note — queues locally, Save to flush..."
                />
                <button onClick={queueNote} disabled={!appendNote.trim()}>
                  Add
                </button>
                <button
                  className="save-notes-btn"
                  onClick={() => savePendingNotes()}
                  disabled={pendingNotes.length === 0 || savingNotes}
                >
                  {savingNotes ? 'Saving...' : `Save${pendingNotes.length > 0 ? ` (${pendingNotes.length})` : ''}`}
                </button>
              </div>
              <div className="content-header">
                <span>{currentFileName}</span>
                <div className="copy-cell-toggle">
                  <label>
                    <input
                      type="radio"
                      name="copyCell"
                      value="1"
                      checked={copyCellIndex === 1}
                      onChange={() => setCopyCellIndex(1)}
                    />
                    Cell 2
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="copyCell"
                      value="2"
                      checked={copyCellIndex === 2}
                      onChange={() => setCopyCellIndex(2)}
                    />
                    Cell 3
                  </label>
                </div>
                <div className="content-actions">
                  <button
                    className="copy-btn"
                    onClick={() => {
                      window.open(driveFileUrl(currentFileId, currentFileMimeType), '_blank', 'noopener');
                    }}
                    title="Open this file in Google Drive/Docs in a new tab"
                  >
                    Goto
                  </button>
                  {currentFileMimeType !== 'application/vnd.google-apps.spreadsheet' && !isEditMode && (
                    <>
                      <button
                        className="font-size-btn"
                        onClick={() => setFileFontSize((s) => Math.max(10, s - 1))}
                        title="Decrease font size"
                      >
                        −
                      </button>
                      <span className="font-size-label">{fileFontSize}px</span>
                      <button
                        className="font-size-btn"
                        onClick={() => setFileFontSize((s) => Math.min(24, s + 1))}
                        title="Increase font size"
                      >
                        +
                      </button>
                      <button
                        className={`txt-md-toggle-btn${fileFormatted ? ' active' : ''}`}
                        onClick={() => setFileFormatted((f) => !f)}
                        title="Toggle formatted view (bullets * lines, auto-link, paragraphs)"
                      >
                        TXT&gt;MD
                      </button>
                      <button
                        className={`txt-md-toggle-btn${pickMode ? ' active' : ''}`}
                        onClick={() => setPickMode((v) => !v)}
                        title="Read this doc a paragraph at a time and click the ones you want. Picked paragraphs collect in the stash, to copy out and paste into Topic Teacher."
                      >
                        &para; Pick
                      </button>
                    </>
                  )}
                  {currentFileMimeType === 'application/vnd.google-apps.spreadsheet' ? (
                    <button
                      className="edit-btn"
                      onClick={async () => {
                        let clipText = '';
                        try { clipText = await navigator.clipboard.readText(); } catch(e) {}
                        setNewChinese(clipText);
                        setNewPinyin('');
                        setNewEnglish('');
                        // Pre-fill date from selected row for time tracking mode
                        if (selectedRow !== null) {
                          const rows = parseCsv(fileContent);
                          const dataRow = rows[selectedRow + 1]; // +1 to skip header
                          if (dataRow && dataRow[0]) {
                            setNewDate(dataRow[0]);
                          }
                        } else {
                          setNewDate(new Date().toISOString().split('T')[0]);
                        }
                        setNewTime('');
                        setNewActivity('break');
                        setShowRowInput(true);
                      }}
                    >
                      Add Row
                    </button>
                  ) : (
                    <button
                      className="edit-btn format-btn"
                      onClick={() => {
                        const source = isEditMode ? editContent : fileContent;
                        const formatted = formatNotesContent(source);
                        setEditContent(formatted);
                        setIsEditMode(true);
                        setStatus(formatted === source ? 'Nothing to clean up' : 'Formatted — review, then Save');
                      }}
                      title="Collapse blank lines and fold timestamp lines into the YouTube URL above them"
                    >
                      Format YT URL
                    </button>
                  )}
                  {isEditMode && (
                    <button
                      className="save-btn"
                      onClick={saveFileToGoogleDrive}
                      disabled={saving}
                    >
                      {saving ? 'Saving...' : 'Save'}
                    </button>
                  )}
                  <button
                    className="file-close-btn tree-dropbox-btn"
                    onClick={() => sendToDropbox(currentFileId, currentFileName, currentFileMimeType)}
                    title={dbxSignedIn ? 'Send to Dropbox clipboard' : 'Sign in to Dropbox and send'}
                  >
                    → DB
                  </button>
                  <button
                    className="file-close-btn"
                    onClick={closeFileModal}
                    title="Close"
                  >
                    &times;
                  </button>
                </div>
              </div>
              {/* The stash bar — the navbar the clipboard_*.sh scripts gave the shell:
                  a count to peek at, copy whole, and clear. Shown whenever picking is
                  on OR the stash has anything in it, so a stash collected in one doc
                  stays reachable while you read the next. */}
              {(pickMode || stash.length > 0) && (
                <div className="stash-bar">
                  <button
                    className={`stash-count${stashOpen ? ' active' : ''}`}
                    onClick={() => setStashOpen((v) => !v)}
                    disabled={stash.length === 0}
                    title="Show what is in the stash"
                  >
                    &para; Stash ({stash.length})
                  </button>
                  <span className="stash-chars">
                    {stash.length > 0 ? `${stashToText(stash).length.toLocaleString()} chars` : 'nothing picked yet'}
                  </span>
                  <div className="stash-actions">
                    <button onClick={copyStash} disabled={stash.length === 0} title="Copy every stashed paragraph, in document order, ready to paste into Topic Teacher's Material box">
                      Copy All
                    </button>
                    <button className="stash-clear" onClick={clearStash} disabled={stash.length === 0} title="Empty the stash">
                      Clear
                    </button>
                  </div>
                </div>
              )}

              {stashOpen && stash.length > 0 && (
                <div className="stash-panel">
                  {stash.map((item) => (
                    <div className="stash-item" key={`${item.fileId}-${item.idx}`}>
                      <div className="stash-item-head">
                        <span className="stash-item-src" title={item.fileName}>
                          {item.fileName} &middot; &para;{item.idx + 1}
                        </span>
                        <button
                          className="stash-item-del"
                          onClick={() => setStash(prev => prev.filter(i => !(i.fileId === item.fileId && i.idx === item.idx)))}
                          title="Take this paragraph out of the stash"
                        >
                          &times;
                        </button>
                      </div>
                      <div className="stash-item-text">{item.text}</div>
                    </div>
                  ))}
                </div>
              )}

              {isEditMode ? (
                <VimEditor
                  value={editContent}
                  onChange={setEditContent}
                  fontSize={fileFontSize}
                  onSave={saveFileToGoogleDrive}
                  onQuit={() => setIsEditMode(false)}
                  isDirty={() => editContent !== fileContent}
                  onError={setStatus}
                />
              ) : currentFileMimeType === 'application/vnd.google-apps.spreadsheet' ? (
                <div className="csv-table-wrapper">
                  <table className="csv-table">
                    <thead>
                      <tr>
                        {parseCsv(fileContent)[0]?.map((header, i) => (
                          <th key={i}>{header}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parseCsv(fileContent).slice(1).map((row, ri) => (
                        <tr key={ri} className={selectedRow === ri ? 'selected-row' : ''} onClick={async () => {
                          setSelectedRow(ri);
                          const cellText = row[copyCellIndex] || '';
                          await navigator.clipboard.writeText(cellText);
                          setStatus(`Copied "${cellText.length > 40 ? cellText.substring(0, 40) + '...' : cellText}" to clipboard`);
                        }}>
                          {row.map((cell, ci) => (
                            <td key={ci}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : pickMode ? (
                <div ref={contentScrollRef} className="para-pick" style={{ fontSize: `${fileFontSize}px` }}>
                  {paragraphs.length === 0 ? (
                    <div className="para-empty">Nothing to pick — this file has no text.</div>
                  ) : paragraphs.map((text, idx) => (
                    <div
                      key={idx}
                      className={`para${isPicked(idx) ? ' picked' : ''}`}
                      onClick={() => togglePick(idx, text)}
                      title={isPicked(idx) ? 'Click to take it back out' : 'Click to add it to the stash'}
                    >
                      <span className="para-num">{idx + 1}</span>
                      <span className="para-text">{text}</span>
                    </div>
                  ))}
                </div>
              ) : fileFormatted ? (
                <div
                  ref={contentScrollRef}
                  className="email-formatted"
                  style={{ fontSize: `${fileFontSize}px` }}
                  dangerouslySetInnerHTML={{ __html: formatEmailBody(fileContent) }}
                />
              ) : (
                <pre ref={contentScrollRef} style={{ fontSize: `${fileFontSize}px` }}>{fileContent}</pre>
              )}
              {currentFileMimeType !== 'application/vnd.google-apps.spreadsheet' && (
                <button
                  className="page-down-btn"
                  onClick={() => {
                    const pane = contentScrollRef.current;
                    if (pane) {
                      const maxScroll = pane.scrollHeight - pane.clientHeight;
                      pane.scrollTop = Math.min(maxScroll, pane.scrollTop + pane.clientHeight * 0.9);
                    }
                  }}
                  title="Page down"
                >
                  <svg width="28" height="28" viewBox="0 0 64 64"><path d="M8 20 L32 44 L56 20" stroke="rgba(255,255,255,0.85)" strokeWidth="8" fill="none" strokeLinecap="round" strokeLinejoin="round"/></svg>
                </button>
              )}
            </div>
            </div>
          )}

          {/* ── Folder Tree ── */}
          {accessToken && (
            <div className="tree-container">
              <div className="tree-controls">
                <button
                  className="tree-load-btn"
                  onClick={() => loadTree('root', 'My Drive', [], treeDepth)}
                  disabled={treeLoading}
                >
                  {treeLoading ? 'Loading...' : 'My Drive'}
                </button>
                <div className="tree-recent-wrapper" ref={recentWrapperRef}>
                  <button
                    className="tree-load-btn tree-recent-btn"
                    onClick={() => recentOpen ? setRecentOpen(false) : fetchRecentFiles(recentType, recentCount, recentSort)}
                    disabled={recentLoading && !recentOpen}
                  >
                    {recentLoading ? 'Loading...' : 'Recent ▾'}
                  </button>
                  <button
                    className={`tree-load-btn tree-tag-btn${taggedFile ? ' active' : ''}`}
                    onClick={() => {
                      // Read now: browsers only allow this straight after the click.
                      const text = navigator.clipboard.readText();
                      text.catch(() => {}); // the shell reports it
                      setPasteRequest({ text });
                      setTerminalOpen(true);
                    }}
                    disabled={!taggedFile}
                    title={taggedFile ? `Append the clipboard to "${taggedFile.name}"` : 'Pick a file in Recent first'}
                  >
                    🏷{taggedFile ? ` ${taggedFile.name}` : ''}
                  </button>
                  {recentOpen && (
                    <div className="tree-recent-dropdown">
                      <div className="tree-recent-controls">
                        <div className="tree-recent-type-toggle" role="group" aria-label="Filter recent by type">
                          {[
                            { id: 'all', label: 'All' },
                            { id: 'docs', label: 'GDocs' },
                            { id: 'sheets', label: 'GSheets' },
                          ].map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              className={`tree-recent-pill${recentType === opt.id ? ' active' : ''}`}
                              onClick={() => {
                                setRecentType(opt.id);
                                fetchRecentFiles(opt.id, recentCount, recentSort);
                              }}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                        <div className="tree-recent-selects">
                          <select
                            className="tree-recent-select"
                            aria-label="Recent sort order"
                            value={recentSort}
                            onChange={(e) => {
                              const nextSort = e.target.value;
                              setRecentSort(nextSort);
                              fetchRecentFiles(recentType, recentCount, nextSort);
                            }}
                          >
                            <option value="viewedByMeTime">Viewed</option>
                            <option value="modifiedTime">Edited</option>
                          </select>
                          <select
                            className="tree-recent-select"
                            aria-label="Number of recent files"
                            value={recentCount}
                            onChange={(e) => {
                              const nextCount = Number(e.target.value);
                              setRecentCount(nextCount);
                              fetchRecentFiles(recentType, nextCount, recentSort);
                            }}
                          >
                            <option value={10}>10</option>
                            <option value={20}>20</option>
                            <option value={50}>50</option>
                          </select>
                        </div>
                      </div>
                      <div className="tree-recent-list">
                        {recentLoading ? (
                          <div className="tree-recent-empty">Loading...</div>
                        ) : recentFiles.length === 0 ? (
                          <div className="tree-recent-empty">No matching recent files.</div>
                        ) : (
                          recentFiles.map((f) => (
                            <div key={f.id} className="tree-recent-row">
                              <button
                                type="button"
                                className="tree-recent-item"
                                title={f.name}
                                onClick={() => {
                                  setTaggedFile({ id: f.id, name: f.name, mimeType: f.mimeType });
                                  setGoToFile({ id: f.id, name: f.name });
                                  setTerminalOpen(true);
                                  setRecentOpen(false);
                                }}
                              >
                                <span className="tree-recent-icon">
                                  {f.mimeType === 'application/vnd.google-apps.spreadsheet' ? '📊' : '📄'}
                                </span>
                                <span className="tree-recent-name">{f.name}</span>
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <button
                  className={`tree-load-btn tree-terminal-btn${terminalOpen ? ' active' : ''}`}
                  onClick={() => setTerminalOpen((o) => !o)}
                  title="Bash-style shell for Drive (cd, ls, mv, rm, open...)"
                >
                  &gt;_ Terminal
                </button>
                <button
                  className="tree-load-btn tree-theme-btn"
                  onClick={() => setUiTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                  title="Toggle light/dark mode (file viewer + terminal)"
                >
                  {uiTheme === 'dark' ? '☀️ Light' : '🌙 Dark'}
                </button>
                <span className="tree-controls-hint">
                  use <code>gdopen</code> if <code>open</code> doesn&apos;t work
                </span>
              </div>

              {/* Hidden rather than unmounted so scrollback and state survive closing */}
              <div style={{ display: terminalOpen ? 'block' : 'none' }}>
                <DriveTerminal
                  ensureFreshToken={ensureFreshToken}
                  openFile={handleFileClick}
                  readingPreferences={noteReadingPreferences}
                  onClose={() => setTerminalOpen(false)}
                  visible={terminalOpen}
                  modalOpen={!!(fileContent || currentFileId)}
                  taggedFile={taggedFile}
                  goToFile={goToFile}
                  pasteRequest={pasteRequest}
                />
              </div>

              {treeBreadcrumb.length > 0 && (
                <div className="tree-breadcrumb">
                  <button
                    className="tree-action-btn tree-browse-btn"
                    onClick={() => loadTree('root', 'My Drive', [], treeDepth)}
                  >
                    My Drive
                  </button>
                  {treeBreadcrumb.map((crumb, i) => (
                    <span key={crumb.id}>
                      {' / '}
                      <button
                        className="tree-action-btn tree-browse-btn"
                        onClick={() => loadTree(crumb.id, crumb.name, treeBreadcrumb.slice(0, i), treeDepth)}
                      >
                        {crumb.name}
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {treeLines.length > 0 && (
                <div className="tree-download-row">
                  <button
                    className="tree-action-btn tree-download-btn"
                    onClick={() => {
                      const root = treeFolderName || 'My Drive';
                      const textLines = [root];
                      const excludeLower = treeExclude.trim().toLowerCase();
                      treeLines.forEach((line) => {
                        if (treeFoldersOnly && !line.isFolder) return;
                        if (excludeLower && line.name.toLowerCase() === excludeLower) return;
                        textLines.push(line.prefix + line.name);
                      });
                      const blob = new Blob([textLines.join('\n')], { type: 'text/plain' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = `tree_${(treeFolderName || 'root').replace(/\s+/g, '_')}.txt`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }}
                  >
                    Download .txt
                  </button>
                  <input
                    type="text"
                    className="tree-folder-search-input"
                    value={treeFolderSearch}
                    onChange={(e) => setTreeFolderSearch(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Escape') setTreeFolderSearch(''); }}
                    placeholder="Filter tree..."
                  />
                  <select
                    className="tree-depth-select"
                    value={treeDepth}
                    onChange={(e) => setTreeDepth(Number(e.target.value))}
                  >
                    <option value={1}>Depth 1</option>
                    <option value={2}>Depth 2</option>
                    <option value={3}>Depth 3</option>
                  </select>
                  <input
                    type="text"
                    className="tree-exclude-input"
                    value={treeExclude}
                    onChange={(e) => setTreeExclude(e.target.value)}
                    placeholder="Exclude folder..."
                  />
                  <label className="tree-folders-only">
                    <input
                      type="checkbox"
                      checked={treeFoldersOnly}
                      onChange={(e) => setTreeFoldersOnly(e.target.checked)}
                    />
                    Folders only
                  </label>
                </div>
              )}

              <div className="tree-output">
                {treeFolderName && treeLines.length > 0 && (
                  <div className="tree-root-line">
                    {treeBreadcrumb.length > 0 && (
                      <button
                        className="tree-up-btn"
                        onClick={() => {
                          const parent = treeBreadcrumb[treeBreadcrumb.length - 1];
                          loadTree(parent.id, parent.name, treeBreadcrumb.slice(0, -1), treeDepth);
                        }}
                        title="Go up one directory"
                      >
                        &uarr; Up
                      </button>
                    )}
                    {treeFolderName}
                  </div>
                )}
                {(() => {
                  const excludeLower = treeExclude.trim().toLowerCase();
                  const filterLower = treeFolderSearch.trim().toLowerCase();
                  const displayLines = treeLines.filter((line) => {
                    if (treeFoldersOnly && !line.isFolder) return false;
                    if (excludeLower && line.name.toLowerCase().includes(excludeLower)) return false;
                    if (filterLower && !(line.fullPath || line.name).toLowerCase().includes(filterLower)) return false;
                    return true;
                  });
                  const filteredDirCount = displayLines.filter((l) => l.isFolder).length;
                  const filteredFileCount = displayLines.filter((l) => !l.isFolder).length;
                  const isFiltered = excludeLower || treeFoldersOnly || filterLower;
                  const displaySummary = isFiltered
                    ? (treeFoldersOnly ? `${filteredDirCount} directories` : `${filteredDirCount} directories, ${filteredFileCount} files`)
                    : treeSummary;
                  return (
                    <>
                      {displayLines.map((line, idx) => (
                        <div key={idx} className="tree-line">
                          {!filterLower && <span className="tree-connector">{line.prefix}</span>}
                          <span className="tree-icon">{line.icon}</span>
                          <span className="tree-name-text" title={line.fullPath}>
                            {filterLower ? line.fullPath : line.name}
                          </span>
                          {line.isFolder && (
                            <button
                              className="tree-action-btn tree-browse-btn"
                              onClick={() => {
                                const newCrumb = [...treeBreadcrumb, { id: treeFolderId, name: treeFolderName }];
                                loadTree(line.id, line.name, newCrumb, treeDepth);
                              }}
                              title={`Browse ${line.name}`}
                            >
                              Browse
                            </button>
                          )}
                          <a
                            href={line.isFolder ? line.url : driveFileUrl(line.id, line.mimeType)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="tree-action-btn tree-open-btn"
                            title="Open in Google Drive"
                          >
                            Open
                          </a>
                          {!line.isFolder && (
                            <button
                              className="tree-action-btn tree-dropbox-btn"
                              onClick={() => sendToDropbox(line.id, line.name, line.mimeType)}
                              title={dbxSignedIn ? `Send to Dropbox clipboard` : `Sign in to Dropbox and send`}
                            >
                              → DB
                            </button>
                          )}
                          <button
                            className="tree-action-btn tree-rename-btn"
                            onClick={async () => {
                              const newName = window.prompt('Rename to:', line.name);
                              if (!newName || newName === line.name) return;
                              try {
                                const token = await ensureFreshToken();
                                const res = await fetch(`https://www.googleapis.com/drive/v3/files/${line.id}`, {
                                  method: 'PATCH',
                                  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                                  body: JSON.stringify({ name: newName }),
                                });
                                if (!res.ok) {
                                  const err = await res.json().catch(() => ({}));
                                  setStatus('Rename failed: ' + (err.error?.message || `HTTP ${res.status}`));
                                } else {
                                  setStatus(`Renamed to: ${newName}`);
                                  loadTree(treeFolderId, treeFolderName, treeBreadcrumb, treeDepth);
                                }
                              } catch (err) {
                                setStatus('Rename error: ' + err.message);
                              }
                            }}
                            title="Rename"
                          >
                            Rename
                          </button>
                          <button
                            className="tree-action-btn tree-move-btn"
                            onClick={async (e) => {
                              e.stopPropagation();
                              const destName = window.prompt('Move to folder name (or type "delete" to trash):', lastMoveFolderName || '');
                              if (!destName) return;

                              if (destName.trim().toLowerCase() === 'delete') {
                                if (!window.confirm(`Move "${line.name}" to trash?`)) return;
                                try {
                                  const token = await ensureFreshToken();
                                  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${line.id}`, {
                                    method: 'PATCH',
                                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ trashed: true }),
                                  });
                                  if (!res.ok) {
                                    const err = await res.json().catch(() => ({}));
                                    setStatus('Trash failed: ' + (err.error?.message || `HTTP ${res.status}`));
                                  } else {
                                    setStatus(`Trashed: ${line.name}`);
                                    loadTree(treeFolderId, treeFolderName, treeBreadcrumb, treeDepth);
                                  }
                                } catch (err) {
                                  setStatus('Trash error: ' + err.message);
                                }
                                return;
                              }

                              try {
                                const token = await ensureFreshToken();
                                const q = encodeURIComponent(`name='${destName.trim().replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
                                const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=5`, {
                                  headers: { Authorization: `Bearer ${token}` },
                                });
                                if (!searchRes.ok) {
                                  const err = await searchRes.json().catch(() => ({}));
                                  setStatus('Folder search failed: ' + (err.error?.message || `HTTP ${searchRes.status}`));
                                  return;
                                }
                                const searchData = await searchRes.json();
                                if (!searchData.files || searchData.files.length === 0) {
                                  setStatus(`No folder named "${destName.trim()}" found.`);
                                  return;
                                }
                                const destFolder = searchData.files[0];
                                const moveRes = await fetch(
                                  `https://www.googleapis.com/drive/v3/files/${line.id}?addParents=${destFolder.id}&removeParents=${line.parentId}&fields=id,name`,
                                  {
                                    method: 'PATCH',
                                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                                    body: JSON.stringify({}),
                                  }
                                );
                                if (!moveRes.ok) {
                                  const err = await moveRes.json().catch(() => ({}));
                                  setStatus('Move failed: ' + (err.error?.message || `HTTP ${moveRes.status}`));
                                } else {
                                  setLastMoveFolderName(destName.trim());
                                  setStatus(`Moved "${line.name}" to "${destFolder.name}"`);
                                  loadTree(treeFolderId, treeFolderName, treeBreadcrumb, treeDepth);
                                }
                              } catch (err) {
                                setStatus('Move error: ' + err.message);
                              }
                            }}
                            title='Move (or type "delete" to trash)'
                          >
                            Move
                          </button>
                        </div>
                      ))}
                      {displayLines.length > 0 && displaySummary && (
                        <div className="tree-summary">{displaySummary}</div>
                      )}
                      {!treeLoading && treeLines.length === 0 && (
                        <div className="tree-empty">Click "My Drive" to browse your folder tree.</div>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
          )}

          <div className="sender-search-section">
            <div className="sender-search-box">
              <input
                type="text"
                value={senderSearch}
                onChange={(e) => { setSenderSearch(e.target.value); setConfirmingSenderDelete(false); }}
                onKeyPress={(e) => e.key === 'Enter' && searchBySender()}
                placeholder="Sender address (e.g. reply@ss.email.nextdoor.com)"
              />
              <button onClick={searchBySender} disabled={senderSearchLoading || !senderSearch.trim()}>
                {senderSearchLoading ? 'Searching...' : 'Search Sender'}
              </button>
              {senderEmails.length > 0 && !confirmingSenderDelete && (
                <button
                  onClick={() => setConfirmingSenderDelete(true)}
                  disabled={deletingSenderEmails}
                  className="delete-emails-btn"
                >
                  {deletingSenderEmails ? 'Deleting...' : `Delete All (${senderEmails.length})`}
                </button>
              )}
              {senderEmails.length > 0 && (
                <button
                  className="clear-btn"
                  onClick={() => { setSenderEmails([]); setSenderSearch(''); setConfirmingSenderDelete(false); }}
                >
                  Clear
                </button>
              )}
            </div>
            {confirmingSenderDelete && (
              <div className="confirm-delete-prompt">
                <span>Trash {senderEmails.length} email(s) from "{senderSearch}"?</span>
                <button onClick={deleteSenderEmails} className="confirm-yes-btn">Yes, Delete</button>
                <button onClick={() => setConfirmingSenderDelete(false)} className="confirm-no-btn">Cancel</button>
              </div>
            )}
          </div>

          <div className="email-section">
            <div className="date-range-selector">
              <label>
                <input
                  type="radio"
                  name="emailDateRange"
                  value="today"
                  checked={emailDateRange === 'today'}
                  onChange={(e) => setEmailDateRange(e.target.value)}
                />
                Today
              </label>
              <label>
                <input
                  type="radio"
                  name="emailDateRange"
                  value="yesterday"
                  checked={emailDateRange === 'yesterday'}
                  onChange={(e) => setEmailDateRange(e.target.value)}
                />
                Yesterday
              </label>
              <label>
                <input
                  type="radio"
                  name="emailDateRange"
                  value="dayBefore"
                  checked={emailDateRange === 'dayBefore'}
                  onChange={(e) => setEmailDateRange(e.target.value)}
                />
                2 Days Ago
              </label>
              <label>
                <input
                  type="radio"
                  name="emailDateRange"
                  value="threeDays"
                  checked={emailDateRange === 'threeDays'}
                  onChange={(e) => setEmailDateRange(e.target.value)}
                />
                3 Days Ago
              </label>
            </div>
            <button onClick={fetchEmails} disabled={emailLoading}>
              {emailLoading ? 'Loading...' : 'Fetch Emails'}
            </button>
            <button onClick={() => { setEmails([]); setSelectedLabel('All'); }} className="clear-btn">
              Clear
            </button>

            {(emails.length > 0 || trashEmails.length > 0) && (
              <>
                <div className="email-pill-controls">
                  <button onClick={moveFirstToTrash} className="move-all-btn to-trash" disabled={filteredEmails.length === 0}>
                    1st → Trash
                  </button>
                  <button onClick={moveAllToTrash} className="move-all-btn to-trash" disabled={filteredEmails.length === 0}>
                    All → Trash ({filteredEmails.length})
                  </button>
                  <button onClick={moveAllToKeep} className="move-all-btn to-keep" disabled={trashEmails.length === 0}>
                    All → Keep ({trashEmails.length})
                  </button>
                  <button onClick={exportKeepEmails} className="export-btn" disabled={filteredEmails.length === 0}>
                    Export Keep ({filteredEmails.length})
                  </button>
                  <button onClick={exportTrashEmails} className="export-btn" disabled={trashEmails.length === 0}>
                    Export Trash ({trashEmails.length})
                  </button>
                </div>

                <div className="email-boards">
                  <div
                    className={`email-board keep-board${draggedEmail && trashEmails.find(e => e.id === draggedEmail) ? ' drag-over-target' : ''}`}
                    onDragOver={handleBoardDragOver}
                    onDrop={handleDropToKeep}
                  >
                    <div className="board-header">
                      <span className="board-dot keep-dot"></span>
                      <span>Keep ({filteredEmails.length})</span>
                    </div>
                    <div className="pill-zone">
                      {sortedLabels.map((label) => (
                        <div
                          key={label}
                          className="email-pill keep-domain-pill"
                          draggable
                          onDragStart={(e) => {
                            // drag the first email of this domain
                            const first = filteredEmails.find(e => e.label === label);
                            if (first) handleEmailDragStart(first.id, e);
                          }}
                          onDrag={(e) => handleKeepPillDrag(e, label)}
                          onDragEnd={handleEmailDragEnd}
                          onClick={(e) => {
                            if (e.shiftKey) {
                              moveDomainToStaging(label);
                              return;
                            }
                            const domainEmails = filteredEmails.filter(e => e.label === label);
                            const initMap = {};
                            domainEmails.forEach(e => { initMap[e.id] = 'n'; });
                            setPillDeleteMap(initMap);
                            setKeepPillModal({ open: true, label });
                          }}
                          title={`Click to view • Shift+Click to move all to staging`}
                        >
                          <span className="pill-label-tag">{label} ({labelCounts[label]})</span>
                        </div>
                      ))}
                      {filteredEmails.length === 0 && <span className="empty-hint">Drop emails here to keep</span>}
                    </div>
                  </div>

                  <div
                    className={`email-board trash-board${draggedEmail && emails.find(e => e.id === draggedEmail) ? ' drag-over-target' : ''}`}
                    onDragOver={handleBoardDragOver}
                    onDrop={handleDropToTrash}
                  >
                    <div className="board-header">
                      <span className="board-dot trash-dot"></span>
                      <span>Staging ({trashEmails.length})</span>
                    </div>
                    <div className="pill-zone">
                      {trashLabels.map((label) => (
                        <div
                          key={label}
                          className={`trash-domain-pill${selectedTrashLabel === label ? ' selected' : ''}`}
                          onClick={() => setSelectedTrashLabel(selectedTrashLabel === label ? null : label)}
                        >
                          <span className="pill-label-tag">{label} ({trashLabelCounts[label]})</span>
                          <button
                            className="pill-action-btn export-action"
                            title={`Export ${label} to clipboard`}
                            onClick={(e) => { e.stopPropagation(); exportTrashDomain(label); }}
                          >
                            Export
                          </button>
                          <button
                            className="pill-action-btn trash-action"
                            title={`Trash ${label}`}
                            onClick={(e) => { e.stopPropagation(); confirmTrashDomain(label); }}
                            disabled={deletingEmails}
                          >
                            Trash
                          </button>
                          <button
                            className="pill-action-btn undo-action"
                            title={`Move ${label} back to Keep`}
                            onClick={(e) => { e.stopPropagation(); moveDomainToKeep(label); }}
                          >
                            ↩
                          </button>
                        </div>
                      ))}
                      {trashEmails.length === 0 && <span className="empty-hint">Drag emails here to stage for trash/export</span>}
                    </div>
                    {trashEmails.length > 0 && (
                      <button
                        onClick={confirmTrashEmails}
                        disabled={deletingEmails}
                        className="confirm-trash-btn"
                      >
                        {deletingEmails ? 'Trashing...' : `Trash All (${trashEmails.length})`}
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}

            {selectedTrashLabel && (
              <div className="list-filter-header">
                Viewing staged: <strong>{selectedTrashLabel}</strong> ({listEmails.length})
                <button className="clear-filter-btn" onClick={() => setSelectedTrashLabel(null)}>× Clear</button>
              </div>
            )}

            <div className="email-list">
              {listEmails.map((email, index) => (
                <div
                  key={email.id}
                  className={`email-item clickable${selectedTrashLabel ? ' staged-item' : ''}`}
                  onClick={() => openEmailModal(email)}
                >
                  <div className="email-index">{index + 1}.</div>
                  <div className="email-content">
                    <div className="email-subject">{email.subject}</div>
                    <div className="email-from">From: {email.from}</div>
                    <div className="email-label">Label: {email.label}</div>
                    <div className="email-date">Date: {email.date}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="calendar-section">
            <button onClick={fetchCalendarEvents} disabled={eventsLoading}>
              {eventsLoading ? 'Loading...' : 'Fetch Calendar Events'}
            </button>
            <button onClick={() => setEvents([])} className="clear-btn">
              Clear
            </button>

            <div className="event-list">
              {events.map((event, index) => (
                <div key={event.id} className="event-item">
                  <div className="event-index">{index + 1}.</div>
                  <div className="event-content">
                    <div className="event-summary">{event.summary}</div>
                    <div className="event-time">{event.time}</div>
                    {event.location && <div className="event-location">{event.location}</div>}
                    {event.description && <div className="event-description">{event.description}</div>}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Add Row Modal */}
          {showRowInput && (
            <div className="sheet-picker-overlay" onClick={() => setShowRowInput(false)}>
              <div className="add-row-modal" onClick={(e) => e.stopPropagation()}>
                <div className="add-row-modal-header">
                  <h3>Add Row</h3>
                  <button className="modal-close-btn" onClick={() => setShowRowInput(false)}>&times;</button>
                </div>
                <div className="add-row-mode-toggle">
                  <label className={addRowMode === 'chinese' ? 'active' : ''}>
                    <input
                      type="radio"
                      name="addRowMode"
                      value="chinese"
                      checked={addRowMode === 'chinese'}
                      onChange={() => setAddRowMode('chinese')}
                    />
                    Chinese
                  </label>
                  <label className={addRowMode === 'time' ? 'active' : ''}>
                    <input
                      type="radio"
                      name="addRowMode"
                      value="time"
                      checked={addRowMode === 'time'}
                      onChange={() => setAddRowMode('time')}
                    />
                    Time Tracking
                  </label>
                </div>
                <div className="add-row-modal-body">
                  {addRowMode === 'chinese' ? (
                    <>
                      <label>Chinese</label>
                      <input
                        type="text"
                        placeholder="Chinese"
                        value={newChinese}
                        onChange={(e) => setNewChinese(e.target.value)}
                      />
                      <label>Pinyin</label>
                      <input
                        type="text"
                        placeholder="Pinyin"
                        value={newPinyin}
                        onChange={(e) => setNewPinyin(e.target.value)}
                      />
                      <label>English</label>
                      <input
                        type="text"
                        placeholder="English"
                        value={newEnglish}
                        onChange={(e) => setNewEnglish(e.target.value)}
                      />
                    </>
                  ) : (
                    <>
                      <label>Date</label>
                      <input
                        type="text"
                        value={newDate}
                        readOnly
                        style={{ opacity: 0.6, cursor: 'default' }}
                      />
                      <label>Time</label>
                      <input
                        type="text"
                        placeholder="e.g. 09:30:00"
                        value={newTime}
                        onChange={(e) => setNewTime(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') appendRowToSheet(); }}
                        autoFocus
                      />
                      <label>Activity</label>
                      <select
                        value={newActivity}
                        onChange={(e) => setNewActivity(e.target.value)}
                        className="activity-select"
                      >
                        <option value="break">break</option>
                        <option value="work">work</option>
                        <option value="lunch">lunch</option>
                        <option value="youtube">youtube</option>
                      </select>
                    </>
                  )}
                  <button
                    className="add-row-btn"
                    onClick={appendRowToSheet}
                    disabled={addingRow}
                  >
                    {addingRow ? 'Adding...' : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Sheet Picker Modal */}
          {sheetPickerOpen && (
            <div className="sheet-picker-overlay" onClick={() => setSheetPickerOpen(false)}>
              <div className="sheet-picker-modal" onClick={(e) => e.stopPropagation()}>
                <div className="sheet-picker-header">
                  <h3>Select a Sheet</h3>
                  <button
                    className="modal-close-btn"
                    onClick={() => setSheetPickerOpen(false)}
                  >
                    ×
                  </button>
                </div>
                <div className="sheet-picker-list">
                  {sheetNames.map((name) => (
                    <div
                      key={name}
                      className="sheet-picker-item"
                      onClick={() => pickSheet(name)}
                    >
                      {name}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Keep Domain Pill Modal */}
          {keepPillModal.open && (
            <div className="email-modal-overlay" onClick={() => setKeepPillModal({ open: false, label: null })}>
              <div className="email-modal keep-pill-modal" onClick={(e) => e.stopPropagation()}>
                <div className="email-modal-header">
                  <h3>{keepPillModal.label} ({filteredEmails.filter(e => e.label === keepPillModal.label).length})</h3>
                  <div className="modal-header-controls">
                    <label className="pill-select-all-label">
                      <input
                        type="checkbox"
                        checked={filteredEmails.filter(e => e.label === keepPillModal.label).every(e => pillDeleteMap[e.id] === 'y')}
                        onChange={(ev) => {
                          const domainEmails = filteredEmails.filter(e => e.label === keepPillModal.label);
                          const val = ev.target.checked ? 'y' : 'n';
                          const newMap = { ...pillDeleteMap };
                          domainEmails.forEach(e => { newMap[e.id] = val; });
                          setPillDeleteMap(newMap);
                        }}
                        title="Select all for trash"
                      />
                      d:y all
                    </label>
                    <button
                      className="pill-trash-btn"
                      onClick={trashPillMarkedEmails}
                      title={`Trash all d:y emails`}
                    >🗑</button>
                    <button
                      className="email-modal-close"
                      onClick={() => setKeepPillModal({ open: false, label: null })}
                    >✕</button>
                  </div>
                </div>
                <div className="email-modal-body keep-pill-modal-body">
                  {filteredEmails
                    .filter(e => e.label === keepPillModal.label)
                    .map((email, index) => (
                      <div
                        key={email.id}
                        className="email-item clickable"
                        onClick={() => {
                          const label = keepPillModal.label;
                          setKeepPillModal({ open: false, label: null });
                          openEmailModal(email, label);
                        }}
                      >
                        <div className="email-index">{index + 1}.</div>
                        <div className="email-content">
                          <div className="email-subject">{email.subject}</div>
                          <div className="email-from">From: {email.from}</div>
                          <div className="email-date">Date: {email.date}</div>
                        </div>
                        <div className="pill-delete-radio" onClick={(e) => e.stopPropagation()}>
                          <label className={`pill-radio-label${pillDeleteMap[email.id] === 'y' ? ' active-y' : ''}`}>
                            <input
                              type="radio"
                              name={`del-${email.id}`}
                              value="y"
                              checked={pillDeleteMap[email.id] === 'y'}
                              onChange={() => setPillDeleteMap(prev => ({ ...prev, [email.id]: 'y' }))}
                            /> d:y
                          </label>
                          <label className={`pill-radio-label${pillDeleteMap[email.id] === 'n' ? ' active-n' : ''}`}>
                            <input
                              type="radio"
                              name={`del-${email.id}`}
                              value="n"
                              checked={pillDeleteMap[email.id] === 'n'}
                              onChange={() => setPillDeleteMap(prev => ({ ...prev, [email.id]: 'n' }))}
                            /> d:n
                          </label>
                        </div>
                      </div>
                    ))
                  }
                </div>
              </div>
            </div>
          )}

          {/* Email Modal */}
          {emailModal.open && (
            <div className="email-modal-overlay" onClick={() => setEmailModal({ ...emailModal, open: false })}>
              <div className="email-modal" onClick={(e) => e.stopPropagation()}>
                <div className="email-modal-header">
                  <h3>{emailModal.email?.subject}</h3>
                  <div className="modal-header-controls">
                    <button
                      className="font-size-btn"
                      onClick={() => setEmailFontSize(s => Math.max(10, s - 1))}
                      title="Decrease font size"
                    >−</button>
                    <span className="font-size-label">{emailFontSize}px</span>
                    <button
                      className="font-size-btn"
                      onClick={() => setEmailFontSize(s => Math.min(24, s + 1))}
                      title="Increase font size"
                    >+</button>
                    <button
                      className={`txt-md-toggle-btn${emailFormatted ? ' active' : ''}`}
                      onClick={() => setEmailFormatted(f => !f)}
                      title="Toggle formatted view"
                    >TXT&gt;MD</button>
                    {emailModal.fromPillLabel && (
                      <button
                        className="email-modal-back"
                        onClick={() => {
                          setEmailModal({ ...emailModal, open: false, fromPillLabel: null });
                          setKeepPillModal({ open: true, label: emailModal.fromPillLabel });
                        }}
                        title="Back to email list"
                      >←</button>
                    )}
                    <button
                      className="modal-close-btn"
                      onClick={() => setEmailModal({ ...emailModal, open: false })}
                    >×</button>
                  </div>
                </div>
                <div className="email-modal-meta">
                  <div>From: {emailModal.email?.from}</div>
                  <div>Date: {emailModal.email?.date}</div>
                </div>
                <div className="email-modal-body" style={{ fontSize: `${emailFontSize}px` }}>
                  {emailModal.loading ? (
                    <div className="loading">Loading email...</div>
                  ) : emailFormatted ? (
                    <div
                      className="email-formatted"
                      dangerouslySetInnerHTML={{ __html: formatEmailBody(emailModal.body) }}
                    />
                  ) : (
                    <pre style={{ fontSize: `${emailFontSize}px` }}>{emailModal.body}</pre>
                  )}
                </div>
                <div className="email-modal-actions">
                  <select
                    value={selectedGmailLabel}
                    onChange={(e) => setSelectedGmailLabel(e.target.value)}
                    className="gmail-label-dropdown"
                  >
                    <option value="">-- Select Label --</option>
                    {gmailLabels.map((label) => (
                      <option key={label.id} value={label.id}>
                        {label.name}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={applyLabelToEmail}
                    disabled={!selectedGmailLabel || applyingLabel}
                    className="apply-label-btn"
                  >
                    {applyingLabel ? 'Applying...' : 'Apply Label'}
                  </button>
                  <button
                    onClick={async () => {
                      await navigator.clipboard.writeText(emailModal.body);
                      setStatus('Copied email body to clipboard');
                    }}
                    className="copy-body-btn"
                  >
                    Copy Body
                  </button>
                  <button
                    onClick={() => trashSingleEmail(emailModal.email)}
                    className="copy-body-btn"
                    style={{ background: '#dc3545' }}
                    title="Trash this email (#)"
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default DriveSearch;
