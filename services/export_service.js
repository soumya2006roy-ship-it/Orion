'use strict';

const crypto = require('crypto');
const PDFDocument = require('pdfkit');

function escapeCsvCell(value) {
    if (value === null || value === undefined) return '';
    let str = String(value);
    if (/^[=+\-@\t\r]/.test(str)) {
        str = "'" + str;
    }
    if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
        str = '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
}

function formatCsvRow(values) {
    return values.map(escapeCsvCell).join(',') + '\r\n';
}

class ExportService {
    constructor(data, services) {
        this.data = data;
        this.services = services;
    }

    async exportTasksCsv(userId, options = {}, stream) {
        if (!userId) throw new this.services.ApiError(401, 'Unauthorized');
        const user = await this.services.getPublicUserById(userId);
        if (!user) throw new this.services.ApiError(401, 'User not found');
        const orgId = user.organizationId;
        if (!orgId) throw new this.services.ApiError(400, 'User does not belong to an organization');

        const params = [orgId];
        let sql = `
            SELECT t.id, t.title, t.description, t.status, t.priority, t.progress, t.deadline,
                   u.name AS assigneeName, p.name AS projectName
            FROM tasks t
            JOIN projects p ON p.id = t.projectId
            LEFT JOIN users u ON u.id = t.assignedTo
            WHERE p.organizationId = ?
        `;

        if (options.projectId) {
            sql += ' AND t.projectId = ?';
            params.push(options.projectId);
        }
        if (options.status) {
            sql += ' AND t.status = ?';
            params.push(options.status);
        }
        if (options.assignedTo) {
            sql += ' AND t.assignedTo = ?';
            params.push(options.assignedTo);
        }
        if (options.search) {
            sql += ' AND (t.title LIKE ? OR t.description LIKE ?)';
            params.push(`%${options.search}%`, `%${options.search}%`);
        }
        sql += ' ORDER BY t.id DESC';

        if (typeof stream.setHeader === 'function') {
            stream.setHeader('Trailer', 'X-Export-SHA256');
        }

        const hasher = crypto.createHash('sha256');
        const writeChunk = (chunk) => {
            hasher.update(chunk);
            stream.write(chunk);
        };

        writeChunk('\uFEFF'); // UTF-8 BOM
        writeChunk(formatCsvRow(['Task ID', 'Title', 'Description', 'Status', 'Priority', 'Progress (%)', 'Assignee', 'Project', 'Deadline']));

        await this.data.each(sql, params, (t) => {
            let deadlineFormatted = '';
            if (t.deadline) {
                if (typeof t.deadline === 'string' && t.deadline.length >= 10 && t.deadline[4] === '-' && t.deadline[7] === '-') {
                    deadlineFormatted = t.deadline.slice(0, 10);
                } else {
                    deadlineFormatted = new Date(isNaN(Number(t.deadline)) ? t.deadline : Number(t.deadline)).toISOString().slice(0, 10);
                }
            }
            const row = [
                t.id,
                t.title,
                t.description || '',
                t.status,
                t.priority || 'normal',
                t.progress || 0,
                t.assigneeName || 'Unassigned',
                t.projectName || '',
                deadlineFormatted
            ];
            writeChunk(formatCsvRow(row));
        });

        const digest = hasher.digest('hex');
        if (typeof stream.addTrailers === 'function') {
            stream.addTrailers({ 'X-Export-SHA256': digest });
        }
        stream.end();
    }

