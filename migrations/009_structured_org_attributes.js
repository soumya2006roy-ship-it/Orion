'use strict';

async function addColumnIfNotExists(data, table, column, def) {
    const cols = await data.all(`PRAGMA table_info(${table})`);
    if (!cols.some(c => c.name.toLowerCase() === column.toLowerCase())) {
        await data.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    }
}

module.exports = async function structuredOrgAttributes(data) {
    await addColumnIfNotExists(data, 'institutions', 'msmeClass', "TEXT NOT NULL DEFAULT ''");
    await addColumnIfNotExists(data, 'institutions', 'nicCode', "TEXT NOT NULL DEFAULT ''");

    await addColumnIfNotExists(data, 'government_schemes', 'targetNicCodes', "TEXT NOT NULL DEFAULT ''");
    await addColumnIfNotExists(data, 'government_schemes', 'allowedMsmeClasses', "TEXT NOT NULL DEFAULT ''");

    // Backfill existing institutions with structured NIC codes & MSME classes where inferable from type/entityType
    const institutions = await data.all('SELECT id, type, entityType, msmeClass, nicCode FROM institutions');
    for (const inst of institutions) {
        let nic = inst.nicCode || '';
        let msme = inst.msmeClass || '';
        const t = String(inst.type || '').toLowerCase();
        if (!nic) {
            if (t.includes('space') || t.includes('aero') || t.includes('drone')) nic = '3030';
            else if (t.includes('defen')) nic = '3030';
            else if (t.includes('semi') || t.includes('chip') || t.includes('electron')) nic = '2610';
            else if (t.includes('telecom')) nic = '6110';
            else if (t.includes('bio') || t.includes('health')) nic = '7210';
            else if (t.includes('it') || t.includes('software') || t.includes('digital')) nic = '6201';
            else if (t.includes('transport') || t.includes('logistic')) nic = '4921';
            else if (t.includes('research')) nic = '7210';
            else if (t.includes('gov') || t.includes('public')) nic = '8411';
        }
        if (!msme && String(inst.entityType || '').toLowerCase() === 'msme') {
            msme = 'Small';
        }
        if (nic !== inst.nicCode || msme !== inst.msmeClass) {
            await data.run('UPDATE institutions SET nicCode = ?, msmeClass = ? WHERE id = ?', [nic, msme, inst.id]);
        }
    }

    // Backfill structured targetNicCodes and allowedMsmeClasses on seeded government_schemes
    const schemes = await data.all('SELECT id, sector, targetSectors, allowedEntityTypes, targetNicCodes, allowedMsmeClasses FROM government_schemes');
    for (const s of schemes) {
        let targetNic = s.targetNicCodes || '';
        let allowedMsme = s.allowedMsmeClasses || '';
        const sec = `${s.sector || ''} ${s.targetSectors || ''}`.toLowerCase();

        if (!targetNic) {
            if (sec.includes('drone') || sec.includes('aerospace')) targetNic = '3030,3099';
            else if (sec.includes('defen')) targetNic = '3030,2520,2610';
            else if (sec.includes('semiconductor') || sec.includes('chip')) targetNic = '2610';
            else if (sec.includes('telecom')) targetNic = '6110,6120,2630';
            else if (sec.includes('electric vehicle') || sec.includes('mobility')) targetNic = '2910,2720';
            else if (sec.includes('biotech') || sec.includes('health')) targetNic = '7210,2100';
            else if (sec.includes('ai') || sec.includes('language') || sec.includes('digital') || sec.includes('it')) targetNic = '6201,6202,6311';
            else if (sec.includes('logistic') || sec.includes('infrastructure')) targetNic = '4921,5210,5229';
            else if (sec.includes('msme') || sec.includes('manufacturing')) targetNic = '25,26,27,28,29,30';
            else if (sec.includes('credit') || sec.includes('capital') || sec.includes('innovation') || sec.includes('multi-sector')) targetNic = '*';
        }

        if (!allowedMsme) {
            const ent = String(s.allowedEntityTypes || '').toLowerCase();
            if (ent.includes('msme') && !ent.includes('enterprise')) {
                allowedMsme = 'Micro,Small,Medium';
            } else {
                allowedMsme = 'Micro,Small,Medium,Large';
            }
        }

        if (targetNic !== s.targetNicCodes || allowedMsme !== s.allowedMsmeClasses) {
            await data.run(
                'UPDATE government_schemes SET targetNicCodes = ?, allowedMsmeClasses = ? WHERE id = ?',
                [targetNic, allowedMsme, s.id]
            );
        }
    }
};
