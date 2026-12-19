// WebTun frontend - git.js (mini-panel: status/diff/log/hunks/stash/tags).


// ═══════════════════════════════════════════════════════
// GIT MINI-PANEL
// ═══════════════════════════════════════════════════════
let gitRoot = null;
let gitRepo = false;
let gitUnsupported = false; // git binary missing on server — stop probing
let _gitReq = 0;
let _gitFetching = false;
let _gitPendingDir = null; // newest dir requested while a probe was in flight
let gitOpen = (() => { try { const v = safeStorage.getItem('wt-git-open'); return v !== null ? v === 'true' : true; } catch(e) { console.warn(e); return true; } })();
function toggleGitPanel() {
  gitOpen = !gitOpen;
  document.getElementById('git-panel').classList.toggle('open', gitOpen);
  try { const gh = document.getElementById('git-header-toggle'); if (gh) gh.setAttribute('aria-expanded', String(gitOpen)); } catch (e) {}
  try { safeStorage.setItem('wt-git-open', gitOpen); } catch(e) { console.warn(e); }
  if (gitOpen && gitRepo && gitRoot) refreshGitPanel(currentPath, true);
}
window.addEventListener('focus', () => {
  if (gitOpen && gitRepo && gitRoot && typeof currentPath !== 'undefined' && currentPath) {
    refreshGitPanel(currentPath, true);
  }
});
async function refreshGitPanel(dir, manual) {
  const section = document.getElementById('git-section');
  if (!section) return;
  if (typeof settings !== 'undefined' && settings.gitEnabled === false) { section.style.display = 'none'; return; }
  if (gitUnsupported || !dir) { if (gitUnsupported) section.style.display = 'none'; return; }
  // Skip redundant background probes when navigating subfolders inside the same repository.
  if (!manual && gitRepo && gitRoot && (dir === gitRoot || dir.startsWith(gitRoot + '/') || dir.startsWith(gitRoot + '\\'))) return;
  // Skip background probes when the explorer is hidden; collapse overlaps
  const _sb = document.getElementById('sidebar');
  if (!manual && _sb && _sb.classList.contains('hidden')) return;
  if (_gitFetching && !manual) { _gitPendingDir = dir; return; }
  _gitFetching = true;
  try {
    await _refreshGitPanelInner(section, dir, manual);
    // Catch up on the newest dir requested while we were busy
    if (_gitPendingDir && _gitPendingDir !== dir) {
      const next = _gitPendingDir; _gitPendingDir = null;
      await _refreshGitPanelInner(section, next, false);
    } else {
      _gitPendingDir = null;
    }
  } finally {
    _gitFetching = false;
  }
}
function applyGitStatusUI(section, st) {
  gitRepo = true; gitRoot = st.root;
  const operationRow = document.getElementById('git-operation-row');
  if (operationRow) operationRow.hidden = !st.operation;
  const operationStatus = document.getElementById('git-operation-status');
  if (operationStatus) operationStatus.textContent = st.operation ? st.operation + ' in progress — resolve and stage conflicts before Continue.' : '';
  section.style.display = '';
  document.getElementById('git-panel').style.display = '';
  document.getElementById('git-init-row').style.display = 'none';
  document.getElementById('git-panel').classList.toggle('open', gitOpen);
  try { const gh = document.getElementById('git-header-toggle'); if (gh) gh.setAttribute('aria-expanded', String(gitOpen)); } catch (e) {}
  const sync = [];
  if (st.ahead > 0) sync.push('↑' + st.ahead);
  if (st.behind > 0) sync.push('↓' + st.behind);
  if (st.stashCount > 0) sync.push('stash ' + st.stashCount);
  document.getElementById('git-sync').textContent = sync.join(' ');
  if (st.upstream) document.getElementById('git-sync').title = 'upstream ' + st.upstream;
  else document.getElementById('git-sync').removeAttribute('title');
  const total = st.staged.length + st.unstaged.length + st.untracked.length + st.unmerged.length;
  renderGitCount(total, st.totalAdded, st.totalDeleted);
  if (gitOpen) renderGitFiles(st);
}
async function refreshGitStatusOnly() {
  const section = document.getElementById('git-section');
  if (!section || !gitRoot) return refreshGitPanel(currentPath, true);
  const myReq = ++_gitReq;
  try {
    const st = await api(`/api/git/status?path=${encodeURIComponent(gitRoot)}`);
    if (myReq !== _gitReq) return;
    if (!st || st.error || !st.isRepo) return refreshGitPanel(currentPath, true);
    applyGitStatusUI(section, st);
  } catch {
    refreshGitPanel(currentPath, true);
  }
}
async function _refreshGitPanelInner(section, dir, manual) {
  const myReq = ++_gitReq;
  let sum;
  try {
    const n = gitLogFull ? 20 : 5;
    sum = await api(`/api/git/summary?path=${encodeURIComponent(dir)}&n=${n}`);
  } catch (e) {
    if (manual) toast('Git refresh failed — ' + ((e && e.message) || 'network error'), 'error');
    return;
  }
  if (myReq !== _gitReq) return;
  if (!sum || sum.git === false) {
    gitUnsupported = true; section.style.display = 'none';
    if (manual) toast('git is not installed on the server', 'warning');
    return;
  }
  // Transient failure (rate limit, timeout, 500) — keep previous state.
  // Only an explicit isRepo:false means "not a repository".
  if (sum.error) {
    if (manual) toast(sum.error, 'warning');
    return;
  }
  if (!sum.isRepo) {
    // Slim init affordance instead of hiding the section entirely
    gitRepo = false; gitRoot = null;
    section.style.display = '';
    document.getElementById('git-panel').style.display = 'none';
    document.getElementById('git-init-row').style.display = '';
    document.getElementById('git-count').textContent = '';
    document.getElementById('git-sync').textContent = '';
    const rBadge = document.getElementById('rail-git-badge');
    if (rBadge) { rBadge.textContent = ''; rBadge.classList.remove('show'); }
    return;
  }
  const st = sum.status || sum;
  if (!st || !Array.isArray(st.staged)) return;
  applyGitStatusUI(section, st);
  if (!gitOpen) return; // collapsed: header numbers set, skip detail renders
  if (Array.isArray(sum.branches)) renderGitBranches(sum.branches, st);
  if (Array.isArray(sum.stashes)) renderGitStashesList(sum.stashes);
  else refreshGitStash(myReq);
  if (sum.log && Array.isArray(sum.log.commits)) renderGitLogData(sum.log, 0);
  else refreshGitLog(myReq);
  if (sum.identity) renderGitIdentityData(sum.identity, false);
  else refreshGitIdentity(false, myReq);
  const panel = document.getElementById('git-panel');
  const wantTags = !(panel && panel.classList.contains('git-simple') && !panel.classList.contains('show-rare'));
  if (wantTags) {
    if (Array.isArray(sum.tags)) renderGitTagsList(sum.tags);
    else refreshGitTags(myReq);
  }
}
function renderGitBranches(branches, st) {
  const sel = document.getElementById('git-branch-sel');
  if (!sel) return;
  sel.innerHTML = '';
  const mk = (val, label, disabled) => {
    const o = document.createElement('option');
    o.value = val; o.textContent = label;
    if (disabled) o.disabled = true;
    sel.appendChild(o);
  };
  if (st.detached) mk(st.branch.split(' ')[0] || 'HEAD', '⚠ ' + st.branch, true);
  for (const b of (branches || [])) mk(b.name, b.name + (b.upstream ? '' : ' (local)'));
  const cur = (branches || []).find(b => b.current);
  const want = cur ? cur.name : (st.detached ? sel.options[0].value : st.branch);
  sel.value = want;
  if (sel.selectedIndex < 0 && sel.options.length) sel.selectedIndex = 0;
  sel.title = 'Switch branch' + (st.upstream ? ' · upstream ' + st.upstream : '');
}
async function gitSwitchBranch(name) {
  if (!gitRoot || !name) return;
  const sel = document.getElementById('git-branch-sel');
  if (sel) sel.disabled = true;
  let r = null;
  try {
    r = await api('/api/git/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, branch: name }) });
  } finally {
    if (sel) sel.disabled = false;
  }
  if (!r || r.error) { toast((r && r.error) || 'Switch failed', 'error'); refreshGitPanel(currentPath); return; }
  toast('On ' + r.branch, 'success');
  refreshGitPanel(currentPath);
}
function gitBranchNew() {
  document.getElementById('git-newbranch-row').style.display = 'flex';
  document.getElementById('git-branch-error').textContent = '';
  const inp = document.getElementById('git-newbranch-input');
  inp.value = '';
  setTimeout(() => inp.focus(), 50);
}
function gitBranchNewCancel() {
  document.getElementById('git-newbranch-row').style.display = 'none';
  document.getElementById('git-newbranch-input').value = '';
  document.getElementById('git-branch-error').textContent = '';
}
async function gitBranchCreate() {
  if (!gitRoot) return;
  const inp = document.getElementById('git-newbranch-input');
  const name = (inp.value || '').trim();
  if (!name) { showFieldError('git-branch-error', 'Enter a branch name'); inp.focus(); return; }
  clearFieldError('git-branch-error');
  const r = await api('/api/git/branch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, name }) });
  if (!r || r.error) { showFieldError('git-branch-error', (r && r.error) || 'Create failed'); return; }
  gitBranchNewCancel();
  toast('Created + switched to ' + r.branch, 'success');
  refreshGitPanel(currentPath);
}
async function gitInit() {
  const r = await api('/api/git/init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: currentPath }) });
  if (!r || r.error) { toast((r && r.error) || 'Init failed', 'error'); return; }
  toast(r.already ? 'Already a repository' : 'Repository created', 'success');
  gitUnsupported = false;
  refreshGitPanel(currentPath, true);
}
async function gitWorkflow(action, button) {
  if (!gitRoot) return;
  const root = gitRoot;
  const branch = document.getElementById('git-manage-branch').value.trim();
  const force = document.getElementById('git-delete-force').checked;
  clearFieldError('git-workflow-error');
  if ((action === 'merge' || action === 'branch/delete') && !branch) { showFieldError('git-workflow-error', 'Enter a branch name'); return; }
  if (action === 'branch/delete' || action === 'abort' || action === 'merge') {
    const ok = await confirmDialog({ title: action === 'abort' ? 'Abort Git operation?' : action === 'merge' ? 'Merge branch?' : 'Delete branch?', message: action === 'abort' ? 'Return to the state before the merge or rebase. Conflict-resolution edits will be discarded.' : action === 'merge' ? 'Merge "' + branch + '" into the current branch. Conflicts may need manual resolution.' : 'Delete "' + branch + '" locally?' + (force ? ' Unmerged commits may become unreachable.' : ' Git will refuse unmerged branches.'), okText: action === 'merge' ? 'Merge' : action === 'abort' ? 'Abort' : 'Delete', danger: action !== 'merge' });
    if (!ok || root !== gitRoot) return;
  }
  setBtnBusy(button, true);
  try {
    const r = await api('/api/git/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: root, branch, name: branch, force }) });
    if (r?.error) showFieldError('git-workflow-error', r.error);
    else toast('Git operation completed', 'success');
    await refreshGitPanel(currentPath, true);
  } finally { setBtnBusy(button, false); }
}
async function gitBlame(button) {
  if (!gitRoot) return;
  const file = document.getElementById('git-blame-file').value.trim();
  const start = Number(document.getElementById('git-blame-start').value);
  if (!file || !Number.isSafeInteger(start) || start < 1) { showFieldError('git-workflow-error', 'Enter a file path and a positive first line'); return; }
  clearFieldError('git-workflow-error'); setBtnBusy(button, true);
  try {
    const r = await api(`/api/git/blame?path=${encodeURIComponent(gitRoot)}&file=${encodeURIComponent(file)}&start=${start}&count=200`);
    if (r?.error) { showFieldError('git-workflow-error', r.error); return; }
    await openGitReadonly(file + ' (blame)', r.blame + (r.truncated ? '\n…output truncated' : ''), 'read-only • git blame • next line ' + r.next);
    document.getElementById('git-blame-start').value = r.next;
  } finally { setBtnBusy(button, false); }
}
async function gitStash() {
  if (!gitRoot) return;
  const btn = document.getElementById('git-stash-btn');
  setBtnBusy(btn, true);
  const msg = (document.getElementById('git-msg').value || '').trim();
  const r = await api('/api/git/stash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, message: msg }) });
  setBtnBusy(btn, false);
  if (!r || r.error) { toast((r && r.error) || 'Stash failed', 'error'); return; }
  toast('Stashed', 'success');
  refreshGitPanel(currentPath);
}
async function gitStashAction(action, ref) {
  if (!gitRoot) return;
  if (action === 'drop') {
    const ok = await confirmDialog({ title: 'Drop stash?', message: `Permanently delete ${ref || 'stash'}?`, okText: 'Drop', danger: true });
    if (!ok) return;
  }
  const r = await api('/api/git/stash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, action, ref }) });
  if (!r || r.error) { toast((r && r.error) || (action + ' failed'), 'error'); return; }
  toast(action === 'drop' ? 'Stash dropped' : action === 'apply' ? 'Stash applied' : 'Stash restored', 'success');
  refreshGitPanel(currentPath);
}
async function gitStashPop(ref) {
  return gitStashAction('pop', ref);
}
function renderGitStashesList(rawList) {
  const box = document.getElementById('git-stash-list');
  const cnt = document.getElementById('git-stash-count');
  if (!box) return;
  const list = (rawList || []).slice(0, 10);
  box.innerHTML = '';
  if (cnt) cnt.textContent = list.length ? list.length + (list.length === 1 ? ' stash' : ' stashes') : '';
  for (const s of list) {
    const d = document.createElement('div');
    d.className = 'git-stash-item';
    d.title = s.ref || '';
    const m = document.createElement('span');
    m.className = 'git-stash-msg';
    m.textContent = s.message || s.ref || 'stash';
    d.appendChild(m);
    const applyBtn = document.createElement('button');
    applyBtn.textContent = 'Apply';
    applyBtn.title = 'Apply ' + (s.ref || 'stash') + ' (keep stash)';
    applyBtn.addEventListener('click', () => gitStashAction('apply', s.ref));
    d.appendChild(applyBtn);
    const b = document.createElement('button');
    b.textContent = 'Pop';
    b.title = 'Restore ' + (s.ref || 'stash');
    b.addEventListener('click', () => gitStashPop(s.ref));
    d.appendChild(b);
    const dropBtn = document.createElement('button');
    dropBtn.textContent = 'Drop';
    dropBtn.className = 'danger';
    dropBtn.title = 'Delete ' + (s.ref || 'stash');
    dropBtn.addEventListener('click', () => gitStashAction('drop', s.ref));
    d.appendChild(dropBtn);
    box.appendChild(d);
  }
}
async function refreshGitStash(myReq) {
  if (!document.getElementById('git-stash-list') || !gitRoot) return;
  const r = await api(`/api/git/stash?path=${encodeURIComponent(gitRoot)}`);
  if (myReq !== undefined && myReq !== _gitReq) return;
  renderGitStashesList((r && r.stashes) || []);
}
const gitAbs = (rel) => {
  const sep = gitRoot.includes('\\') ? '\\' : '/';
  return gitRoot.replace(/[\\/]+$/, '') + sep + String(rel || '').replace(/^[/\\]+/, '');
};
async function gitDiscardFile(rel) {
  if (!gitRoot) return;
  const ok = await confirmDialog({ title: 'Discard changes?', message: 'Revert "' + rel + '" to HEAD? Staged changes are kept. This cannot be undone.', okText: 'Discard', danger: true });
  if (!ok) return;
  const r = await api('/api/git/discard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, files: [rel] }) });
  if (!r || r.error) { toast((r && r.error) || 'Discard failed', 'error'); return; }
  toast('Discarded ' + rel, 'success');
  refreshGitStatusOnly();
}
async function gitDeleteUntracked(rel) {
  if (!gitRoot) return;
  const ok = await confirmDialog({ title: 'Delete untracked?', message: '"' + rel + '" will be permanently deleted.', okText: 'Delete', danger: true });
  if (!ok) return;
  const r = await api(`/api/files?path=${encodeURIComponent(gitAbs(rel))}`, { method: 'DELETE' });
  if (!r || r.error) { toast((r && r.error) || 'Delete failed', 'error'); return; }
  toast('Deleted ' + rel, 'success');
  loadFiles(currentPath);
  refreshGitPanel(currentPath);
}
function gitViewUntracked(rel) {
  if (!gitRoot) return;
  const abs = gitAbs(rel);
  if (/[/\\]$/.test(rel)) loadFiles(abs);
  else openFileEditor(abs);
}
function gitStatsText(e) {
  if (e && e.binary) return null;
  if (e && typeof e.added === 'number' && typeof e.deleted === 'number') return { added: e.added, deleted: e.deleted };
  if (e && typeof e.added === 'number') return { added: e.added, deleted: 0 };
  return null;
}
function gitStatsEl(e, cls) {
  if (e && e.binary) {
    const b = document.createElement('span');
    b.className = 'git-stats-binary';
    b.textContent = 'binary';
    b.title = 'Binary file — line count unavailable';
    return b;
  }
  const s = gitStatsText(e);
  if (!s) {
    if (cls === 'untracked') {
      const n = document.createElement('span');
      n.className = 'git-stats-new';
      n.textContent = 'new';
      return n;
    }
    return null;
  }
  const w = document.createElement('span');
  w.className = 'git-stats';
  w.title = s.added + ' additions, ' + s.deleted + ' deletions';
  const a = document.createElement('span');
  a.className = 'git-add';
  a.textContent = '+' + s.added;
  w.appendChild(a);
  w.appendChild(document.createTextNode(' '));
  const d = document.createElement('span');
  d.className = 'git-del';
  d.textContent = '−' + s.deleted;
  w.appendChild(d);
  return w;
}
function gitGroupStats(list) {
  let a = 0, d = 0, known = false;
  for (const e of (list || [])) {
    if (e && e.binary) { known = true; continue; }
    if (e && typeof e.added === 'number') { a += e.added; known = true; }
    if (e && typeof e.deleted === 'number') { d += e.deleted; known = true; }
  }
  return known ? { added: a, deleted: d } : null;
}
function renderGitCount(total, added, deleted) {
  const el = document.getElementById('git-count');
  const rBadge = document.getElementById('rail-git-badge');
  if (rBadge) {
    rBadge.textContent = total > 0 ? (total > 99 ? '99+' : String(total)) : '';
    rBadge.classList.toggle('show', total > 0);
  }
  if (!el) return;
  el.innerHTML = '';
  if (!total) return;
  const n = document.createElement('span');
  n.textContent = total + (total === 1 ? ' file' : ' files');
  el.appendChild(n);
  if (typeof added === 'number' && typeof deleted === 'number' && (added > 0 || deleted > 0)) {
    const w = document.createElement('span');
    w.className = 'git-stats';
    w.title = added + ' additions, ' + deleted + ' deletions';
    const a = document.createElement('span');
    a.className = 'git-add';
    a.textContent = '+' + added;
    w.appendChild(a);
    w.appendChild(document.createTextNode(' '));
    const d = document.createElement('span');
    d.className = 'git-del';
    d.textContent = '−' + deleted;
    w.appendChild(d);
    el.appendChild(w);
    el.title = added + ' additions, ' + deleted + ' deletions';
  } else {
    el.removeAttribute('title');
  }
}
function gitFileRow(e, cls) {
  const row = document.createElement('div');
  row.className = 'git-file ' + cls;
  const xy = document.createElement('span');
  xy.className = 'git-xy';
  xy.textContent = cls === 'untracked' ? '?' : (((e.x || '') + (e.y || '')).trim() || '•');
  row.appendChild(xy);
  const nm = document.createElement('span');
  nm.className = 'git-name';
  nm.textContent = e.path;
  nm.title = e.path;
  row.appendChild(nm);
  const stats = gitStatsEl(e, cls);
  if (stats) row.appendChild(stats);
  const addBtn = (label, title, fn, danger) => {
    const b = document.createElement('button');
    b.textContent = label; b.title = title;
    if (danger) b.classList.add('danger');
    b.addEventListener('click', ev => { ev.stopPropagation(); fn(b); });
    row.appendChild(b);
  };
  if (cls === 'staged') {
    addBtn('Unstage', 'git restore --staged', () => gitStageOp('unstage', [e.path]));
    addBtn('Diff', 'staged diff', () => openGitDiff(e.path, true));
    addBtn('Hunks', 'per-hunk unstage', b => toggleHunks(b, e.path, true));
  } else if (cls === 'unstaged') {
    addBtn('Stage', 'git add', () => gitStageOp('stage', [e.path]));
    addBtn('Diff', 'unstaged diff', () => openGitDiff(e.path, false));
    addBtn('Hunks', 'per-hunk stage', b => toggleHunks(b, e.path, false));
    addBtn('Discard', 'revert worktree to HEAD', () => gitDiscardFile(e.path), true);
  } else if (cls === 'untracked') {
    addBtn('Stage', 'git add', () => gitStageOp('stage', [e.path]));
    addBtn('View', 'open file', () => gitViewUntracked(e.path));
    addBtn('Delete', 'permanently delete', () => gitDeleteUntracked(e.path), true);
  } else if (cls === 'unmerged') {
    // Plain `git diff` is empty for unmerged paths — diff against HEAD instead
    addBtn('Diff', 'conflict diff vs HEAD', () => openGitDiff(e.path, false, true));
    // After resolving markers in the editor there was no way to stage the
    // result (or work per-hunk) without dropping to a terminal.
    addBtn('Stage', 'git add resolved file', () => gitStageOp('stage', [e.path]));
    addBtn('Hunks', 'per-hunk stage', b => toggleHunks(b, e.path, false));
  }
  // The row itself is the diff affordance (buttons stopPropagation above), so
  // reviewing a change does not require aiming at the small Diff label.
  row.title = cls === 'untracked' ? 'Click to view file' : 'Click to view diff';
  row.addEventListener('click', () => {
    if (cls === 'untracked') gitViewUntracked(e.path);
    else if (cls === 'staged') openGitDiff(e.path, true);
    else if (cls === 'unmerged') openGitDiff(e.path, false, true);
    else openGitDiff(e.path, false);
  });
  return row;
}
function renderGitFiles(st) {
  const box = document.getElementById('git-files');
  box.innerHTML = '';
  const groups = [
    ['Unmerged', st.unmerged, 'unmerged'],
    ['Staged', st.staged, 'staged'],
    ['Unstaged', st.unstaged, 'unstaged'],
    ['Untracked', st.untracked, 'untracked'],
  ];
  let any = false;
  let firstRow = null;
  for (const [label, list, cls] of groups) {
    if (!list || !list.length) continue;
    any = true;
    const h = document.createElement('div');
    h.className = 'git-group-label';
    h.textContent = label + ' (' + list.length + ')';
    const gs = gitGroupStats(list);
    if (gs && (gs.added > 0 || gs.deleted > 0)) {
      const w = document.createElement('span');
      w.className = 'git-stats';
      w.style.marginLeft = '6px';
      w.title = gs.added + ' additions, ' + gs.deleted + ' deletions';
      const a = document.createElement('span');
      a.className = 'git-add';
      a.textContent = '+' + gs.added;
      w.appendChild(a);
      w.appendChild(document.createTextNode(' '));
      const d = document.createElement('span');
      d.className = 'git-del';
      d.textContent = '−' + gs.deleted;
      w.appendChild(d);
      h.appendChild(w);
    }
    box.appendChild(h);
    for (const e of list) { const r = gitFileRow(e, cls); if (!firstRow) firstRow = r; box.appendChild(r); }
  }
  // Pre-select the first change so the panel opens with an obvious current
  // file (its diff is one click on the row away) instead of an unranked list.
  if (firstRow) firstRow.classList.add('selected');
  if (!any) {
    const d = document.createElement('div');
    d.className = 'git-empty';
    d.textContent = 'Working tree clean';
    box.appendChild(d);
  }
  const commitBtn = document.getElementById('git-commit-btn');
  const blocked = st.unmerged.length > 0;
  commitBtn.disabled = blocked;
  commitBtn.title = blocked ? 'Resolve conflicts first' : 'Commit staged changes';
}
async function gitStageOp(op, files) {
  if (!gitRoot) return;
  const r = await api(`/api/git/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, files }) });
  if (r && r.error) toast(r.error, 'error');
  refreshGitStatusOnly();
}
async function gitCommit() {
  if (!gitRoot) return;
  clearFieldError('git-msg-error');
  const input = document.getElementById('git-msg');
  const msg = (input.value || '').trim();
  if (!msg) { showFieldError('git-msg-error', 'Message required'); input.focus(); return; }
  const btn = document.getElementById('git-commit-btn');
  setBtnBusy(btn, true);
  const r = await api('/api/git/commit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, message: msg, all: document.getElementById('git-all-cb').checked }) });
  setBtnBusy(btn, false);
  if (!r || r.error) {
    const msg_ = (r && r.error) || 'Commit failed';
    if (gitIdentityError(msg_)) { refreshGitIdentity(true); toast('Set your author identity first', 'warning'); }
    else showFieldError('git-msg-error', msg_);
    return;
  }
  input.value = '';
  document.getElementById('git-all-cb').checked = false;
  toast('Committed' + (r.hash ? ' ' + r.hash : ''), 'success');
  refreshGitPanel(currentPath);
}
async function gitPushPull(op, extraBody) {
  if (!gitRoot) return;
  // Raw fetch with 90s timeout — api() caps at 30s, too short for big push/pull/fetch
  const btnId = op === 'push' ? 'git-push-btn' : op === 'pull' ? 'git-pull-btn' : 'git-fetch-btn';
  const btn = document.getElementById(btnId);
  setBtnBusy(btn, true);
  try {
    const body = { path: gitRoot, ...(extraBody || {}) };
    if (op === 'pull' && !body.mode) {
      const sel = document.getElementById('git-pull-mode');
      if (sel && ['merge', 'rebase', 'ff-only'].includes(sel.value)) body.mode = sel.value;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 90000);
    const resp = await fetch(`/api/git/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-pin-token': authToken }, body: JSON.stringify(body), signal: ctrl.signal });
    clearTimeout(t);
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok || j.error) {
      const msg = (j && j.error) || (op + ' failed');
      // First push on a branch without upstream: offer to set it (explicit consent)
      if (op === 'push' && !(extraBody && extraBody.upstream) && /upstream|set-upstream|no upstream/i.test(msg)) {
        const ok = await confirmDialog({ title: 'No upstream branch', message: 'This branch has no upstream. Push and set upstream to origin?', okText: 'Push + set upstream' });
        if (ok) { setBtnBusy(btn, false); gitPushPull('push', { upstream: true }); return; }
      }
      toast(msg, 'error');
    } else {
      const tail = (j.output || '').trim().split('\n').pop() || '';
      const label = op === 'push' ? 'Pushed' : op === 'pull' ? 'Pulled' : 'Fetched';
      toast(label + (tail ? ': ' + tail : ''), 'success');
    }
  } catch (e) {
    toast(op + ' failed: ' + e.message, 'error');
  } finally {
    setBtnBusy(btn, false);
  }
  refreshGitPanel(currentPath);
}
function gitPush() { gitPushPull('push'); }
function gitPull() { gitPushPull('pull'); }
function gitFetch() { gitPushPull('fetch'); }
function gitIdentityError(msg) {
  return /identity|user\.name|user\.email|Author identity|empty ident/i.test(msg || '');
}
let _gitIdentCheckedRoot = null;
function renderGitIdentityData(r, force) {
  const row = document.getElementById('git-identity-row');
  if (!row) return;
  const missing = !r || r.error || !r.name || !r.email;
  if (missing || force) {
    row.style.display = 'flex';
    if (r && !r.error) {
      const n = document.getElementById('git-id-name');
      const e = document.getElementById('git-id-email');
      if (n && !n.value && r.name) n.value = r.name;
      if (e && !e.value && r.email) e.value = r.email;
    }
  } else {
    row.style.display = 'none';
    _gitIdentCheckedRoot = gitRoot;
  }
}
async function refreshGitIdentity(force, myReq) {
  const row = document.getElementById('git-identity-row');
  if (!row || !gitRoot) return;
  if (!force && _gitIdentCheckedRoot === gitRoot && row.style.display === 'none') return;
  const r = await api(`/api/git/identity?path=${encodeURIComponent(gitRoot)}`);
  if (myReq !== undefined && myReq !== _gitReq) return;
  renderGitIdentityData(r, force);
}
async function gitSaveIdentity() {
  if (!gitRoot) return;
  clearFieldError('git-identity-error');
  const name = (document.getElementById('git-id-name').value || '').trim();
  const email = (document.getElementById('git-id-email').value || '').trim();
  if (!name || !email) { showFieldError('git-identity-error', 'Name and email are required'); return; }
  const r = await api('/api/git/identity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, name, email }) });
  if (!r || r.error) { showFieldError('git-identity-error', (r && r.error) || 'Save failed'); return; }
  document.getElementById('git-identity-row').style.display = 'none';
  _gitIdentCheckedRoot = gitRoot;
  toast('Author identity saved', 'success');
}
async function gitAmend() {
  if (!gitRoot) return;
  clearFieldError('git-msg-error');
  const input = document.getElementById('git-msg');
  const msg = (input.value || '').trim();
  const ok = await confirmDialog({ title: 'Amend last commit?', message: msg ? 'Fold staged changes into HEAD with a new message?' : 'Fold staged changes into HEAD (keep the message)?', okText: 'Amend' });
  if (!ok) return;
  const btn = document.getElementById('git-amend-btn');
  setBtnBusy(btn, true);
  const r = await api('/api/git/amend', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, message: msg }) });
  setBtnBusy(btn, false);
  if (!r || r.error) {
    const msg_ = (r && r.error) || 'Amend failed';
    if (gitIdentityError(msg_)) { refreshGitIdentity(true); toast('Set your author identity first', 'warning'); }
    else showFieldError('git-msg-error', msg_);
    return;
  }
  input.value = '';
  toast('Amended' + (r.hash ? ' ' + r.hash : ''), 'success');
  refreshGitPanel(currentPath);
}
async function gitReset() {
  if (!gitRoot) return;
  clearFieldError('git-reset-error');
  const mode = document.getElementById('git-reset-mode').value || 'mixed';
  const ref = (document.getElementById('git-reset-ref').value || '').trim() || 'HEAD';
  if (mode === 'hard') {
    const ok = await confirmDialog({ title: 'Hard reset?', message: 'Reset to "' + ref + '" and DISCARD all worktree + staged changes. This cannot be undone.', okText: 'Reset (hard)', danger: true });
    if (!ok) return;
  }
  const r = await api('/api/git/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, mode, ref }) });
  if (!r || r.error) { showFieldError('git-reset-error', (r && r.error) || 'Reset failed'); return; }
  toast('Reset (' + r.mode + ') to ' + r.hash, 'success');
  refreshGitPanel(currentPath);
}
function renderGitTagsList(rawTags) {
  const box = document.getElementById('git-tags-list');
  if (!box) return;
  box.innerHTML = '';
  const tags = (rawTags || []).slice(0, 10);
  for (const name of tags) {
    const d = document.createElement('div');
    d.className = 'git-tag-item';
    d.title = name;
    const n = document.createElement('span');
    n.className = 'git-tag-name';
    n.textContent = name;
    d.appendChild(n);
    const b = document.createElement('button');
    b.textContent = 'Delete';
    b.className = 'danger';
    b.title = 'Delete tag ' + name;
    b.addEventListener('click', () => gitUntag(name));
    d.appendChild(b);
    box.appendChild(d);
  }
}
async function refreshGitTags(myReq) {
  const box = document.getElementById('git-tags-list');
  if (!box || !gitRoot) return;
  const panel = document.getElementById('git-panel');
  if (panel && panel.classList.contains('git-simple') && !panel.classList.contains('show-rare')) return;
  const r = await api(`/api/git/tags?path=${encodeURIComponent(gitRoot)}`);
  if (myReq !== undefined && myReq !== _gitReq) return;
  renderGitTagsList((r && r.tags) || []);
}
async function gitTagCreate() {
  if (!gitRoot) return;
  clearFieldError('git-tag-error');
  const name = (document.getElementById('git-tag-input').value || '').trim();
  const msg = (document.getElementById('git-tag-msg').value || '').trim();
  if (!name) { showFieldError('git-tag-error', 'Enter a tag name'); return; }
  const r = await api('/api/git/tag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, name, message: msg }) });
  if (!r || r.error) { showFieldError('git-tag-error', (r && r.error) || 'Tag failed'); return; }
  document.getElementById('git-tag-input').value = '';
  document.getElementById('git-tag-msg').value = '';
  toast('Tagged ' + r.name, 'success');
  refreshGitPanel(currentPath);
}
async function gitUntag(name) {
  if (!gitRoot || !name) return;
  const ok = await confirmDialog({ title: 'Delete tag?', message: 'Delete tag "' + name + '"? (The commits stay.)', okText: 'Delete', danger: true });
  if (!ok) return;
  const r = await api('/api/git/untag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, name }) });
  if (!r || r.error) { toast((r && r.error) || 'Delete tag failed', 'error'); return; }
  toast('Deleted tag ' + name, 'success');
  refreshGitPanel(currentPath);
}
async function toggleHunks(btn, file, cached) {
  const row = btn.closest('.git-file');
  if (!row) return;
  const old = row.querySelector('.git-hunks');
  if (old) { old.remove(); btn.textContent = 'Hunks'; return; }
  btn.textContent = '…';
  const r = await api(`/api/git/hunks?path=${encodeURIComponent(gitRoot)}&file=${encodeURIComponent(file)}${cached ? '&cached=1' : ''}`);
  btn.textContent = 'Hunks';
  if (!r || r.error) { toast((r && r.error) || 'Hunks failed', 'error'); return; }
  if (!r.hunks || !r.hunks.length) { toast('No hunks', 'info'); return; }
  const wrap = document.createElement('div');
  wrap.className = 'git-hunks';
  r.hunks.forEach((h, i) => {
    const hd = document.createElement('div');
    hd.className = 'git-hunk';
    const hh = document.createElement('div');
    hh.className = 'git-hunk-head';
    hh.textContent = 'hunk ' + (i + 1) + ' · +' + (h.added || 0) + ' −' + (h.deleted || 0) + (h.truncated ? ' · (preview truncated)' : '');
    hd.appendChild(hh);
    const pre = document.createElement('pre');
    pre.className = 'git-hunk-body';
    for (const line of (h.lines || [])) {
      const s = document.createElement('span');
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) s.className = 'hh';
      else if (line[0] === '+') s.className = 'ha';
      else if (line[0] === '-') s.className = 'hd';
      s.textContent = line + '\n';
      pre.appendChild(s);
    }
    hd.appendChild(pre);
    const b = document.createElement('button');
    b.className = 'sidebar-action-btn';
    b.style.marginTop = '2px';
    b.textContent = cached ? 'Unstage hunk' : 'Stage hunk';
    // Send the header we rendered: indices shift as the tree changes, and an
    // index alone could stage a different hunk than the one clicked.
    b.addEventListener('click', () => hunkOp(file, h.index, cached, h.header));
    hd.appendChild(b);
    wrap.appendChild(hd);
  });
  row.appendChild(wrap);
}
async function hunkOp(file, index, cached, expected) {
  if (!gitRoot) return;
  const r = await api(cached ? '/api/git/unstage-hunk' : '/api/git/stage-hunk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: gitRoot, file, index, expected }) });
  if (!r || r.error) {
    toast((r && r.error) || 'Hunk failed', 'error');
    // The hunk moved or vanished — re-render the list so the buttons match disk.
    if (/refresh and retry/i.test((r && r.error) || '')) refreshGitStatusOnly();
    return;
  }
  toast(cached ? 'Hunk unstaged' : 'Hunk staged', 'success');
  refreshGitStatusOnly();
}
let gitLogFull = false;
let gitLogOffset = 0;
let gitLogRequest = 0;
function renderGitLogData(r, offset = 0) {
  const box = document.getElementById('git-log');
  if (!box) return;
  gitLogOffset = offset;
  box.innerHTML = '';
  const foot = document.getElementById('git-foot-row');
  if (foot) foot.querySelectorAll('.git-log-page').forEach(b => b.remove());
  if (!r || !r.commits || !r.commits.length) { updateGitFootRow(); return; }
  for (const c of r.commits) {
    const d = document.createElement('div');
    d.className = 'git-log-item';
    d.title = (c.hash || '') + '\n' + (c.author || '') + ' • ' + (c.date || '') + '\nClick for details';
    d.setAttribute('role', 'button');
    d.setAttribute('tabindex', '0');
    const open = () => openGitShow(c.hash);
    d.addEventListener('click', open);
    d.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    const subj = document.createElement('span');
    subj.className = 'git-subject';
    const h = document.createElement('span');
    h.className = 'git-hash';
    h.textContent = c.short || '';
    subj.appendChild(h);
    subj.appendChild(document.createTextNode(c.subject || ''));
    d.appendChild(subj);
    const meta = document.createElement('span');
    meta.className = 'git-meta';
    meta.textContent = (c.author || '') + ' • ' + (c.date || '');
    d.appendChild(meta);
    box.appendChild(d);
  }
  const pageButton = (label, nextOffset) => {
    const more = document.createElement('button');
    more.className = 'sidebar-action-btn git-log-page';
    more.textContent = label;
    more.addEventListener('click', () => { gitLogFull = true; refreshGitLog(undefined, nextOffset); });
    (document.getElementById('git-foot-row') || box).appendChild(more);
  };
  if (gitLogOffset) pageButton('Newer commits', Math.max(0, gitLogOffset - 20));
  if (r.hasMore) pageButton('Older commits', r.next);
  updateGitFootRow();
}
async function refreshGitLog(myReq, offset = 0) {
  const box = document.getElementById('git-log');
  if (!box || !gitRoot) return;
  const n = gitLogFull ? 20 : 5;
  const request = ++gitLogRequest, root = gitRoot;
  const r = await api(`/api/git/log?path=${encodeURIComponent(root)}&n=${n}&skip=${offset}`);
  if (request !== gitLogRequest || root !== gitRoot) return;
  if (myReq !== undefined && myReq !== _gitReq) return;
  renderGitLogData(r, offset);
}
async function openGitShow(hash) {
  if (!gitRoot || !hash) return;
  const r = await api(`/api/git/show?path=${encodeURIComponent(gitRoot)}&ref=${encodeURIComponent(hash)}`);
  if (!r || r.error) { toast((r && r.error) || 'Show failed', 'error'); return; }
  const name = String(hash).slice(0, 7);
  const content = r.diff ? (r.truncated ? r.diff + '\n…(truncated at 200KB)' : r.diff) : '(empty commit)';
  await openGitReadonly(name + ' (commit)  /  ' + gitRoot, content, r.binary ? 'binary commit' : 'read-only • git show');
}
async function openGitDiff(file, cached, head) {
  if (!gitRoot) return;
  const r = await api(`/api/git/diff?path=${encodeURIComponent(gitRoot)}&file=${encodeURIComponent(file)}${cached ? '&cached=1' : ''}${head ? '&head=1' : ''}`);
  if (!r || r.error) { toast((r && r.error) || 'Diff failed', 'error'); return; }
  const name = (String(file).split(/[\\/]/).pop() || file);
  const content = r.diff ? (r.truncated ? r.diff + '\n…(truncated at 200KB)' : r.diff) : '(no changes)';
  // Read-only diff in the editor tab (panelState.path stays empty so Save is a no-op)
  await openGitReadonly(name + (cached ? ' (staged diff)' : head ? ' (conflict diff)' : ' (diff)') + '  /  ' + gitRoot, content, r.binary ? 'binary file' : 'read-only • git diff');
}
async function openGitReadonly(title, content, status) {
  if (panelState.buffer?.dirty && !await confirmDialog({ title: 'Open Git view?', message: 'Your unsaved file draft will be kept. Open this read-only view?', okText: 'Open view' })) return;
  if (_dockedFileTabId != null) undockEditor();
  cleanupDocViewers();
  panelState.path = '';
  panelState.original = content;
  document.getElementById('editor-save-btn').style.display = 'none';
  document.getElementById('md-preview-toggle').style.display = 'none';
  document.getElementById('preview-refresh-btn').style.display = 'none';
  const cm = await initCodeMirror();
  const textarea = document.getElementById('editor-textarea');
  if (cm) {
    cm.setValue(content);
    cm.setOption('mode', 'text/plain');
    cm.setOption('readOnly', true);
    cm.getWrapperElement().style.display = '';
    cm.refresh();
  } else {
    textarea.value = content;
    textarea.readOnly = true;
    textarea.style.display = '';
  }
  // Colorize diff lines in a single batched CodeMirror layout pass
  if (cm) {
    try {
      const n = Math.min(cm.lineCount(), 10000);
      cm.operation(() => {
        for (let i = 0; i < n; i++) {
          const t = cm.getLine(i) || '';
          if (t.startsWith('+++') || t.startsWith('---')) cm.addLineClass(i, 'background', 'diff-hunk');
          else if (t[0] === '+') cm.addLineClass(i, 'background', 'diff-add');
          else if (t[0] === '-') cm.addLineClass(i, 'background', 'diff-del');
          else if (t.startsWith('@@') || t.startsWith('diff --git')) cm.addLineClass(i, 'background', 'diff-hunk');
        }
      });
    } catch {}
  }
  updateEditorDirty();
  const preview = document.getElementById('editor-preview');
  preview.classList.remove('active');
  const previewIframe = document.getElementById('editor-preview-iframe');
  if (previewIframe) clearPreviewDoc(previewIframe);
  const mdContent = document.getElementById('md-preview-content');
  if (mdContent) { mdContent.style.display = 'none'; mdContent.innerHTML = ''; }
  mdPreviewActive = false;
  clearPreviewLiveReload();
  document.getElementById('editor-filename').textContent = title;
  document.getElementById('editor-status').textContent = status;
  if (window.innerWidth > 768) document.getElementById('content').classList.add('editor-open');
  document.getElementById('editor-view').classList.add('open');
  requestAnimationFrame(() => { tabs.forEach(tab => { try { fitTerm(tab); } catch (e) {} }); });
}
document.getElementById('git-msg').addEventListener('keydown', e => { if (e.key === 'Enter') gitCommit(); });
document.getElementById('git-newbranch-input').addEventListener('keydown', e => { if (e.key === 'Enter') gitBranchCreate(); });
document.getElementById('git-tag-input').addEventListener('keydown', e => { if (e.key === 'Enter') gitTagCreate(); });
document.getElementById('git-tag-msg').addEventListener('keydown', e => { if (e.key === 'Enter') gitTagCreate(); });
document.getElementById('git-id-email').addEventListener('keydown', e => { if (e.key === 'Enter') gitSaveIdentity(); });
document.getElementById('git-id-name').addEventListener('keydown', e => { if (e.key === 'Enter') gitSaveIdentity(); });
document.getElementById('git-reset-ref').addEventListener('keydown', e => { if (e.key === 'Enter') gitReset(); });

async function openFileGitHistory(filePath) {
  let targetPath = filePath;
  if (!targetPath) {
    try {
      if (typeof _dockedFileTabId !== 'undefined' && _dockedFileTabId != null) {
        const dt = tabs.find(t => t.id === _dockedFileTabId);
        if (dt && dt.path) targetPath = dt.path;
      }
      if (!targetPath) {
        const at = typeof getActiveTab === 'function' ? getActiveTab() : null;
        if (at && at.type === 'file' && at.path) targetPath = at.path;
      }
      if (!targetPath && typeof panelState !== 'undefined' && panelState.path) {
        targetPath = panelState.path;
      }
    } catch {}
  }
  if (!targetPath) { toast('Open a file first to inspect its Git history', 'info'); return; }
  const dir = targetPath.replace(/[\\/][^\\/]+$/, '') || currentPath;
  const fname = targetPath.split(/[\\/]/).pop() || targetPath;
  const nameEl = document.getElementById('file-history-title') || document.getElementById('file-history-name');
  const listEl = document.getElementById('file-history-list');
  const diffEl = document.getElementById('file-history-diff');
  if (nameEl) nameEl.textContent = fname;
  if (listEl) listEl.innerHTML = '<div style="padding:12px;color:var(--fg3);font-size:12px">Loading commits…</div>';
  if (diffEl) diffEl.textContent = 'Select a commit to view changes.';
  openOverlay('file-history-overlay');
  try {
    const r = await api(`/api/git/file-log?path=${encodeURIComponent(dir)}&file=${encodeURIComponent(targetPath)}&limit=40`);
    if (r.error) {
      if (listEl) listEl.innerHTML = `<div style="padding:12px;color:var(--red);font-size:12px">${escHtml(r.error)}</div>`;
      return;
    }
    const commits = Array.isArray(r.commits) ? r.commits : [];
    if (!commits.length) {
      if (listEl) listEl.innerHTML = '<div style="padding:12px;color:var(--fg3);font-size:12px">No Git commits found for this file.</div>';
      return;
    }
    if (listEl) {
      listEl.innerHTML = '';
      const loadCommitDiff = async (c, rowEl) => {
        listEl.querySelectorAll('.file-history-row').forEach(el => el.classList.remove('active'));
        rowEl.classList.add('active');
        if (diffEl) diffEl.textContent = 'Loading diff…';
        try {
          const sr = await api(`/api/git/show?path=${encodeURIComponent(r.root || dir)}&ref=${encodeURIComponent(c.hash)}&file=${encodeURIComponent(r.file || fname)}`);
          if (diffEl) diffEl.textContent = sr.error ? sr.error : (sr.diff || '(No diff output)');
        } catch (err) {
          if (diffEl) diffEl.textContent = err.message || 'Failed to load diff';
        }
      };
      commits.forEach((c, idx) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'file-history-row' + (idx === 0 ? ' active' : '');
        row.innerHTML = `<div class="fh-top"><span class="fh-short">${escHtml(c.short)}</span><span class="fh-date">${escHtml(c.date)}</span></div><div class="fh-subj">${escHtml(c.subject)}</div><div class="fh-author">${escHtml(c.author)}</div>`;
        row.addEventListener('click', () => loadCommitDiff(c, row));
        listEl.appendChild(row);
        if (idx === 0) loadCommitDiff(c, row);
      });
    }
  } catch (e) {
    if (listEl) listEl.innerHTML = `<div style="padding:12px;color:var(--red);font-size:12px">${escHtml(e.message || 'Failed to load history')}</div>`;
  }
}

// Declarative controls owned by this feature.
uiActions.register("click", {
  "toggle-git-panel": function (event) { return toggleGitPanel(); },
  "git-branch-new": function (event) { event.stopPropagation();gitBranchNew(); },
  "git-branch-create": function (event) { return gitBranchCreate(); },
  "git-branch-new-cancel": function (event) { return gitBranchNewCancel(); },
  "git-init": function (event) { return gitInit(); },
  "git-save-identity": function (event) { return gitSaveIdentity(); },
  "git-commit": function (event) { return gitCommit(); },
  "git-amend": function (event) { return gitAmend(); },
  "git-stash": function (event) { return gitStash(); },
  "git-pull": function (event) { return gitPull(); },
  "git-push": function (event) { return gitPush(); },
  "git-fetch": function (event) { return gitFetch(); },
  "refresh-git-panel": function (event) { return refreshGitPanel(currentPath, true); },
  "git-reset": function (event) { return gitReset(); },
  "git-tag-create": function (event) { return gitTagCreate(); },
  "git-merge": function () { return gitWorkflow('merge', this); },
  "git-delete-branch": function () { return gitWorkflow('branch/delete', this); },
  "git-continue": function () { return gitWorkflow('continue', this); },
  "git-abort": function () { return gitWorkflow('abort', this); },
  "git-blame": function () { return gitBlame(this); },
  "open-file-git-history": function () { return openFileGitHistory(); },
  "close-overlay-file-history-overlay": function () { return closeOverlay('file-history-overlay'); },
});
uiActions.register("keydown", {
  "toggle-git-panel": function (event) { if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleGitPanel();}; },
});
uiActions.register("change", {
  "git-switch-branch": function (event) { return gitSwitchBranch(this.value); },
});
