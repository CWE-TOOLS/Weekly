/**
 * Submittals Service
 * CRUD wrapper around the Supabase `submittals` table (Submittal Tracker).
 * Kickoff / Need By are not stored here — they come from `projects` by project_number.
 * @module services/submittals-service
 */

import { initializeSupabase, getSupabaseClient } from './supabase-service.js';
import { logger } from '../utils/logger.js';

const TABLE = 'submittals';

export const SUBMITTAL_COLUMNS = [
    'id',
    'project_number',
    'person',
    'job_name',
    'need_by_manual',
    'start_date',
    'completion_date',
    'revision_request_date',
    'revised_submittal_date',
    'notes'
];

const DATE_COLUMNS = ['need_by_manual', 'start_date', 'completion_date', 'revision_request_date', 'revised_submittal_date'];

async function getClient() {
    let client = getSupabaseClient();
    if (!client) client = await initializeSupabase();
    return client;
}

function sanitize(record) {
    const out = {};
    for (const col of SUBMITTAL_COLUMNS) {
        if (record[col] === undefined) continue;
        let v = record[col];
        if (typeof v === 'string') v = v.trim();
        if (col === 'project_number' || DATE_COLUMNS.includes(col)) {
            out[col] = v === '' ? null : v;
        } else if (col === 'id') {
            if (v) out[col] = v;
        } else {
            out[col] = v == null ? '' : v;
        }
    }
    return out;
}

/** @returns {Promise<Array<Object>>} all submittal rows */
export async function loadAllSubmittals() {
    const client = await getClient();
    if (!client) return [];
    const { data, error } = await client
        .from(TABLE)
        .select(SUBMITTAL_COLUMNS.join(', ') + ', created_at, updated_at')
        .order('person', { ascending: true })
        .order('created_at', { ascending: true });
    if (error) {
        logger.error('[submittals-service] loadAllSubmittals error:', error);
        throw error;
    }
    return data || [];
}

/**
 * Insert or update one row. Returns the saved row.
 * @param {Object} record
 */
export async function saveSubmittal(record) {
    const client = await getClient();
    if (!client) throw new Error('Supabase not available');
    const payload = sanitize(record);
    payload.updated_at = new Date().toISOString();
    const { data, error } = await client
        .from(TABLE)
        .upsert(payload, { onConflict: 'id' })
        .select()
        .single();
    if (error) {
        logger.error('[submittals-service] saveSubmittal error:', error);
        throw error;
    }
    return data;
}

/**
 * Link an unlinked (sheet-era) row to a portal project by Job #.
 * If the project already has its own (auto-created) row, the two are merged:
 * the sheet row's dates/notes/person fill any blanks on the project's row and
 * the sheet row is deleted. Returns the surviving row.
 * @param {Object} row     the row being linked (must have id)
 * @param {string} projectNumber
 * @param {Array<Object>} allRows current rows (to find an existing row for the project)
 */
export async function linkSubmittalToProject(row, projectNumber, allRows) {
    const pn = String(projectNumber || '').trim();
    if (!pn) return saveSubmittal({ ...row, project_number: null });

    const existing = (allRows || []).find(r => r.id !== row.id && r.project_number === pn);
    if (!existing) {
        return saveSubmittal({ ...row, project_number: pn });
    }

    const merged = { ...existing };
    for (const col of ['person', 'start_date', 'completion_date', 'revision_request_date', 'revised_submittal_date']) {
        if (!merged[col] && row[col]) merged[col] = row[col];
    }
    if (row.notes && row.notes.trim()) {
        merged.notes = merged.notes && merged.notes.trim()
            ? `${merged.notes.trim()}\n${row.notes.trim()}`
            : row.notes.trim();
    }
    const saved = await saveSubmittal(merged);
    await deleteSubmittal(row.id);
    return saved;
}

/** @param {string} id */
export async function deleteSubmittal(id) {
    const client = await getClient();
    if (!client) throw new Error('Supabase not available');
    const { error } = await client.from(TABLE).delete().eq('id', id);
    if (error) {
        logger.error('[submittals-service] deleteSubmittal error:', error);
        throw error;
    }
}