    async exportProjectsCsv(userId, options = {}, stream) {
        if (!userId) throw new this.services.ApiError(401, 'Unauthorized');
        const user = await this.services.getPublicUserById(userId);
        if (!user) throw new this.services.ApiError(401, 'User not found');
        const orgId = user.organizationId;
        if (!orgId) throw new this.services.ApiError(400, 'User does not belong to an organization');

        const countsByProject = new Map();
        await this.data.each(
            `SELECT t.projectId, t.status, t.deadline
             FROM tasks t
             JOIN projects p ON p.id = t.projectId
             WHERE p.organizationId = ?`,
            [orgId],
            (t) => {
                let entry = countsByProject.get(t.projectId);
                if (!entry) {
                    entry = { total: 0, completed: 0, overdue: 0 };
                    countsByProject.set(t.projectId, entry);
                }
                entry.total += 1;
                const isCompleted = String(t.status).toLowerCase() === 'completed';
                if (isCompleted) {
                    entry.completed += 1;
                } else if (this.services.isDeadlineOverdue(t.deadline)) {
                    entry.overdue += 1;
                }
            }
        );

        if (typeof stream.setHeader === 'function') {
            stream.setHeader('Trailer', 'X-Export-SHA256');
        }

        const hasher = crypto.createHash('sha256');
        const writeChunk = (chunk) => {
            hasher.update(chunk);
            stream.write(chunk);
        };

        writeChunk('\uFEFF');
        writeChunk(formatCsvRow(['Project ID', 'Name', 'Status', 'Progress (%)', 'Total Tasks', 'Completed Tasks', 'Overdue Tasks']));

        await this.data.each(
            `SELECT p.id, p.name, p.status, p.progress
             FROM projects p
             WHERE p.organizationId = ?
             ORDER BY p.name COLLATE NOCASE`,
            [orgId],
            (p) => {
                const counts = countsByProject.get(p.id) || { total: 0, completed: 0, overdue: 0 };
                writeChunk(formatCsvRow([
                    p.id,
                    p.name,
                    p.status,
                    p.progress || 0,
                    counts.total,
                    counts.completed,
                    counts.overdue
                ]));
            }
        );

        const digest = hasher.digest('hex');
        if (typeof stream.addTrailers === 'function') {
            stream.addTrailers({ 'X-Export-SHA256': digest });
        }
        stream.end();
    }

    async exportMembersCsv(userId, options = {}, stream) {
        if (!userId) throw new this.services.ApiError(401, 'Unauthorized');
        const user = await this.services.getPublicUserById(userId);
        if (!user) throw new this.services.ApiError(401, 'User not found');
        const orgId = user.organizationId;
        if (!orgId) throw new this.services.ApiError(400, 'User does not belong to an organization');

        const sql = `
            SELECT u.id, u.name, u.username, u.role
            FROM users u
            WHERE u.organizationId = ?
            ORDER BY u.name COLLATE NOCASE
        `;

        if (typeof stream.setHeader === 'function') {
            stream.setHeader('Trailer', 'X-Export-SHA256');
        }

        const hasher = crypto.createHash('sha256');
        const writeChunk = (chunk) => {
            hasher.update(chunk);
            stream.write(chunk);
        };

        writeChunk('\uFEFF');
        writeChunk(formatCsvRow(['Member ID', 'Name', 'Username', 'Role']));

        await this.data.each(sql, [orgId], (r) => {
            writeChunk(formatCsvRow([r.id, r.name, r.username, r.role]));
        });

        const digest = hasher.digest('hex');
        if (typeof stream.addTrailers === 'function') {
            stream.addTrailers({ 'X-Export-SHA256': digest });
        }
        stream.end();
    }

