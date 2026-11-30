/**
 * Submittal Tracker page
 * Rows = `submittals` table. Every portal project with a PM gets a row
 * (DB trigger + backfill here). Kickoff / Need By are read live from `projects`.
 * Status and the day counts are calculated, as the old Google Sheet did.
 * @module pages/submittal-tracker/submittal-tracker-page
 */

import { initializeSupabase, registerRefreshHandler, isPortalChange, isOwnSignal, signalInfo } from '../../services/supabase-service.js';
import { loadAllProjects } from '../../services/projects-service.js';
import { loadAllSubmittals, saveSubmittal, deleteSubmittal, linkSubmittalToProject } from '../../services/submittals-service.js?v=20261130-1';
import { parseDate } from '../../utils/date-utils.js';
import { escapeHtml } from '../../utils/security-utils.js';
import { logger } from '../../utils/logger.js';

const STATUS = {
    NOT_STARTED: 'Not Started',
    IN_PROGRESS: 'In Progress',
    COMPLETE: 'Complete',
    REV_REQ: 'Revision Requested',
    RESUB: 'Revised – Resubmitted'
};

const S = {
    projects: [],                 // from portal
    projectByNumber: new Map(),
    rows: [],                     // submittals
    sortKey: 'need_by',
    sortDir: 1,
    saving: new Set()
};

const $ = id => document.getElementById(id);
const esc = v => escapeHtml(String(v ?? ''));

// ---------------------------------------------------------------- helpers

function today() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function dayDiff(a, b) { return Math.round((a - b) / 86400000); }   // a - b in days
function toDate(v) { const s = (v ?? '').toString().trim(); return s ? parseDate(s) : null; }

function fmtDate(v) {
    const s = (v ?? '').toString().trim();
    if (!s) return '';
    const d = parseDate(s);
    if (!d) return s;   // free text like "August 2025" — show as typed in the portal
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
}

/** Everything the table needs for one row, derived from the submittal + its project. */
function derive(row) {
    const p = row.project_number ? S.projectByNumber.get(row.project_number) : null;
    const linked = !!p;
    const kickoffRaw = linked ? (p.project_date || '') : '';
    const needByRaw = linked ? (p.need_by_date || '') : (row.need_by_manual || '');
    const kickoff = toDate(kickoffRaw);
    const needBy = toDate(needByRaw);
    const start = toDate(row.start_date);
    const done = toDate(row.completion_date);

    let status = STATUS.NOT_STARTED;
    if (row.revised_submittal_date) status = STATUS.RESUB;
    else if (row.revision_request_date) status = STATUS.REV_REQ;
    else if (row.completion_date) status = STATUS.COMPLETE;
    else if (row.start_date) status = STATUS.IN_PROGRESS;

    const isDone = status === STATUS.COMPLETE || status === STATUS.RESUB;
    const daysUntil = needBy ? dayDiff(needBy, today()) : null;

    return {
        linked,
        job_name: linked ? (p.project_name || row.job_name || '') : (row.job_name || ''),
        pm: linked ? (p.pm || '') : '',
        kickoffRaw, needByRaw,
        kickoffSort: kickoff ? kickoff.getTime() : Infinity,
        needBySort: needBy ? needBy.getTime() : Infinity,
        days_to_start: (kickoff && start) ? dayDiff(start, kickoff) : null,
        days_to_complete: (start && done) ? dayDiff(done, start) : null,
        days_until: daysUntil,
        status,
        isDone,
        overdue: daysUntil !== null && daysUntil < 0 && !isDone
    };
}

function statusSlug(s) { return s.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, ''); }

function toast(msg, isError = false) {
    const el = $('st-toast');
    el.textContent = msg;
    el.className = 'pp-toast' + (isError ? ' pp-toast-error' : '');
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, isError ? 5000 : 2200);
}

// ---------------------------------------------------------------- data

async function loadBase() {
    S.projects = await loadAllProjects();
    S.projectByNumber = new Map(S.projects.map(p => [String(p.project_number), p]));
    fillProjectsDatalist();
}

async function loadRows() {
    S.rows = await loadAllSubmittals();
    await backfillProjectRows();
    fillPeopleDatalist();
}

