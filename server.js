const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const RECORDS_FILE = path.join(DATA_DIR, 'user-records.json');

function ensureStorageDirs() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(UPLOADS_DIR)) {
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    }
    if (!fs.existsSync(RECORDS_FILE)) {
        fs.writeFileSync(
            RECORDS_FILE,
            JSON.stringify({ uploads: [], records: [] }, null, 2),
            'utf8'
        );
    }
}

function readStoredData() {
    ensureStorageDirs();
    try {
        const raw = fs.readFileSync(RECORDS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            uploads: Array.isArray(parsed.uploads) ? parsed.uploads : [],
            records: Array.isArray(parsed.records) ? parsed.records : []
        };
    } catch (err) {
        return { uploads: [], records: [] };
    }
}

function writeStoredData(data) {
    ensureStorageDirs();
    const tmpFile = RECORDS_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpFile, RECORDS_FILE);
}

function sanitizeFileName(name) {
    return String(name || 'upload.xlsx')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .replace(/\s+/g, '_')
        .slice(0, 120);
}

function buildRecordFingerprint(r) {
    const empKey = (r.refStaffId || r.empCode || '').toString().trim().toLowerCase();
    const custId = (r.custId || '').toString().trim().toLowerCase();
    const dateCreated = (r.dateCreated || '').toString().trim().toLowerCase();
    const monthsCount = (r.monthsCount || '').toString().trim().toLowerCase();
    const revPrev = Number(parseFloat(r.revPrev) || 0).toFixed(2);
    const revNet = Number(parseFloat(r.revNet) || 0).toFixed(2);
    const commission = Number(parseFloat(r.commission) || 0).toFixed(3);
    return [empKey, custId, dateCreated, monthsCount, revPrev, revNet, commission].join('|');
}

function readRequestBody(req, maxBytes = 50 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error('Payload too large (max 50MB)'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve(raw ? JSON.parse(raw) : {});
            } catch (err) {
                reject(new Error('Invalid JSON payload'));
            }
        });
        req.on('error', reject);
    });
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // GET /api/records -> return all stored user records and upload history from project folder
    if (req.method === 'GET' && pathname === '/api/records') {
        const data = readStoredData();
        return sendJson(res, 200, {
            ok: true,
            uploads: data.uploads,
            records: data.records
        });
    }

    // POST /api/upload -> append/merge parsed Excel rows into data/user-records.json and save Excel file in uploads/
    if (req.method === 'POST' && pathname === '/api/upload') {
        try {
            const body = await readRequestBody(req);
            const fileName = String(body.fileName || 'uploaded.xlsx').trim();
            const incomingRecords = Array.isArray(body.records) ? body.records : [];
            const existingBaseFingerprints = Array.isArray(body.existingBaseFingerprints)
                ? body.existingBaseFingerprints
                : [];
            const fileBase64 = typeof body.fileBase64 === 'string' ? body.fileBase64 : '';

            if (incomingRecords.length === 0) {
                return sendJson(res, 400, {
                    ok: false,
                    error: 'No valid records found in the uploaded Excel file.'
                });
            }

            const stored = readStoredData();
            const uploadId = 'upl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            const uploadedAt = new Date().toISOString();

            // Save original Excel file into project's uploads/ folder
            let savedFilePath = '';
            if (fileBase64) {
                ensureStorageDirs();
                const safeName = sanitizeFileName(fileName);
                const timestamp = uploadedAt.replace(/[:.]/g, '-').slice(0, 19);
                const diskFileName = `${timestamp}_${safeName}`;
                const fullDiskPath = path.join(UPLOADS_DIR, diskFileName);
                fs.writeFileSync(fullDiskPath, Buffer.from(fileBase64, 'base64'));
                savedFilePath = path.join('uploads', diskFileName).replace(/\\/g, '/');
            }

            // Build fingerprint set of existing stored records + base records to prevent exact duplicates
            const seen = new Set(existingBaseFingerprints);
            stored.records.forEach((r) => seen.add(buildRecordFingerprint(r)));

            const newRecords = [];
            let skippedDuplicates = 0;

            for (const row of incomingRecords) {
                const fp = buildRecordFingerprint(row);
                if (seen.has(fp)) {
                    skippedDuplicates += 1;
                    continue;
                }
                seen.add(fp);
                newRecords.push({
                    ...row,
                    uploadId,
                    sourceFile: fileName,
                    uploadedAt
                });
            }

            const uploadMeta = {
                id: uploadId,
                fileName,
                savedFile: savedFilePath,
                uploadedAt,
                totalRows: incomingRecords.length,
                addedCount: newRecords.length,
                skippedDuplicates
            };

            if (newRecords.length > 0) {
                stored.records.push(...newRecords);
                stored.uploads.unshift(uploadMeta);
                writeStoredData(stored);
            } else if (savedFilePath) {
                // Remove unused file copy if 100% duplicate
                const fullPath = path.join(ROOT_DIR, savedFilePath);
                if (fs.existsSync(fullPath)) {
                    fs.unlinkSync(fullPath);
                }
            }

            return sendJson(res, 200, {
                ok: true,
                upload: uploadMeta,
                uploads: stored.uploads,
                records: stored.records
            });
        } catch (err) {
            return sendJson(res, 500, {
                ok: false,
                error: err.message || 'Failed to save uploaded Excel data.'
            });
        }
    }

    // DELETE /api/uploads/:id -> remove a stored upload and its records from project folder
    if (req.method === 'DELETE' && pathname.startsWith('/api/uploads/')) {
        const uploadId = decodeURIComponent(pathname.slice('/api/uploads/'.length));
        const stored = readStoredData();
        const target = stored.uploads.find((u) => u.id === uploadId);
        if (!target) {
            return sendJson(res, 404, { ok: false, error: 'Upload record not found.' });
        }

        // Remove saved Excel file from uploads/ if present
        if (target.savedFile) {
            const fullPath = path.resolve(ROOT_DIR, target.savedFile);
            if (fullPath.startsWith(UPLOADS_DIR) && fs.existsSync(fullPath)) {
                try {
                    fs.unlinkSync(fullPath);
                } catch (_) {
                    // ignore unlink errors
                }
            }
        }

        stored.uploads = stored.uploads.filter((u) => u.id !== uploadId);
        stored.records = stored.records.filter((r) => r.uploadId !== uploadId);
        writeStoredData(stored);

        return sendJson(res, 200, {
            ok: true,
            uploads: stored.uploads,
            records: stored.records
        });
    }

    // Static file serving (index.html at /)
    if (req.method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(ROOT_DIR, relPath);
        if (!resolved.startsWith(ROOT_DIR) || relPath.startsWith('.git')) {
            res.writeHead(403);
            return res.end('Forbidden');
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
            const ext = path.extname(resolved).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
            return fs.createReadStream(resolved).pipe(res);
        }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
});

ensureStorageDirs();

server.listen(PORT, () => {
    console.log(`Metfone Express Commission Portal running at http://localhost:${PORT}`);
    console.log(`Uploaded Excel files stored in: ${UPLOADS_DIR}`);
    console.log(`User records stored in:         ${RECORDS_FILE}`);
});