    async exportProjectPdf(userId, projectId, stream) {
        if (!userId) throw new this.services.ApiError(401, 'Unauthorized');
        const user = await this.services.getPublicUserById(userId);
        if (!user) throw new this.services.ApiError(401, 'User not found');
        const orgId = user.organizationId;
        if (!orgId) throw new this.services.ApiError(400, 'User does not belong to an organization');

        const project = await this.data.get('SELECT * FROM projects WHERE id = ? AND organizationId = ?', [projectId, orgId]);
        if (!project) throw new this.services.ApiError(404, 'Project not found');

        const tasks = await this.data.all(`
            SELECT t.id, t.title, t.status, t.priority, t.progress, t.deadline, u.name AS assigneeName
            FROM tasks t
            LEFT JOIN users u ON u.id = t.assignedTo
            WHERE t.projectId = ?
            ORDER BY t.id ASC
        `, [projectId]);

        const org = await this.data.get('SELECT name FROM institutions WHERE id = ?', [orgId]);
        const orgName = org ? org.name : 'Government Entity';

        const hashInput = JSON.stringify({
            projectId: project.id,
            name: project.name,
            status: project.status,
            progress: project.progress,
            organization: orgName,
            tasks: tasks.map(t => ({
                id: t.id,
                title: t.title,
                status: t.status,
                priority: t.priority,
                progress: t.progress,
                deadline: t.deadline
            }))
        });
        const digest = crypto.createHash('sha256').update(hashInput).digest('hex');
        if (typeof stream.setHeader === 'function') {
            stream.setHeader('X-Export-SHA256', digest);
        }

        const totalTasks = tasks.length;
        const completedTasks = tasks.filter(t => String(t.status).toLowerCase() === 'completed').length;
        const inProgressTasks = tasks.filter(t => ['in_progress', 'in progress'].includes(String(t.status).toLowerCase())).length;
        const overdueTasks = tasks.filter(t => String(t.status).toLowerCase() !== 'completed' && this.services.isDeadlineOverdue(t.deadline)).length;

        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        doc.pipe(stream);

        // Header
        doc.fontSize(16).fillColor('#0f172a').text('ORION PROJECT STATUS REPORT', { align: 'center' });
        doc.moveDown(0.3);
        doc.fontSize(9).fillColor('#64748b').text(`Organization: ${orgName} | Generated: ${new Date().toLocaleDateString()} | Confidential - Official Use`, { align: 'center' });
        doc.moveDown(1.2);

        // Project Summary Box
        const boxTop = doc.y;
        doc.rect(40, boxTop, 515, 65).fillAndStroke('#f8fafc', '#cbd5e1');
        doc.fillColor('#0f172a').fontSize(13).text(`Project: ${project.name}`, 55, boxTop + 10);
        doc.fontSize(9.5).fillColor('#334155').text(
            `Status: ${project.status}    Progress: ${project.progress || 0}%    Total Tasks: ${totalTasks}    Completed: ${completedTasks}    In Progress: ${inProgressTasks}    Overdue: ${overdueTasks}`,
            55,
            boxTop + 32,
            { width: 485 }
        );

        doc.y = boxTop + 80;
        doc.moveDown(0.5);

        // Tasks Table Header
        doc.fontSize(11).fillColor('#0f172a').text('Detailed Tasks Breakdown', 40, doc.y);
        doc.moveDown(0.4);

        const tableTop = doc.y;
        doc.rect(40, tableTop, 515, 20).fill('#1e293b');
        doc.fillColor('#ffffff').fontSize(8.5);
        doc.text('ID', 48, tableTop + 5);
        doc.text('Title', 75, tableTop + 5);
        doc.text('Status', 245, tableTop + 5);
        doc.text('Priority', 320, tableTop + 5);
        doc.text('Assignee', 380, tableTop + 5);
        doc.text('Deadline', 475, tableTop + 5);

        let rowY = tableTop + 20;
        for (let i = 0; i < tasks.length; i++) {
            if (rowY > 730) {
                doc.addPage();
                rowY = 40;
            }
            const t = tasks[i];
            const bg = i % 2 === 0 ? '#f8fafc' : '#ffffff';
            doc.rect(40, rowY, 515, 18).fill(bg);
            doc.fillColor('#334155').fontSize(8);
            doc.text(String(t.id), 48, rowY + 4);
            doc.text(t.title, 75, rowY + 4, { width: 165, ellipsis: true });
            doc.text(t.status || 'todo', 245, rowY + 4);
            doc.text(t.priority || 'normal', 320, rowY + 4);
            doc.text(t.assigneeName || 'Unassigned', 380, rowY + 4, { width: 90, ellipsis: true });
            const deadlineFormatted = t.deadline
                ? new Date(isNaN(Number(t.deadline)) ? t.deadline : Number(t.deadline)).toISOString().split('T')[0]
                : '-';
            doc.text(deadlineFormatted, 475, rowY + 4);
            rowY += 18;
        }

        // Tamper-evident verification watermark box in PDF footer
        const bottomY = doc.page.height - 48;
        doc.rect(40, bottomY - 6, 515, 26).fillAndStroke('#f8fafc', '#cbd5e1');
        doc.fontSize(7).fillColor('#334155').text(
            `Cryptographic Integrity SHA-256 Digest: ${digest}`,
            45,
            bottomY,
            { align: 'center', width: 505 }
        );
        doc.fontSize(6.5).fillColor('#64748b').text(
            'Digitally anchored by ORION Verification Engine. Tamper-evident governance record for statutory audit.',
            45,
            bottomY + 11,
            { align: 'center', width: 505 }
        );

        return new Promise((resolve, reject) => {
            stream.on('finish', resolve);
            stream.on('error', reject);
            doc.on('error', reject);
            doc.end();
        });
    }
}

module.exports = { ExportService, escapeCsvCell, formatCsvRow };