/** Belt-and-braces for the DB trigger: any project with a PM and no row gets one. */
async function backfillProjectRows() {
    const have = new Set(S.rows.map(r => r.project_number).filter(Boolean));
    const missing = S.projects.filter(p => p.pm && String(p.pm).trim() && !have.has(String(p.project_number)));
    if (!missing.length) return;
    for (const p of missing) {
        try {
            const saved = await saveSubmittal({ project_number: String(p.project_number), job_name: p.project_name || '', person: '', notes: '' });
            S.rows.push(saved);
        } catch (err) {
            // a concurrent trigger/page may have inserted it — reload once at the end
            logger.warn('[submittal-tracker] backfill insert failed', p.project_number, err);
        }
    }
    S.rows = await loadAllSubmittals();
}

function fillProjectsDatalist() {
    const dl = $('st-projects-list');
    dl.innerHTML = S.projects
        .slice()
        .sort((a, b) => String(a.project_number).localeCompare(String(b.project_number)))
        .map(p => `<option value="${esc(p.project_number)}">${esc(p.project_name || '')}${p.pm ? ' — ' + esc(p.pm) : ''}</option>`)
        .join('');
}

function fillPeopleDatalist() {
    const people = [...new Set(S.rows.map(r => (r.person || '').trim()).filter(Boolean))].sort();
    $('st-people-list').innerHTML = people.map(n => `<option value="${esc(n)}"></option>`).join('');
    const sel = $('st-f-person');
    const cur = sel.value;
    sel.innerHTML = '<option value="">All</option><option value="__none__">(unassigned)</option>' + people.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    sel.value = people.includes(cur) || cur === '__none__' ? cur : '';
}

// ---------------------------------------------------------------- render

function visibleRows() {
    const q = $('st-search').value.trim().toLowerCase();
    const person = $('st-f-person').value;
    const status = $('st-f-status').value;
    const hideDone = $('st-hide-done').checked;
    const unlinkedOnly = $('st-unlinked-only').checked;

    const items = S.rows.map(r => ({ r, d: derive(r) })).filter(({ r, d }) => {
        if (unlinkedOnly && d.linked) return false;
        if (hideDone && d.isDone) return false;
        if (status && d.status !== status) return false;
        if (person === '__none__' ? (r.person || '').trim() : (person && (r.person || '').trim() !== person)) return false;
        if (q) {
            const hay = [r.project_number, d.job_name, d.pm, r.person, r.notes].join(' ').toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    const key = S.sortKey, dir = S.sortDir;
    const val = ({ r, d }) => {
        switch (key) {
            case 'project_number': return r.project_number || '￿';
            case 'job_name': return d.job_name.toLowerCase();
            case 'pm': return d.pm.toLowerCase() || '￿';
            case 'person': return (r.person || '').toLowerCase() || '￿';
            case 'kickoff': return d.kickoffSort;
            case 'need_by': return d.needBySort;
            case 'start_date': case 'completion_date': case 'revision_request_date': case 'revised_submittal_date':
                return r[key] || '￿';
            case 'days_to_start': return d.days_to_start ?? Infinity;
            case 'days_to_complete': return d.days_to_complete ?? Infinity;
            case 'days_until': return d.days_until ?? Infinity;
            case 'status': return Object.values(STATUS).indexOf(d.status);
            default: return 0;
        }
    };
    items.sort((a, b) => {
        const x = val(a), y = val(b);
        if (x < y) return -dir;
        if (x > y) return dir;
        return String(a.d.job_name).localeCompare(String(b.d.job_name));
    });
    return items;
}

/** Editable control for the screen + a plain-text twin that only shows when printing. */
function editable(inputHtml, text) {
    return `${inputHtml}<span class="st-print-only">${esc(text)}</span>`;
}

function dateInput(r, col, extraCls = '', title = '') {
    return editable(
        `<input type="date" class="${extraCls}" data-id="${esc(r.id)}" data-col="${col}" value="${esc(r[col] || '')}"${title ? ` title="${esc(title)}"` : ''}>`,
        fmtDate(r[col])
    );
}

function numCell(n) {
    if (n === null || n === undefined) return '<span class="st-muted">—</span>';
    return `<span class="${n < 0 ? 'st-neg' : ''}">${n}</span>`;
}

function render() {
    const items = visibleRows();
    const tbody = $('st-tbody');
    $('st-count').textContent = `${items.length} of ${S.rows.length}`;

    document.querySelectorAll('#st-table th.st-sortable').forEach(th => {
        th.classList.toggle('st-sort-asc', th.dataset.key === S.sortKey && S.sortDir === 1);
        th.classList.toggle('st-sort-desc', th.dataset.key === S.sortKey && S.sortDir === -1);
    });

    if (!items.length) {
        tbody.innerHTML = '<tr><td colspan="16" class="st-empty">No submittals match.</td></tr>';
        return;
    }

    tbody.innerHTML = items.map(({ r, d }) => {
        const rowCls = d.overdue ? 'st-row-overdue'
            : d.status === STATUS.REV_REQ ? 'st-row-revreq'
            : d.status === STATUS.RESUB ? 'st-row-resub'
            : d.status === STATUS.COMPLETE ? 'st-row-complete' : '';

        const jobCell = d.linked
            ? `<span class="st-job" title="Linked to portal job">${esc(r.project_number)}</span>`
            : editable(`<input type="text" class="st-in-job" list="st-projects-list" data-id="${esc(r.id)}" data-col="project_number" value="${esc(r.project_number || '')}" placeholder="Job #" title="Type the portal Job # to link this row">`, r.project_number || '');

        const nameCell = d.linked
            ? `<span class="st-ro">${esc(d.job_name)}</span>`
            : editable(`<input type="text" class="st-in-name" data-id="${esc(r.id)}" data-col="job_name" value="${esc(r.job_name || '')}" placeholder="Job name">`, r.job_name || '') + ' <span class="st-unlinked-tag">needs Job #</span>';

        const needByCell = d.linked
            ? `<span class="st-ro" title="From the portal">${esc(fmtDate(d.needByRaw)) || '<span class="st-muted">—</span>'}</span>`
            : dateInput(r, 'need_by_manual', 'st-manual', "From the old sheet — replaced by the portal's date once linked");

        return `<tr class="${rowCls}" data-id="${esc(r.id)}">
            <td>${jobCell}</td>
            <td>${nameCell}</td>
            <td class="st-ro">${esc(d.pm) || '<span class="st-muted">—</span>'}</td>
            <td>${editable(`<input type="text" class="st-in-person" list="st-people-list" data-id="${esc(r.id)}" data-col="person" value="${esc(r.person || '')}" placeholder="Drafter">`, r.person || '')}</td>
            <td class="st-ro" title="From the portal">${d.linked ? (esc(fmtDate(d.kickoffRaw)) || '<span class="st-muted">—</span>') : '<span class="st-muted">—</span>'}</td>
            <td>${needByCell}</td>
            <td>${dateInput(r, 'start_date')}</td>
            <td class="st-num">${numCell(d.days_to_start)}</td>
            <td>${dateInput(r, 'completion_date')}</td>
            <td class="st-num">${numCell(d.days_to_complete)}</td>
            <td>${dateInput(r, 'revision_request_date')}</td>
            <td>${dateInput(r, 'revised_submittal_date')}</td>
            <td><span class="st-pill st-pill-${statusSlug(d.status)}">${esc(d.status)}</span></td>
            <td class="st-num">${numCell(d.days_until)}</td>
            <td class="st-notes-cell">${editable(`<textarea class="st-in-notes" data-id="${esc(r.id)}" data-col="notes" rows="1" placeholder="Notes">${esc(r.notes || '')}</textarea>`, r.notes || '')}</td>
            <td class="st-actions"><button type="button" class="st-del" data-del="${esc(r.id)}" title="Delete this row">&times;</button></td>
        </tr>`;
    }).join('');
}

// ---------------------------------------------------------------- edits

async function onFieldChange(input) {
    const id = input.dataset.id, col = input.dataset.col;
    const row = S.rows.find(r => r.id === id);
    if (!row) return;
    const value = input.value;

    try {
        if (col === 'project_number') {
            const pn = value.trim();
            if (pn && !S.projectByNumber.has(pn)) {
                input.classList.add('st-invalid');
                toast(`No portal job # "${pn}"`, true);
                return;
            }
            input.classList.remove('st-invalid');
            const saved = await linkSubmittalToProject(row, pn, S.rows);
            S.rows = await loadAllSubmittals();
            toast(pn ? `Linked to ${pn} — ${S.projectByNumber.get(pn).project_name || ''}` : 'Unlinked');
            void saved;
        } else {
            if (row[col] === value || ((row[col] ?? '') === '' && value === '')) return;
            const saved = await saveSubmittal({ ...row, [col]: value });
            Object.assign(row, saved);
            if (col === 'person') fillPeopleDatalist();
            toast('Saved');
        }
        render();
    } catch (err) {
        logger.error('[submittal-tracker] save failed', err);
        toast('Save failed: ' + (err.message || err), true);
    }
}

async function onDelete(id) {
    const row = S.rows.find(r => r.id === id);
    if (!row) return;
    const d = derive(row);
    const label = row.project_number ? `${row.project_number} ${d.job_name}` : d.job_name || 'this row';
    const msg = d.linked
        ? `Delete the submittal row for ${label}?\n\nThe portal job stays; this only clears the drafter's dates and notes. A new blank row will be created again if the job still has a PM.`
        : `Delete ${label}?`;
    if (!window.confirm(msg)) return;
    try {
        await deleteSubmittal(id);
        S.rows = S.rows.filter(r => r.id !== id);
        render();
        toast('Deleted');
    } catch (err) {
        toast('Delete failed: ' + (err.message || err), true);
    }
}

async function onAdd() {
    try {
        const saved = await saveSubmittal({ person: '', job_name: '', notes: '' });
        S.rows.push(saved);
        $('st-unlinked-only').checked = false;
        $('st-f-status').value = '';
        render();
        const el = document.querySelector(`tr[data-id="${saved.id}"] input[data-col="job_name"]`);
        if (el) { el.scrollIntoView({ block: 'center' }); el.focus(); }
    } catch (err) {
        toast('Could not add row: ' + (err.message || err), true);
    }
}

// ---------------------------------------------------------------- wiring

function wire() {
    ['st-search', 'st-f-person', 'st-f-status', 'st-hide-done', 'st-unlinked-only'].forEach(id => {
        $(id).addEventListener('input', render);
        $(id).addEventListener('change', render);
    });

    document.querySelectorAll('#st-table th.st-sortable').forEach(th => {
        th.addEventListener('click', () => {
            const key = th.dataset.key;
            if (S.sortKey === key) S.sortDir = -S.sortDir; else { S.sortKey = key; S.sortDir = 1; }
            render();
        });
    });

    const tbody = $('st-tbody');
    tbody.addEventListener('change', e => {
        const t = e.target;
        if (t.matches('input[data-col], textarea[data-col]')) onFieldChange(t);
    });
    tbody.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target.matches('input[data-col]')) { e.preventDefault(); e.target.blur(); }
    });
    tbody.addEventListener('click', e => {
        const btn = e.target.closest('button[data-del]');
        if (btn) onDelete(btn.dataset.del);
    });

    $('st-add').addEventListener('click', onAdd);
    $('st-refresh').addEventListener('click', async () => {
        try { await loadBase(); await loadRows(); render(); toast('Refreshed'); }
        catch (err) { toast('Refresh failed: ' + (err.message || err), true); }
    });
    $('st-print').addEventListener('click', () => {
        document.body.dataset.printed = new Date().toLocaleDateString();
        window.print();
    });

    // Other screens' saves (a PM set on the portal, a drafter's edit elsewhere) → reload.
    registerRefreshHandler(async (last, payloads) => {
        const batch = (Array.isArray(payloads) && payloads.length ? payloads : [last]).filter(p => isPortalChange(p) && !isOwnSignal(p));
        const tables = new Set(batch.map(p => signalInfo(p).table));
        if (!tables.has('projects') && !tables.has('submittals')) return;
        try { await loadBase(); await loadRows(); render(); }
        catch (err) { logger.warn('[submittal-tracker] live reload failed', err); }
    });
}

async function init() {
    wire();
    try {
        await initializeSupabase();
        await loadBase();
        await loadRows();
        render();
    } catch (err) {
        logger.error('[submittal-tracker] init failed', err);
        $('st-tbody').innerHTML = `<tr><td colspan="16" class="st-empty">Could not load: ${esc(err.message || err)}<br><small>If the table is missing, run migration/submittals-schema.sql in Supabase.</small></td></tr>`;
    }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
